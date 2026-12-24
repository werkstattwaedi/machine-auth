// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Changes to permissions: which there are, who holds them, which a machine asks for. */

import { FieldPath, getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { z } from "zod";
import { heldPermissionIds, type StoredPermissions } from "@oww/shared";
import { toGrantMap } from "../../auth/permission-grants";
import type { Data, Draft } from "./draft";
import { operation, recordInput, undescribed, type Area } from "./operation";
import { PlanRefusal, counted, listed, refuse, say, type Phrase } from "./phrase";

const collection = (name: string) => getFirestore().collection(name);
const permissionDoc = (id: string) => collection("permission").doc(id);

/** The firmware's configuration has room for this many. */
const MAX_REQUIRED = 5;

const refsOf = (value: unknown) => (Array.isArray(value) ? value : []) as DocumentReference[];
const requires = (data: Data, id: string) =>
  refsOf(data.requiredPermission).some((r) => r.id === id);

function holders(draft: Draft, permissionId: string) {
  const users = collection("users");
  return draft.find(
    users,
    users.where(
      new FieldPath("permissions", permissionId, "permission"),
      "==",
      permissionDoc(permissionId)
    ),
    (user) => permissionId in toGrantMap(user.permissions as StoredPermissions)
  );
}

/** Null if nothing uses it. */
async function usesOf(draft: Draft, ref: DocumentReference): Promise<Phrase | null> {
  const people = await holders(draft, ref.id);
  const machines = [...(await draft.all(collection("machine")))].filter(([, m]) =>
    requires(m, ref.id)
  );
  // A closed course grants nothing any more, and nobody could take it out there.
  const courses = await draft.find(
    collection("courses"),
    collection("courses").where("permissions", "array-contains", ref),
    (course) => !course.closedAt && refsOf(course.permissions).some((r) => r.id === ref.id)
  );
  const uses = [
    ...(people.length > 0
      ? [say`${counted(people.length, "Person hat", "Personen haben")} sie`]
      : []),
    ...(machines.length > 0
      ? [say`nötig für ${listed(machines.map(([id]) => collection("machine").doc(id)))}`]
      : []),
    ...(courses.length > 0
      ? [say`${counted(courses.length, "Kurs vergibt", "Kurse vergeben")} sie`]
      : []),
  ];
  return uses.length > 0
    ? say`Die Berechtigung wird noch gebraucht: ${uses.reduce((a, b) => say`${a}, ${b}`)}.`
    : null;
}

const setPermission = operation({
  name: "set_permission",
  area: "permissions",
  capability: "machines.write",
  description:
    "Creates a permission (without `permission`; needs a name) or renames or describes one. It " +
    "does nothing until a machine requires it (set_machine).",
  label: ({ permission }) => (permission ? "Berechtigung ändern" : "Neue Berechtigung"),
  input: z.strictObject({
    permission: recordInput("the permission to change").optional(),
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(500).nullable().optional(),
  }),
  async plan(ctx, { permission, name, description }) {
    const existing = permission === undefined ? null : await ctx.load(permission, "permission");
    const before = existing?.data ?? { description: null };
    const after = {
      ...before,
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description: description || null }),
    } as Data;
    if (!after.name) throw refuse`Eine neue Berechtigung braucht einen Namen.`;
    const same = (other: unknown) =>
      String(other).trim().toLowerCase() === String(after.name).toLowerCase();
    for (const [id, other] of await ctx.draft.all(collection("permission"))) {
      if (id !== existing?.ref.id && same(other.name)) {
        throw refuse`Es gibt schon eine Berechtigung mit diesem Namen: ${permissionDoc(id)}.`;
      }
    }
    ctx.draft.put(existing?.ref ?? (await ctx.create(collection("permission"))), after);
    return undescribed;
  },
});

const removePermission = operation({
  name: "remove_permission",
  area: "permissions",
  capability: "machines.write",
  description:
    "Deletes a permission. Refused while a person holds it, a machine requires it or a course " +
    "that isn't closed grants it. Earlier operations of the same change may take it away from " +
    "people and machines.",
  label: () => "Berechtigung löschen",
  input: z.strictObject({ permission: recordInput("the permission") }),
  async plan({ draft, load }, { permission }) {
    const { ref } = await load(permission, "permission");
    const uses = await usesOf(draft, ref);
    if (uses) throw new PlanRefusal(uses);
    draft.put(ref, null);
    return undescribed;
  },
});

/** Whether a person meets what a machine requires: now, and now or in a course to come. */
function access(user: Data | null, machine: Data | null, nowMs: number) {
  const required = refsOf(machine?.requiredPermission);
  const stored = user?.permissions as StoredPermissions;
  const at = (ms: number) => {
    const held = new Set(heldPermissionIds(stored, ms));
    return required.every((r) => held.has(r.id));
  };
  // Several windows overlap, if at all, from the start of one of them.
  const starts = Object.values(toGrantMap(stored)).flatMap(({ windows }) =>
    (windows ?? []).map(({ from }) => from.toMillis()).filter((ms) => ms > nowMs)
  );
  const now = !!user && at(nowMs);
  return { now, ever: now || (!!user && starts.some(at)) };
}

