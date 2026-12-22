#!/usr/bin/env npx tsx
// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Overdue-bill report: how many unpaid bills are past their 30 days, by
 * payment type, by age, and by person. Counts what the admin's "Überfällig"
 * filter means (`billStatus` in web/apps/admin/src/lib/bill-status.ts).
 *
 * "Unpaid" means "not booked as paid": bank and TWINT payments only reach a
 * bill through the statement import, so the report also prints the newest
 * booked payment per channel and splits the overdue bills at it. That date is
 * only a hint: a bill marked paid by hand moves it too, and any bill may have
 * been paid since. Import current statements before reminding anyone.
 *
 * Read-only. Never prints a name or an e-mail: people are uids, walk-ins are
 * numbered. A walk-in whose e-mail belongs to an account counts as that person.
 *
 * Usage:
 *   # Emulator
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_PROJECT_ID=oww-maco \
 *     npx tsx scripts/report-overdue-bills.ts
 *
 *   # Staging / production (--list adds one line per bill)
 *   FIREBASE_PROJECT_ID=oww-maco npx tsx scripts/report-overdue-bills.ts --prod [--list]
 */

import { config as loadEnv } from "dotenv";
import * as path from "path";
import { fileURLToPath } from "url";
import {
  billDocumentOf,
  billPaymentMethodOf,
  isCollectedBeleg,
  type BillDocumentFields,
} from "../shared/src/bill-document.ts";
import { formatBillReference } from "../functions/src/invoice/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const PROD_MODE = argv.includes("--prod");
const LIST = argv.includes("--list");
loadEnv({
  path: PROD_MODE
    ? [path.join(__dirname, ".env"), path.join(__dirname, ".env.local")]
    : [path.join(__dirname, ".env.local"), path.join(__dirname, ".env")],
});

const DAY_MS = 24 * 60 * 60 * 1000;
/** Same as OVERDUE_AFTER_DAYS in the admin; the PDF says "innert 30 Tagen". */
const PAYMENT_TERM_DAYS = 30;

const AGE_BUCKETS = [
  { label: "1-7 days", max: 7 },
  { label: "8-30 days", max: 30 },
  { label: "31-60 days", max: 60 },
  { label: "61-90 days", max: 90 },
  { label: "> 90 days", max: Infinity },
] as const;

type Timestamp = FirebaseFirestore.Timestamp;
type Ref = FirebaseFirestore.DocumentReference;

interface Bill extends BillDocumentFields {
  userId?: Ref | null;
  checkouts?: Ref[];
  referenceNumber: number;
  amount?: number;
  created?: Timestamp;
  paidAt?: Timestamp | null;
  paidVia?: string | null;
  source?: string;
  emailSentAt?: Timestamp | null;
  paymentMethodConfirmationTime?: Timestamp | null;
}

const BILL_FIELDS = [
  "userId", "checkouts", "referenceNumber", "amount", "created", "paidAt",
  "paidVia", "source", "emailSentAt", "paymentMethodConfirmationTime",
  "kind", "document", "paymentMethod", "cancelledAt",
];

interface OverdueBill {
  id: string;
  reference: string;
  type: string;
  person: string;
  amount: number;
  daysOverdue: number;
  /** Due after the newest booked payment of its channel. */
  dueSinceBooking: boolean;
  mailed: boolean;
  renewal: boolean;
}

/** `committed`: a legacy checkout's method is only the tab last tapped until then. */
function paymentType(bill: Bill, checkoutMethod: unknown): string {
  const method = bill.paymentMethodConfirmationTime ? checkoutMethod : null;
  if (billDocumentOf(bill, method) === "sammelrechnung") return "Sammelrechnung";
  // A legacy Sammelrechnung over a single visit resolves to "rechnung"; its
  // checkout still names the Sammelrechnung method.
  if (!bill.document && method === "monthly") return "Sammelrechnung";
  switch (billPaymentMethodOf(bill, method)) {
    case "raisenow":
      return "TWINT (RaiseNow)";
    case "rechnung":
      return "QR-Rechnung";
    case "wallee_terminal":
      return "Terminal (Wallee)";
    default:
      return "not committed";
  }
}

