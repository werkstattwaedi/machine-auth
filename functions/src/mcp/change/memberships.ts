// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Changes to memberships. */

import { Timestamp, getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { addDays, format } from "date-fns";
import { fromZonedTime } from "date-fns-tz";
import { z } from "zod";
import {
  RENEWAL_WINDOW_DAYS,
  isRenewing,
  renewalRunFor,
  renewalSkuOf,
} from "../../membership/renewal_invoicer";
import type {
  CatalogEntity,
  CatalogReferencesEntity,
  MembershipEntity,
  MembershipType,
} from "../../types/firestore_entities";
import { formatWorkshopDateTime, getWorkshopTimezone } from "../../util/workshop_timezone";
import type { Data, Draft } from "./draft";
import { operation, recordInput, type Area } from "./operation";
import { listed, refuse, say, type Phrase } from "./phrase";

const MAX_YEARS = 3;

const memberships = () => getFirestore().collection("memberships");
/** Of a record in the draft, which holds plain data. */
const asMembership = (data: Data) => data as unknown as MembershipEntity;

const isValid = ({ status, validUntil }: MembershipEntity, nowMs: number) =>
  status === "active" && validUntil.toMillis() > nowMs;

/** The membership that gives a person member prices now, whatever the pointer says. */
export async function membershipOf(
  draft: Pick<Draft, "get">,
  user: Data,
  nowMs: number
): Promise<{ ref: DocumentReference; data: MembershipEntity } | null> {
  const ref = (user.activeMembership ?? null) as DocumentReference | null;
  const stored = ref && (await draft.get(ref));
  if (!stored) return null;
  const data = asMembership(stored);
  return isValid(data, nowMs) ? { ref, data } : null;
}

const day = (at: Date) => formatWorkshopDateTime(at, "yyyy-MM-dd");
const shownDay = (at: Timestamp) => formatWorkshopDateTime(at.toDate(), "dd.MM.yyyy");
/** Through the whole of that day. */
const endOf = (date: string) =>
  Timestamp.fromDate(fromZonedTime(`${date}T23:59:59`, getWorkshopTimezone()));
const plusDays = (date: string, days: number) =>
  format(addDays(new Date(`${date}T00:00:00`), days), "yyyy-MM-dd");

async function renewalPrice(draft: Draft, type: MembershipType): Promise<number | null> {
  const refs = await draft.get(getFirestore().doc("config/catalog-references"));
  const ref = (refs as unknown as CatalogReferencesEntity | null)?.membership;
  const catalog = ref && (await draft.get(ref));
  return catalog
    ? (renewalSkuOf(ref, catalog as unknown as CatalogEntity, type)?.unitPrice ?? null)
    : null;
}

/** What the nightly renewal job (renewal_invoicer.ts) will do with it. */
async function renewal(draft: Draft, data: MembershipEntity, nowMs: number): Promise<Phrase> {
  const ends = say`Sie endet am ${shownDay(data.validUntil)}.`;
  if (!isRenewing(data)) return say`Es geht keine Verlängerungsrechnung hinaus. ${ends}`;
  const price = await renewalPrice(draft, data.type);
  if (price === null) return say`Für die Verlängerung ist kein Preis hinterlegt. ${ends}`;
  const run = renewalRunFor(data.validUntil.toDate(), new Date(nowMs));
  if (!run) return say`Für eine Verlängerungsrechnung ist es zu spät. ${ends}`;
  const amount = `CHF ${price.toFixed(2)}`;
  return say`Die nächste Rechnung über ${amount} geht am ${shownDay(Timestamp.fromDate(run))} an ${data.ownerUserId}.`;
}

const people = z.array(recordInput("a person (users)")).max(20);

const setMembership = operation({
  name: "set_membership",
  area: "memberships",
  capability: "memberships.write",
  description:
    "Creates a membership (without `membership`; needs type and ownerUserId) or changes one. " +
    "Leave out what should stay. No bill is made for it.",
  label: ({ membership }) => (membership ? "Mitgliedschaft ändern" : "Neue Mitgliedschaft"),
  input: z.strictObject({
    membership: recordInput("the membership to change").optional(),
    type: z.enum(["single", "family"]).optional(),
    ownerUserId: recordInput("the person who pays; has to be a member, too").optional(),
    validUntil: z.iso
      .date()
      .optional()
      .describe("Last day, YYYY-MM-DD. For a new one, in a year if left out."),
    extendDays: z
      .int()
      .min(1)
      .max(730)
      .optional()
      .describe("Instead of validUntil: from the last day on, or from today if that is over."),
    status: z
      .enum(["active", "cancelled"])
      .optional()
      .describe(
        "cancelled ends it at once for everyone on it. To let it run out instead, set autoRenew " +
          "to false."
      ),
    autoRenew: z.boolean().optional().describe("Whether a bill for the next year goes out."),
    addMembers: people.optional().describe("Only people with their own login."),
    removeMembers: people.optional(),
  }),
  async plan(ctx, input) {
    const { draft, now } = ctx;
    const nowMs = now.toMillis();
    const today = day(now.toDate());
    const existing =
      input.membership === undefined ? null : await ctx.load(input.membership, "memberships");
    const before = existing && asMembership(existing.data);
    const refsOf = async (values: readonly unknown[] = []) => {
      const refs: DocumentReference[] = [];
      for (const value of values) refs.push((await ctx.load(value, "users")).ref);
      return refs;
    };
    const [owner] = input.ownerUserId === undefined ? [] : await refsOf([input.ownerUserId]);
    const added = await refsOf(input.addMembers);
    const removed = await refsOf(input.removeMembers);

    if (!before && (!input.type || !owner)) {
      throw refuse`Eine neue Mitgliedschaft braucht eine Art (type) und eine Inhaber*in (ownerUserId).`;
    }
    if (input.validUntil && input.extendDays) {
      throw refuse`Entweder ein Enddatum oder eine Anzahl Tage, nicht beides.`;
    }

    // The end, always of a day: a time of the clock would differ on every run.
    const lastDay = before ? day(before.validUntil.toDate()) : null;
    const from = lastDay && lastDay > today ? lastDay : today;
    const until =
      input.validUntil ??
      (input.extendDays ? plusDays(from, input.extendDays) : before ? null : plusDays(today, 365));
    if (until && until < today) {
      throw refuse`Das Enddatum ist vorbei. Um sie sofort zu beenden, setze den Status (status: cancelled).`;
    }
    if (until && until > plusDays(today, MAX_YEARS * 366)) {
      throw refuse`Das Enddatum liegt mehr als ${MAX_YEARS} Jahre in der Zukunft.`;
    }
    const validUntil = until && until !== lastDay ? endOf(until) : before?.validUntil;
    if (!validUntil) throw new Error("A membership without an end");

    if (before?.status === "cancelled" && until && !input.status) {
      throw refuse`Die Mitgliedschaft ist gekündigt. Soll sie wieder gelten, gehört das dazu (status: active).`;
    }
    const status =
      input.status ??
      (before?.status === "expired" && until ? "active" : (before?.status ?? "active"));
    if (status === "active" && before?.status !== "active" && validUntil.toMillis() <= nowMs) {
      throw refuse`Sie ist am ${shownDay(validUntil)} abgelaufen und braucht auch ein neues Enddatum.`;
    }

    const members = [...(before?.members ?? [owner])].filter(
      (ref) => !removed.some((r) => r.id === ref.id)
    );
    for (const ref of added) if (!members.some((r) => r.id === ref.id)) members.push(ref);
    if (status !== "active" && added.length > 0) {
      throw refuse`In eine Mitgliedschaft, die nicht aktiv ist, kann niemand aufgenommen werden.`;
    }

    const after = {
      ...(before ?? {
        lastPaidAt: null,
        paymentCheckouts: [],
        notes: null,
        created: now,
        createdBy: ctx.uid,
      }),
      type: input.type ?? before!.type,
      status,
      validUntil,
      ownerUserId: owner ?? before!.ownerUserId,
      members,
      ...(input.autoRenew === undefined ? {} : { autoRenew: input.autoRenew }),
    } as MembershipEntity;

    const billed =
      after.type !== before?.type ||
      after.status !== before.status ||
      after.ownerUserId.id !== before.ownerUserId.id ||
      validUntil !== before.validUntil ||
      isRenewing(after) !== isRenewing(before);
    if (before?.pendingRenewalBill && billed) {
      throw refuse`Gerade wird eine Verlängerung verrechnet (${before.pendingRenewalBill}). Bitte in ein paar Minuten nochmals.`;
    }

    const ref = existing?.ref ?? (await ctx.create(memberships()));
    draft.put(ref, after as unknown as Data);

    // `users.activeMembership` is the trigger's copy (on_membership_written.ts).
    // Written along, it is right for the next operation, too, and nobody is
    // for a moment in two memberships, which the trigger would report.
    const active = status === "active";
    const wasIn = before?.status === "active" ? before.members : [];
    for (const person of new Map([...wasIn, ...members].map((r) => [r.path, r])).values()) {
      const user = await draft.get(person);
      if (!user) continue;
      const isMember = active && members.some((r) => r.id === person.id);
      const pointer = (user.activeMembership ?? null) as DocumentReference | null;
      if (isMember) {
        if (pointer && pointer.id !== ref.id) {
          const other = await draft.get(pointer);
          if (other?.status === "active") {
            throw refuse`${person} ist schon in einer anderen aktiven Mitgliedschaft: ${pointer}.`;
          }
        }
        // ADR-0048: membership buys nothing to someone who can't check in.
        const isNew = [...added, owner].some((r) => r?.id === person.id);
        if (isNew && !String(user.email ?? "").trim()) {
          throw refuse`${person} hat kein eigenes Login und kann nicht Mitglied sein.`;
        }
        if (pointer?.id !== ref.id) draft.put(person, { ...user, activeMembership: ref });
      } else if (pointer?.id === ref.id) {
        draft.put(person, { ...user, activeMembership: null });
      }
    }

    return async () => {
      // The whole change, not this operation: a later one may be about it, too.
      const [stored, final] = [await draft.before(ref), await draft.get(ref)];
      if (!final) return { effects: [] };
      const [old, data] = [stored && asMembership(stored), asMembership(final)];
      const wasActive = old?.status === "active";
      const isActive = data.status === "active";

      const lose: DocumentReference[] = [];
      const gain: DocumentReference[] = [];
      const everyone = [...(old?.members ?? []), ...data.members];
      for (const person of new Map(everyone.map((r) => [r.path, r])).values()) {
        const [userBefore, user] = [await draft.before(person), await draft.get(person)];
        const stock = { get: (r: DocumentReference) => draft.before(r) };
        const was = !!userBefore && !!(await membershipOf(stock, userBefore, nowMs));
        const is = !!user && !!(await membershipOf(draft, user, nowMs));
        if (was && !is) lose.push(person);
        if (is && !was) gain.push(person);
      }
      const next = isActive ? await renewal(draft, data, nowMs) : null;
      const previous = old && wasActive ? await renewal(draft, old, nowMs) : null;
      const bill = old && wasActive && !isActive ? await unpaidRenewal(draft, old) : null;
      return {
        effects: [
          ...(gain.length > 0 ? [say`${listed(gain, 5)}: ab sofort Preise für Mitglieder.`] : []),
          ...(lose.length > 0
            ? [
                say`${listed(lose, 5)}: ab sofort normale Preise. Schon erfasstes Material behält den Preis.`,
              ]
            : []),
          ...(old && wasActive && !isActive && old.validUntil.toMillis() > nowMs
            ? [say`Endet sofort und nicht erst am ${shownDay(old.validUntil)}.`]
            : []),
          ...(old?.status === "cancelled" && isActive ? [say`Nimmt die Kündigung zurück.`] : []),
          ...(bill ? [say`${bill} bleibt offen; das ändert sich dadurch nicht.`] : []),
          ...(next && !samePhrase(next, previous) ? [next] : []),
        ],
      };
    };
  },
});

const samePhrase = (a: Phrase, b: Phrase | null) =>
  !!b &&
  a.length === b.length &&
  a.every((part, i) => {
    const other = b[i];
    return typeof part === "string" || typeof other === "string"
      ? part === other
      : part.path === other.path;
  });

/** The bill of the last year it was billed for, if that is still owed. */
async function unpaidRenewal(
  draft: Draft,
  { paymentCheckouts }: MembershipEntity
): Promise<DocumentReference | null> {
  const last = paymentCheckouts?.[paymentCheckouts.length - 1];
  const ref = last && ((await draft.get(last))?.billRef as DocumentReference | null | undefined);
  const bill = ref && (await draft.get(ref));
  return bill && !bill.paidAt && !bill.cancelledAt ? ref : null;
}

export const MEMBERSHIP_OPERATIONS = [setMembership];

export const MEMBERSHIPS_AREA: Area = {
  description:
    "Memberships of the association: who is a member, until when, and whether they renew. Read " +
    "them with query_data from memberships. Members pay lower prices. A person is in at most one " +
    "active membership; to move somebody, take them out first and add them in a later operation " +
    "of the same change. A bill for the next year goes out by itself " +
    `about ${RENEWAL_WINDOW_DAYS} days before the end and adds the year at once, paid or not.`,
  async check(draft) {
    const problems: Phrase[] = [];
    for (const { ref } of draft.writes()) {
      if (ref.parent.id !== "memberships") continue;
      const data = await draft.get(ref);
      if (!data) continue;
      const { type, status, members, ownerUserId } = asMembership(data);
      if (status !== "active") continue;
      if (type === "single" && members.length > 1) {
        problems.push(
          say`Eine Einzelmitgliedschaft hat nur eine Person, hier sind es ${members.length}: ${listed(members)}.`
        );
      }
      if (!members.some((r) => r.id === ownerUserId.id)) {
        problems.push(say`Die Inhaber*in ${ownerUserId} muss selber Mitglied sein.`);
      }
    }
    return problems;
  },
};