/** What the whole change does to a person's access to a machine. */
async function accessChange(
  draft: Draft,
  person: DocumentReference,
  machine: DocumentReference,
  nowMs: number
) {
  const before = access(await draft.before(person), await draft.before(machine), nowMs);
  const after = access(await draft.get(person), await draft.get(machine), nowMs);
  return {
    gains: after.now && !before.now,
    // Also today's access where only a course to come is left.
    loses: (before.now && !after.now) || (before.ever && !after.ever),
    now: after.now,
    ever: after.ever,
  };
}

const people = z.array(recordInput("a person (users)")).min(1).max(100);
const permissions = z.array(recordInput("a permission")).min(1).max(20);

const setPersonPermissions = operation({
  name: "set_person_permissions",
  area: "permissions",
  capability: "people.write",
  description:
    "Grants permissions to people for good, or takes them away. One that a course gave for a " +
    "while becomes permanent by granting it. People and permissions are the same for all; use " +
    "several operations where they differ.",
  label: ({ grant, revoke }) =>
    grant && revoke
      ? "Berechtigungen ändern"
      : grant
        ? "Berechtigung erteilen"
        : "Berechtigung entziehen",
  input: z.strictObject({
    people,
    grant: permissions.optional().describe("At least one of grant and revoke."),
    revoke: permissions.optional(),
  }),
  async plan(ctx, { people: who, grant = [], revoke = [] }) {
    const load = async (values: readonly unknown[]) => {
      const refs = [];
      for (const value of values) refs.push((await ctx.load(value, "permission")).ref);
      return refs;
    };
    const [granted, revoked] = [await load(grant), await load(revoke)];
    if (granted.length + revoked.length === 0) {
      throw refuse`Es fehlt, welche Berechtigung erteilt oder entzogen wird.`;
    }
    const both = granted.find((ref) => revoked.some((r) => r.id === ref.id));
    if (both) throw refuse`${both} kann nicht zugleich erteilt und entzogen werden.`;

    const changed: DocumentReference[] = [];
    const notes: Phrase[] = [];
    for (const value of who) {
      const { ref, data } = await ctx.load(value, "users");
      const map = toGrantMap(data.permissions as StoredPermissions);
      let differs = false;
      for (const permission of granted) {
        const existing = map[permission.id];
        if (existing && !existing.windows) continue;
        if (existing) notes.push(say`${ref}: ${permission} gilt neu dauernd, nicht nur im Kurs.`);
        map[permission.id] = {
          permission,
          grantedAt: ctx.now,
          grantedBy: collection("users").doc(ctx.uid),
          source: "admin",
        };
        differs = true;
      }
      for (const permission of revoked) {
        const existing = map[permission.id];
        if (!existing) continue;
        if (existing.windows) {
          notes.push(say`${ref} hat ${permission} aus einem Kurs und verliert sie auch dort.`);
        }
        delete map[permission.id];
        differs = true;
      }
      if (!differs) continue;
      ctx.draft.put(ref, { ...data, permissions: map });
      changed.push(ref);
    }

    return async () => {
      const machines: DocumentReference[] = [];
      for (const [id, data] of await ctx.draft.all(collection("machine"))) {
        const ref = collection("machine").doc(id);
        const required = refsOf(data.requiredPermission);
        // One that requires something else afterwards says itself who can use it.
        if (required.length > 0 && !newlyRequired(await ctx.draft.before(ref), data)) {
          machines.push(ref);
        }
      }
      // People for whom the same machines change share a sentence.
      const groups = new Map<
        string,
        { can: boolean; machines: DocumentReference[]; who: DocumentReference[] }
      >();
      for (const ref of changed) {
        const gained: DocumentReference[] = [];
        const lost: DocumentReference[] = [];
        for (const machine of machines) {
          const change = await accessChange(ctx.draft, ref, machine, ctx.now.toMillis());
          if (change.gains) gained.push(machine);
          if (change.loses) lost.push(machine);
        }
        for (const [can, which] of [
          [true, gained],
          [false, lost],
        ] as const) {
          if (which.length === 0) continue;
          const key = `${can}:${which.map((r) => r.id).join()}`;
          const group = groups.get(key) ?? { can, machines: which, who: [] };
          group.who.push(ref);
          groups.set(key, group);
        }
      }
      return {
        effects: [
          ...[...groups.values()].map((group) => {
            const which = listed(group.machines, 5);
            const verb = group.who.length === 1 ? "kann" : "können";
            return group.can
              ? say`${listed(group.who)} ${verb} neu benutzen: ${which}.`
              : say`${listed(group.who)} ${verb} nicht mehr benutzen: ${which}.`;
          }),
          ...notes,
          ...(changed.length > 0 && changed.length < who.length
            ? [
                say`Bei ${counted(who.length - changed.length, "Person", "Personen")} ist es schon so.`,
              ]
            : []),
        ],
      };
    };
  },
});