const chf = (n: number) => n.toFixed(2).padStart(10);
const sum = (bills: OverdueBill[]) => bills.reduce((s, b) => s + b.amount, 0);
const tally = (bills: OverdueBill[]) =>
  `${String(bills.length).padStart(4)}  CHF ${chf(sum(bills))}`;

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    groups.set(k, [...(groups.get(k) ?? []), item]);
  }
  return groups;
}

async function main() {
  const { initializeApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");

  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new Error("FIREBASE_PROJECT_ID not set");
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
  if (PROD_MODE && emulatorHost) {
    throw new Error("--prod set but FIRESTORE_EMULATOR_HOST is also set");
  }
  if (!PROD_MODE && !emulatorHost) {
    throw new Error(
      "FIRESTORE_EMULATOR_HOST not set — refusing to read a real project without --prod",
    );
  }
  initializeApp({ projectId });
  const db = getFirestore();
  const nowMs = Date.now();

  // All bills: the paid ones date the last statement import.
  const snap = await db.collection("bills").select(...BILL_FIELDS).get();
  const bills = snap.docs.map((doc) => ({ id: doc.id, data: doc.data() as Bill }));

  const unpaid = bills.filter(
    ({ data }) => !data.cancelledAt && !data.paidAt && !isCollectedBeleg(data),
  );
  const ageDays = (b: Bill) => (nowMs - (b.created?.toMillis() ?? nowMs)) / DAY_MS;
  const pastTerm = unpaid.filter(({ data }) => ageDays(data) > PAYMENT_TERM_DAYS);
  const zero = pastTerm.filter(({ data }) => !((data.amount ?? 0) > 0));
  const due = pastTerm.filter(({ data }) => (data.amount ?? 0) > 0);

  // First checkouts: the legacy method, and a walk-in's e-mail.
  const checkoutRefs = new Map<string, Ref>();
  for (const { data } of due) {
    const ref = data.checkouts?.[0];
    if (ref) checkoutRefs.set(ref.path, ref);
  }
  const checkouts = new Map<string, FirebaseFirestore.DocumentData | undefined>();
  if (checkoutRefs.size > 0) {
    const snaps = await db.getAll(...checkoutRefs.values(), {
      fieldMask: ["paymentMethod", "persons"],
    });
    for (const s of snaps) checkouts.set(s.ref.path, s.data());
  }
  const checkoutOf = (bill: Bill) => checkouts.get(bill.checkouts?.[0]?.path ?? "");
  const guestEmail = (bill: Bill): string | null => {
    const persons = (checkoutOf(bill)?.persons ?? []) as { email?: string | null }[];
    const email = persons.map((p) => p.email?.trim().toLowerCase()).find((e) => !!e);
    return email ?? null;
  };

  const guestEmails = [
    ...new Set(due.filter((b) => !b.data.userId).map((b) => guestEmail(b.data))),
  ].filter((e): e is string => !!e);
  const personByEmail = new Map<string, string>();
  for (let i = 0; i < guestEmails.length; i += 30) {
    const users = await db
      .collection("users")
      .where("email", "in", guestEmails.slice(i, i + 30))
      .select("email")
      .get();
    for (const u of users.docs) personByEmail.set(u.get("email"), u.id);
  }
  guestEmails.forEach((email, i) => {
    if (!personByEmail.has(email)) personByEmail.set(email, `walk-in #${i + 1}`);
  });
  const personOf = (id: string, bill: Bill): string => {
    if (bill.userId) return bill.userId.id;
    const email = guestEmail(bill);
    // Without an e-mail nothing links the bill to another one.
    return email ? personByEmail.get(email)! : `unknown (bill ${id})`;
  };

  const paid = bills.filter(({ data }) => !!data.paidAt);
  const newestPayment = (via: string) =>
    Math.max(
      0,
      ...paid.filter((b) => b.data.paidVia === via).map((b) => b.data.paidAt!.toMillis()),
    );

  const overdue: OverdueBill[] = due.map(({ id, data }) => ({
    id,
    reference: formatBillReference(data),
    type: paymentType(data, checkoutOf(data)?.paymentMethod),
    person: personOf(id, data),
    amount: data.amount ?? 0,
    daysOverdue: Math.ceil(ageDays(data) - PAYMENT_TERM_DAYS),
    dueSinceBooking:
      data.created!.toMillis() + PAYMENT_TERM_DAYS * DAY_MS >
      newestPayment(
        billPaymentMethodOf(data, checkoutOf(data)?.paymentMethod) === "raisenow"
          ? "raisenow"
          : "ebanking",
      ),
    mailed: !!data.emailSentAt,
    renewal: data.source === "membership-renewal",
  }));

  console.log(`${projectId}, ${new Date(nowMs).toISOString().slice(0, 10)}`);
  console.log(`Bills: ${bills.length}, unpaid: ${unpaid.length}, overdue: ${overdue.length}`);
  if (zero.length > 0) console.log(`Skipped, unpaid but CHF 0: ${zero.length}`);

  console.log("\nNewest booked payment per channel");
  for (const [via, group] of groupBy(paid, (b) => b.data.paidVia ?? "-")) {
    console.log(
      `  ${via.padEnd(18)} ${new Date(newestPayment(via)).toISOString().slice(0, 10)}  (${group.length} paid)`,
    );
  }
  if (overdue.length === 0) return;

  console.log("\nTotal overdue");
  console.log(`  ${"all".padEnd(26)} ${tally(overdue)}`);
  console.log(`  ${"overdue at last booking".padEnd(26)} ${tally(overdue.filter((b) => !b.dueSinceBooking))}`);
  console.log(`  ${"overdue since then".padEnd(26)} ${tally(overdue.filter((b) => b.dueSinceBooking))}`);
  console.log(`  ${"membership renewals".padEnd(26)} ${tally(overdue.filter((b) => b.renewal))}`);
  console.log(`  ${"bill mail never sent".padEnd(26)} ${tally(overdue.filter((b) => !b.mailed))}`);

  console.log("\nBy payment type and days overdue");
  const bucketOf = (b: OverdueBill) => AGE_BUCKETS.find((a) => b.daysOverdue <= a.max)!.label;
  const byType = [...groupBy(overdue, (b) => b.type)].sort((a, b) => sum(b[1]) - sum(a[1]));
  for (const [type, group] of [...byType, ["All types", overdue] as const]) {
    console.log(`  ${type.padEnd(26)} ${tally(group)}`);
    const byAge = groupBy(group, bucketOf);
    for (const { label } of AGE_BUCKETS) {
      const aged = byAge.get(label);
      if (aged) console.log(`    ${label.padEnd(24)} ${tally(aged)}`);
    }
  }

  console.log("\nBy person");
  const byPerson = [...groupBy(overdue, (b) => b.person)].sort(
    (a, b) => b[1].length - a[1].length || sum(b[1]) - sum(a[1]),
  );
  const repeat = byPerson.filter(([, group]) => group.length > 1);
  console.log(`  people: ${byPerson.length}, with more than one overdue bill: ${repeat.length}`);
  const bySize = groupBy(byPerson, ([, group]) => String(group.length));
  for (const [size, people] of bySize) {
    console.log(
      `    ${size.padStart(3)} bill(s) each: ${String(people.length).padStart(4)} people  ` +
        `CHF ${chf(sum(people.flatMap(([, group]) => group)))}`,
    );
  }
  if (repeat.length > 0) console.log("  more than one overdue bill:");
  for (const [person, group] of repeat) {
    const types = [...groupBy(group, (b) => b.type)]
      .map(([type, g]) => `${g.length}× ${type}`)
      .join(", ");
    const oldest = Math.max(...group.map((b) => b.daysOverdue));
    console.log(`    ${person.padEnd(30)} ${tally(group)}  oldest ${oldest} d  ${types}`);
  }

  if (LIST) {
    console.log("\nBills, longest overdue first");
    for (const b of [...overdue].sort((a, c) => c.daysOverdue - a.daysOverdue)) {
      console.log(
        `  ${b.reference.padEnd(13)} ${String(b.daysOverdue).padStart(4)} d  CHF ${chf(b.amount)}  ` +
          `${b.type.padEnd(18)} ${b.person}${b.mailed ? "" : "  [never mailed]"}` +
          `${b.dueSinceBooking ? "  [due since last booking]" : ""}`,
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