const ids = (data: Data | null) => refsOf(data?.requiredPermission).map((r) => r.id);
/** Whether a machine requires another set than before; the order means nothing. */
function newlyRequired(before: Data | null, after: Data | null): boolean {
  const [a, b] = [ids(before), ids(after)];
  return a.length !== b.length || a.some((id) => !b.includes(id));
}

const setMachine = operation({
  name: "set_machine",
  area: "permissions",
  capability: "machines.write",
  description:
    "Which permissions a machine requires; a person needs all of them. The list replaces the old " +
    "one. An empty one lets everybody with a badge use the machine, so it also needs openToAll.",
  label: () => "Maschine ändern",
  input: z.strictObject({
    machine: recordInput("the machine"),
    requiredPermission: z.array(recordInput("a permission")).max(MAX_REQUIRED),
    openToAll: z.literal(true).optional().describe("Only with an empty list, and if asked for."),
  }),
  async plan({ draft, load, now }, { machine, requiredPermission, openToAll }) {
    const { ref, data } = await load(machine, "machine");
    const after = new Map<string, DocumentReference>();
    for (const value of requiredPermission) {
      const permission = (await load(value, "permission")).ref;
      after.set(permission.id, permission);
    }
    if (after.size === 0 && !openToAll) {
      throw refuse`Ohne nötige Berechtigung kann jede Person mit Badge ${ref} benutzen. Das braucht openToAll.`;
    }
    const planned = { ...data, requiredPermission: [...after.values()] };
    if (newlyRequired(data, planned)) draft.put(ref, planned);

    return async () => {
      const [before, final] = [await draft.before(ref), await draft.get(ref)];
      if (!newlyRequired(before, final)) return { effects: [] };
      if (ids(final).length === 0) {
        return { effects: [say`Alle mit einem Badge können ${ref} benutzen.`] };
      }
      const people = new Map<string, DocumentReference>();
      for (const id of new Set([...ids(before), ...ids(final)])) {
        for (const user of await holders(draft, id)) people.set(user.ref.id, user.ref);
      }
      // Who held one until this change is no holder in the draft any more.
      for (const write of draft.writes()) {
        if (write.ref.parent.id === "users") people.set(write.ref.id, write.ref);
      }
      const [lose, gain]: DocumentReference[][] = [[], []];
      let [left, later] = [0, 0];
      for (const person of people.values()) {
        const change = await accessChange(draft, person, ref, now.toMillis());
        if (change.loses) lose.push(person);
        if (change.gains) gain.push(person);
        if (change.now) left++;
        else if (change.ever) later++;
      }
      if (ids(before).length === 0) {
        return {
          effects: [
            say`Bisher konnten alle mit einem Badge ${ref} benutzen, neu noch ${counted(left, "Person", "Personen")}.`,
          ],
        };
      }
      return {
        effects: [
          ...(lose.length > 0 ? [say`Nicht mehr benutzen können sie: ${listed(lose, 5)}.`] : []),
          ...(gain.length > 0 ? [say`Neu benutzen können sie: ${listed(gain, 5)}.`] : []),
          ...(left > 0
            ? []
            : later > 0
              ? [say`Danach kann ${ref} vorerst niemand benutzen, erst wieder in einem Kurs.`]
              : [say`Danach kann niemand ${ref} benutzen.`]),
        ],
      };
    };
  },
});

export const PERMISSION_OPERATIONS = [
  setPermission,
  removePermission,
  setPersonPermissions,
  setMachine,
];

export const PERMISSIONS_AREA: Area = {
  description:
    "What people may do. A machine requires permissions, and a person needs every one of them to " +
    "use it. Read them with query_data from permission, machine (requiredPermission) and users " +
    "(permissions). A change counts from the next badge on; a session that runs goes on. A " +
    "machine can't be taken out of service here.",
  async check(draft) {
    const problems: Phrase[] = [];
    for (const { ref, kind } of draft.writes()) {
      const [before, after] = [await draft.before(ref), await draft.get(ref)];
      if (ref.parent.id === "permission" && kind === "delete") {
        const uses = await usesOf(draft, ref);
        if (uses) problems.push(uses);
      }
      const named = (data: Data | null) => [
        ...(ref.parent.id === "machine" ? ids(data) : []),
        ...(ref.parent.id === "users"
          ? Object.keys(toGrantMap(data?.permissions as StoredPermissions))
          : []),
      ];
      const had = named(before);
      for (const id of named(after)) {
        if (!had.includes(id) && !(await draft.get(permissionDoc(id)))) {
          problems.push(say`${ref}: Die Berechtigung dazu gibt es nicht mehr.`);
        }
      }
    }
    return problems;
  },
};
