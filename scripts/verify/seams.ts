// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Emulator seeding and full-seam helper subcommands (`npm run verify -- seam …`).
 *
 * Seeds both Checkout and Admin base fixtures into the active port-block's
 * Firestore + Auth emulators and provides composable commands for login codes,
 * virtual NFC badge taps, kiosk LTI terminal approval + server-verified Wallee
 * settlement, online Wallee payment stubs (including two-step AUTHORIZED ->
 * delayed FULFILL), monthly Sammelrechnung aggregation, camt.053 ISO-11649
 * XML generation, read-only state inspection, and Storage PDF + EMAIL_CONTRACT
 * deliverable collection.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser, BrowserContext } from "@playwright/test";
import { FieldValue, Timestamp, type Firestore } from "firebase-admin/firestore";
import type { BrowserCore } from "./browser-core.ts";
import {
  VERIFY_PROJECT_ID,
  collectBillDeliverable,
  getVerificationAuth,
  getVerificationFirestore,
} from "./deliverables.ts";
import { generateValidPICCAndCMAC } from "./sdm.ts";
import type { DossierBillArtifact } from "./types.ts";

export const MEMBER_EMAIL = "e2e-test@werkstattwaedi.ch";
export const MEMBER_UID = "e2e-auth-user-001";
export const ADMIN_EMAIL = "admin-e2e@werkstattwaedi.ch";
export const ADMIN_UID = "e2e-admin-user-001";
export const ANNA_UID = "e2e-dir-anna";
export const ANNA_EMAIL = "anna@werkstattwaedi.ch";
export const BRUNO_UID = "e2e-dir-bruno";
export const BRUNO_EMAIL = "bruno@werkstattwaedi.ch";

export const NFC_TAG_UID = "04c339aa1e1890";
export const NFC_USER_ID = "e2e-nfc-user-001";
export const NFC_TAG_UID_2 = "04d448bb2f29a1";
export const NFC_USER_ID_2 = "e2e-nfc-user-002";
export const UNASSIGNED_TAG_UID = "04e557cc3a3bb2";

const WALLEE_PAGE = "https://wallee.invalid";
const stubbedContexts = new WeakSet<BrowserContext>();
const lastWalleeTxBySession = new Map<string, string>();

export interface SeamContext {
  worktreeRoot: string;
  outDir: string;
  appUrls: { checkout: string; admin: string; mcp: string };
  core: Pick<BrowserCore, "session" | "getBrowser" | "ensureRecorder" | "look">;
  onDeliverableCollected?: (deliverable: DossierBillArtifact) => void;
}

function legacyGrants(db: Firestore, ids: string[]) {
  return Object.fromEntries(
    ids.map((id) => [
      id,
      {
        permission: db.doc(`permission/${id}`),
        grantedAt: null,
        grantedBy: null,
        source: "legacy",
      },
    ]),
  );
}

async function clearEmulatorFirestore(): Promise<void> {
  const fsPort = process.env.EMULATOR_FIRESTORE_PORT ?? "8180";
  await fetch(
    `http://127.0.0.1:${fsPort}/emulator/v1/projects/${VERIFY_PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" },
  );
}

async function clearEmulatorAuth(): Promise<void> {
  const authPort = process.env.EMULATOR_AUTH_PORT ?? "9199";
  await fetch(
    `http://127.0.0.1:${authPort}/emulator/v1/projects/${VERIFY_PROJECT_ID}/accounts`,
    { method: "DELETE" },
  );
}

async function ensureAuthUser(uid: string, email: string, password?: string): Promise<string> {
  const auth = getVerificationAuth();
  try {
    const existing = await auth.getUser(uid);
    return existing.uid;
  } catch {
    // Fall through to create.
  }
  const created = await auth.createUser({
    uid,
    email,
    ...(password ? { password } : {}),
    emailVerified: true,
  });
  return created.uid;
}

/**
 * Seeds both Checkout and Admin base fixtures into the active port-block's
 * Firestore and Auth emulators.
 */
export async function seedVerificationEmulators(): Promise<void> {
  const db = getVerificationFirestore();
  const auth = getVerificationAuth();
  const ts = (iso: string) => Timestamp.fromDate(new Date(iso));

  await clearEmulatorFirestore();
  await clearEmulatorAuth();

  // ── Config: pricing & billing ──
  await db.doc("config/pricing").set({
    entryFees: {
      erwachsen: { regular: 15 },
      kind: { regular: 7.5 },
      firma: { regular: 30 },
    },
    slaLayerPrice: { none: 0.01, member: 0.008 },
    workshops: {
      holz: { label: "Holz", order: 1 },
      metall: {
        label: "Metall",
        order: 2,
        pinnedMachines: ["e2e-machine-metall"],
      },
      textil: { label: "Textil", order: 3 },
      keramik: { label: "Keramik", order: 4 },
      schmuck: { label: "Schmuck", order: 5 },
      glas: { label: "Glas", order: 6 },
      stein: { label: "Stein", order: 7 },
      malen: { label: "Malen und Basteln", order: 8 },
      makerspace: { label: "Maker Space", order: 9 },
      diverses: { label: "Diverses", order: 10 },
    },
    labels: {
      units: { h: "Std.", m2: "m²", m: "m", stk: "Stk.", kg: "kg", chf: "CHF" },
      discounts: { none: "Normal", member: "Mitglied" },
    },
  });

  await db.doc("config/billing").set({
    nextBillNumber: 430010,
    referenceNumberFormat: "shifted-v1",
  });

  await db.doc("config/flags").set({
    values: { walleeWeb: true },
  });

  // ── Catalog items ──
  const seedCatalog = async (id: string, doc: Record<string, unknown>) => {
    await db.collection("catalog").doc(id).set(doc);
  };

  await seedCatalog("e2e-item-1", {
    code: "9001",
    name: "E2E Testmaterial",
    workshops: ["holz"],
    category: [],
    active: true,
    userCanAdd: true,
    description: "Testmaterial für E2E Tests",
    variants: [{ id: "default", pricingModel: "area", unitPrice: { default: 10, member: 8 } }],
  });

  await seedCatalog("e2e-item-2", {
    code: "9002",
    name: "E2E Holzplatte",
    workshops: ["holz"],
    category: [],
    active: true,
    userCanAdd: true,
    variants: [{ id: "default", pricingModel: "area", unitPrice: { default: 5, member: 4 } }],
  });

  await seedCatalog("e2e-item-count", {
    code: "9010",
    name: "Schleifpapier",
    workshops: ["holz"],
    category: [],
    active: true,
    userCanAdd: true,
    variants: [{ id: "default", pricingModel: "count", unitPrice: { default: 2, member: 1.5 } }],
  });

  await seedCatalog("e2e-item-3", {
    code: "9003",
    name: "Filament",
    workshops: ["makerspace"],
    category: [],
    active: true,
    userCanAdd: true,
    variants: [{ id: "default", pricingModel: "weight", unitPrice: { default: 65, member: 65 } }],
  });

  await seedCatalog("e2e-item-4", {
    code: "9004",
    name: "Filament (Spezial)",
    workshops: ["makerspace"],
    category: [],
    active: true,
    userCanAdd: true,
    variants: [{ id: "default", pricingModel: "weight", unitPrice: { default: 105, member: 105 } }],
  });

  await seedCatalog("e2e-item-sla", {
    code: "9099",
    name: "E2E SLA Resin",
    workshops: ["makerspace"],
    category: [],
    active: true,
    userCanAdd: true,
    variants: [{ id: "default", pricingModel: "sla", unitPrice: { default: 250, member: 200 } }],
  });

  await seedCatalog("e2e-item-multivariant", {
    code: "9200",
    name: "E2E Sperrholz",
    workshops: ["holz"],
    category: [],
    active: true,
    userCanAdd: true,
    variants: [
      { id: "default", label: "Per m²", pricingModel: "area", unitPrice: { default: 30, member: 25 } },
      { id: "a3", label: "Zuschnitt A3", pricingModel: "count", unitPrice: { default: 3.8, member: 3.15 } },
    ],
  });

  await seedCatalog("e2e-machine-metall", {
    code: "9100",
    name: "Standbohrmaschine",
    workshops: ["metall"],
    category: ["Maschinen"],
    active: true,
    userCanAdd: false,
    type: "machine",
    description: "Manuelle Stundenerfassung (kein MaCo)",
    variants: [{ id: "default", pricingModel: "time", unitPrice: { default: 30, member: 15 } }],
  });

  await seedCatalog("e2e-cat-ahorn", {
    code: "3001",
    name: "Ahorn 30 mm",
    labelName: "Ahorn",
    labelMass: "30 mm",
    workshops: ["holz"],
    category: ["Holz"],
    active: true,
    userCanAdd: true,
    variants: [{ id: "default", pricingModel: "area", unitPrice: { default: 72 } }],
    modifiedAt: ts("2026-05-01T10:00:00Z"),
  });

  await seedCatalog("e2e-cat-eiche", {
    code: "3002",
    name: "Eiche 40 mm",
    labelName: "Eiche",
    labelMass: "40 mm",
    workshops: ["holz"],
    category: ["Holz"],
    active: true,
    userCanAdd: true,
    variants: [{ id: "default", pricingModel: "area", unitPrice: { default: 96 } }],
    modifiedAt: ts("2026-06-15T10:00:00Z"),
  });

  await seedCatalog("e2e-membership", {
    code: "9101",
    name: "Mitgliedschaft",
    workshops: [],
    category: [],
    active: true,
    userCanAdd: false,
    variants: [
      { id: "single", label: "Einzel", pricingModel: "direct", unitPrice: { default: 80 } },
      { id: "family", label: "Familie", pricingModel: "direct", unitPrice: { default: 120 } },
    ],
  });

  await seedCatalog("e2e-badge", {
    code: "9300",
    name: "Badge",
    workshops: ["diverses"],
    category: ["Badge"],
    active: true,
    userCanAdd: false,
    variants: [
      { id: "standard", label: "Badge", pricingModel: "direct", unitPrice: { default: 5 } },
      { id: "gratis", label: "Badge (gratis)", pricingModel: "direct", unitPrice: { default: 0 } },
    ],
  });

  await db.doc("config/catalog-references").set({
    membership: db.doc("catalog/e2e-membership"),
    badge: db.doc("catalog/e2e-badge"),
  });

  await db.collection("price_lists").doc("e2e-pricelist-holz").set({
    name: "Holz — Aushang Werkstatt",
    items: ["e2e-cat-ahorn", "e2e-cat-eiche"],
    active: true,
    generatedAt: ts("2026-06-01T10:00:00Z"),
  });

  // ── Permissions & Machines ──
  await db.collection("permission").doc("laser").set({ name: "Laser Cutter" });
  await db.collection("permission").doc("fraese").set({ name: "CNC Fräse" });

  await db.collection("machine").doc("e2e-laser").set({
    name: "Lasercutter",
    workshop: "holz",
    requiredPermission: [db.doc("permission/laser")],
    maco: null,
  });
  await db.collection("machine").doc("e2e-cnc").set({
    name: "CNC Fräse",
    workshop: "metall",
    requiredPermission: [db.doc("permission/fraese")],
    maco: null,
    blocked: {
      kind: "problem",
      note: "Spindel macht Geräusche, bis Techniker geprüft hat nicht benutzen.",
      byName: "Admin Tester",
      at: ts("2026-06-28T10:00:00Z"),
    },
  });

  // ── Users & Auth accounts ──
  await ensureAuthUser(MEMBER_UID, MEMBER_EMAIL, "test-password-123");
  await db.collection("users").doc(MEMBER_UID).set({
    firstName: "E2E",
    lastName: "Testuser",
    email: MEMBER_EMAIL,
    roles: ["vereinsmitglied"],
    permissions: legacyGrants(db, ["laser"]),
    userType: "erwachsen",
    billingAddress: {
      company: "",
      street: "Seestrasse 12",
      zip: "8820",
      city: "Wädenswil",
    },
    termsAcceptedAt: FieldValue.serverTimestamp(),
    created: FieldValue.serverTimestamp(),
  });

  await ensureAuthUser(ADMIN_UID, ADMIN_EMAIL, "admin-password-123");
  await db.collection("users").doc(ADMIN_UID).set({
    firstName: "Admin",
    lastName: "Tester",
    email: ADMIN_EMAIL,
    roles: ["admin", "vereinsmitglied"],
    permissions: {},
    userType: "erwachsen",
    termsAcceptedAt: FieldValue.serverTimestamp(),
    created: FieldValue.serverTimestamp(),
  });
  await auth.setCustomUserClaims(ADMIN_UID, { admin: true });
  const claimDeadline = Date.now() + 10_000;
  while (Date.now() < claimDeadline) {
    const rec = await auth.getUser(ADMIN_UID);
    if ((rec.customClaims ?? {}).admin === true) break;
    await new Promise((r) => setTimeout(r, 150));
  }

  // Directory users
  await db.collection("users").doc(ANNA_UID).set({
    firstName: "Anna",
    lastName: "Architektin",
    email: ANNA_EMAIL,
    roles: ["vereinsmitglied"],
    permissions: {},
    userType: "erwachsen",
    billingAddress: {
      company: "",
      street: "Dorfstrasse 5",
      zip: "8820",
      city: "Wädenswil",
    },
    termsAcceptedAt: FieldValue.serverTimestamp(),
    created: FieldValue.serverTimestamp(),
  });

  await db.collection("users").doc(BRUNO_UID).set({
    firstName: "Bruno",
    lastName: "Bastler",
    email: BRUNO_EMAIL,
    roles: ["vereinsmitglied"],
    permissions: legacyGrants(db, ["laser"]),
    userType: "erwachsen",
    termsAcceptedAt: FieldValue.serverTimestamp(),
    created: FieldValue.serverTimestamp(),
  });

  await db.collection("machine_reports").doc("e2e-report-1").set({
    machine: db.doc("machine/e2e-laser"),
    message: "Achse klemmt beim Verfahren",
    userId: db.doc(`users/${ANNA_UID}`),
    reporterName: null,
    created: ts("2026-06-28T09:00:00Z"),
    status: "open",
    resolvedAt: null,
  });

  // NFC badge users + tokens (`UNASSIGNED_TAG_UID` intentionally has no tokens doc)
  const nfcMemRef = db.collection("memberships").doc("e2e-nfc-membership");
  const nfcUserRef = db.collection("users").doc(NFC_USER_ID);
  await nfcUserRef.set({
    firstName: "NFC",
    lastName: "Tester",
    email: "nfc@test.com",
    roles: ["vereinsmitglied"],
    activeMembership: nfcMemRef,
    celebratedMembershipId: "e2e-nfc-membership",
    permissions: legacyGrants(db, ["laser"]),
    userType: "erwachsen",
    billingAddress: {
      company: "",
      street: "Seestrasse 12",
      zip: "8820",
      city: "Wädenswil",
    },
    termsAcceptedAt: FieldValue.serverTimestamp(),
    created: FieldValue.serverTimestamp(),
  });
  await nfcMemRef.set({
    type: "single",
    status: "active",
    ownerUserId: nfcUserRef,
    owner: nfcUserRef,
    members: [nfcUserRef],
    autoRenew: true,
    lastPaidAt: Timestamp.fromMillis(Date.now() - 30 * 86400_000),
    validUntil: Timestamp.fromMillis(Date.now() + 335 * 86400_000),
    paymentCheckouts: [],
    created: Timestamp.fromMillis(Date.now() - 30 * 86400_000),
  });
  await db.collection("tokens").doc(NFC_TAG_UID).set({
    userId: nfcUserRef,
    label: "E2E Test Tag",
    deactivated: null,
    firstGreetedAt: Timestamp.fromMillis(Date.now() - 24 * 3600 * 1000),
    registered: FieldValue.serverTimestamp(),
  });

  await db.collection("users").doc(NFC_USER_ID_2).set({
    firstName: "Zweit",
    lastName: "Badge",
    email: "badge2@test.com",
    roles: ["vereinsmitglied"],
    permissions: legacyGrants(db, ["laser"]),
    userType: "erwachsen",
    billingAddress: {
      company: "",
      street: "Seestrasse 12",
      zip: "8820",
      city: "Wädenswil",
    },
    termsAcceptedAt: FieldValue.serverTimestamp(),
    created: FieldValue.serverTimestamp(),
  });
  await db.collection("tokens").doc(NFC_TAG_UID_2).set({
    userId: db.doc(`users/${NFC_USER_ID_2}`),
    label: "E2E Test Tag 2",
    deactivated: null,
    firstGreetedAt: Timestamp.fromMillis(Date.now() - 24 * 3600 * 1000),
    registered: FieldValue.serverTimestamp(),
  });
}

function resolveUserUid(input?: string | boolean): string {
  if (!input || typeof input !== "string" || input === "member") return MEMBER_UID;
  if (input === "admin") return ADMIN_UID;
  if (input === "anna") return ANNA_UID;
  if (input === "bruno") return BRUNO_UID;
  if (input === "nfc") return NFC_USER_ID;
  return input;
}

function resolveEmailAlias(input: string): string {
  if (input === "member") return MEMBER_EMAIL;
  if (input === "admin") return ADMIN_EMAIL;
  if (input === "anna") return ANNA_EMAIL;
  if (input === "bruno") return BRUNO_EMAIL;
  return input.trim();
}

async function clearCheckoutsDeep(db: Firestore): Promise<void> {
  const fixedIds = [
    "e2e-open-checkout-001",
    "dossier-admin-visit",
    "dossier-wallee-paid-visit",
    "e2eOnlineOlder-visit",
    "e2eOnlineNewer-visit",
  ];
  for (const id of fixedIds) {
    const items = await db.collection("checkouts").doc(id).collection("items").get();
    if (!items.empty) {
      const batch = db.batch();
      items.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  }
  const existing = await db.collection("checkouts").get();
  for (const doc of existing.docs) {
    const items = await doc.ref.collection("items").get();
    const batch = db.batch();
    items.docs.forEach((d) => batch.delete(d.ref));
    batch.delete(doc.ref);
    await batch.commit();
  }
}

async function clearCollections(db: Firestore, ...names: string[]): Promise<void> {
  for (const name of names) {
    const snap = await db.collection(name).get();
    if (snap.empty) continue;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
}

async function waitForLoginCode(
  db: Firestore,
  email: string,
  timeoutMs = 8000,
): Promise<string> {
  const normalized = email.trim().toLowerCase();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await db
      .collection("loginCodes")
      .where("email", "==", normalized)
      .get();
    if (!snap.empty) {
      const unconsumed = snap.docs
        .map((d) => ({ id: d.id, data: d.data() }))
        .filter((x) => !x.data.consumedAt && typeof x.data.debugCode === "string")
        .sort(
          (a, b) =>
            (b.data.created?.toMillis?.() ?? 0) - (a.data.created?.toMillis?.() ?? 0),
        );
      if (unconsumed.length > 0) {
        return unconsumed[0].data.debugCode as string;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for loginCodes debugCode for ${normalized}`);
}

export function validScorFor(referenceNumber: number): string {
  const payload = String(referenceNumber).padStart(9, "0");
  const rearranged = payload + "RF00";
  const numeric = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let mod = 0;
  for (const digit of numeric) mod = (mod * 10 + Number(digit)) % 97;
  const check = String(98 - mod).padStart(2, "0");
  return `RF${check}${payload}`;
}

export function parseReferenceNumber(raw: string): number {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const formatted = /^(?:[A-Z]{2}-)(\d+)(?:-(\d))?$/i.exec(trimmed);
  if (formatted) {
    return Number(formatted[1]) * 10 + Number(formatted[2] ?? "0");
  }
  throw new Error(`Invalid bill reference number "${raw}" (expected integer or RE-430001[-1])`);
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function ensureWalleeRouteStub(context: BrowserContext): Promise<void> {
  if (stubbedContexts.has(context)) return;
  stubbedContexts.add(context);
  await context.route(`${WALLEE_PAGE}/**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!DOCTYPE html><title>Wallee</title><h1>Wallee Payment Page</h1>",
    }),
  );
}

async function handleSeedSubcommand(
  kind: string,
  flags: Record<string, string | boolean>,
  ctx: SeamContext,
): Promise<string> {
  const db = getVerificationFirestore();

  if (kind === "visit") {
    const uid = resolveUserUid(flags.user);
    const userRef = db.collection("users").doc(uid);
    const userSnap = await userRef.get();
    const u = userSnap.data() ?? {};
    const fullName =
      u.firstName && u.lastName ? `${u.firstName} ${u.lastName}` : "E2E Testuser";
    const email = (u.email as string) || MEMBER_EMAIL;
    const now = Timestamp.now();

    const ref = db.collection("checkouts").doc();
    await ref.set({
      userId: userRef,
      status: "open",
      usageType: "regular",
      created: now,
      workshopsVisited: ["holz"],
      persons: [
        {
          name: fullName,
          email,
          userType: u.userType ?? "erwachsen",
          userRef,
        },
      ],
      modifiedBy: uid,
      modifiedAt: now,
      firebaseUid: uid,
    });
    await ref.collection("items").add({
      workshop: "holz",
      description: "Schleifpapier",
      origin: "manual",
      catalogId: null,
      pricingModel: "count",
      created: now,
      quantity: 3,
      unitPrice: 2,
      totalPrice: 6,
    });
    return JSON.stringify({ visitId: ref.id, userId: uid }, null, 2);
  }

  if (kind === "active-membership") {
    const uid = resolveUserUid(flags.user);
    const memType = flags.type === "family" ? "family" : "single";
    const userRef = db.collection("users").doc(uid);
    const memRef = db.collection("memberships").doc("dossier-active-mem");
    const start = Timestamp.fromMillis(Date.now() - 30 * 86400_000);
    const end = Timestamp.fromMillis(Date.now() + 335 * 86400_000);
    await memRef.set({
      owner: userRef,
      ownerUserId: userRef,
      members: [userRef],
      type: memType,
      status: "active",
      autoRenew: true,
      startDate: start,
      endDate: end,
      lastPaidAt: start,
      validUntil: end,
      paymentCheckouts: [],
      created: start,
    });
    await userRef.set({ activeMembership: memRef }, { merge: true });
    return JSON.stringify(
      { membershipId: "dossier-active-mem", userId: uid, type: memType },
      null,
      2,
    );
  }

  if (kind === "open-bills") {
    const uid = resolveUserUid(flags.user);
    const userRef = db.collection("users").doc(uid);
    const userSnap = await userRef.get();
    const u = userSnap.data() ?? {};
    const fullName =
      u.firstName && u.lastName ? `${u.firstName} ${u.lastName}` : "E2E Testuser";
    const email = (u.email as string) || MEMBER_EMAIL;
    const daysAgo = (n: number) => Timestamp.fromMillis(Date.now() - n * 86400_000);

    await db.doc("config/paymentImport").set({ reconciledUntil: daysAgo(10) });

    const seedOne = async (
      id: string,
      referenceNumber: number,
      amount: number,
      ageDays: number,
    ) => {
      const visitRef = db.collection("checkouts").doc(`${id}-visit`);
      await visitRef.set({
        userId: userRef,
        status: "closed",
        usageType: "regular",
        created: daysAgo(ageDays),
        closedAt: daysAgo(ageDays),
        workshopsVisited: ["holz"],
        persons: [
          {
            name: fullName,
            email,
            userType: u.userType ?? "erwachsen",
            userRef,
          },
        ],
        summary: {
          totalPrice: amount,
          entryFees: 15,
          machineCost: 0,
          materialCost: Math.max(0, amount - 15),
          tip: 0,
          discountAmount: 0,
        },
      });
      const materialAmount = Math.max(0, amount - 15);
      await visitRef.collection("items").doc("item-1").set({
        workshop: "holz",
        description: "Multiplex Birke 18 mm",
        origin: "manual",
        catalogId: null,
        pricingModel: "area",
        created: daysAgo(ageDays),
        quantity: 0.5,
        unitPrice: materialAmount * 2,
        totalPrice: materialAmount,
      });
      await db.collection("bills").doc(id).set({
        userId: userRef,
        checkouts: [visitRef],
        referenceNumber,
        amount,
        currency: "CHF",
        paymentMethod: "rechnung",
        document: "rechnung",
        paymentMethodConfirmationTime: daysAgo(ageDays),
        paymentMethodConfirmationSource: "user",
        storagePath: null,
        pdfGeneratedAt: null,
        created: daysAgo(ageDays),
        paidAt: null,
        paidVia: null,
      });
      return id;
    };

    const older = await seedOne("e2eOnlineOlder", 2500010, 42.5, 40);
    const newer = await seedOne("e2eOnlineNewer", 2500020, 18, 2);

    const triggersUrl = pathToFileURL(
      join(ctx.worktreeRoot, "functions/lib/src/invoice/bill_triggers.js"),
    ).href;
    const { tryGeneratePdf } = (await import(triggersUrl)) as {
      tryGeneratePdf: (billId: string, opts?: { force?: boolean }) => Promise<void>;
    };
    await tryGeneratePdf(older, { force: true });
    await tryGeneratePdf(newer, { force: true });

    return JSON.stringify({ older, newer }, null, 2);
  }

  if (kind === "admin-correction-bills" || kind === "unpaid-visit-bill") {
    const annaRef = db.doc(`users/${ANNA_UID}`);
    const created = Timestamp.fromDate(new Date("2026-11-15T10:00:00Z"));
    const visitId = "dossier-admin-visit";
    const origBillId = "dossier-admin-bill-orig";
    const origRef = 4300010; // RE-430001
    const walleeVisitId = "dossier-wallee-paid-visit";
    const walleeBillId = "dossier-wallee-paid-bill";
    const walleeRef = 4300020; // RE-430002

    await db
      .doc("config/billing")
      .set({ nextBillNumber: 430010, referenceNumberFormat: "shifted-v1" }, { merge: true });

    await db.collection("checkouts").doc(visitId).set({
      userId: annaRef,
      status: "closed",
      usageType: "regular",
      created,
      closedAt: created,
      workshopsVisited: ["holz"],
      persons: [
        {
          name: "Anna Architektin",
          email: ANNA_EMAIL,
          userType: "erwachsen",
          userRef: annaRef,
        },
      ],
      billRef: db.doc(`bills/${origBillId}`),
      paymentMethod: "rechnung",
      summary: {
        totalPrice: 43,
        entryFees: 15,
        machineCost: 0,
        materialCost: 28,
        tip: 0,
        discountAmount: 0,
      },
      modifiedBy: null,
      modifiedAt: created,
    });
    await db
      .collection("checkouts")
      .doc(visitId)
      .collection("items")
      .doc("item-1")
      .set({
        workshop: "holz",
        description: "Ahorn Massivholz 30 mm",
        type: "material",
        origin: "manual",
        catalogId: null,
        created,
        quantity: 0.5,
        unitPrice: 56,
        totalPrice: 28,
      });
    await db.collection("bills").doc(origBillId).set({
      userId: annaRef,
      checkouts: [db.doc(`checkouts/${visitId}`)],
      referenceNumber: origRef,
      amount: 43,
      currency: "CHF",
      paymentMethod: "rechnung",
      document: "rechnung",
      kind: "invoice",
      storagePath: null,
      created,
      paidAt: null,
      paidVia: null,
      pdfGeneratedAt: null,
      emailSentAt: created,
      paymentMethodConfirmationTime: created,
      paymentMethodConfirmationSource: "user",
      aggregatedIntoBillRef: null,
      source: "checkout",
    });

    await db.collection("checkouts").doc(walleeVisitId).set({
      userId: annaRef,
      status: "closed",
      usageType: "regular",
      created,
      closedAt: created,
      workshopsVisited: ["holz"],
      persons: [
        {
          name: "Anna Architektin",
          email: ANNA_EMAIL,
          userType: "erwachsen",
          userRef: annaRef,
        },
      ],
      billRef: db.doc(`bills/${walleeBillId}`),
      paymentMethod: "wallee_web",
      summary: {
        totalPrice: 21,
        entryFees: 15,
        machineCost: 0,
        materialCost: 6,
        tip: 0,
        discountAmount: 0,
      },
      modifiedBy: null,
      modifiedAt: created,
    });
    await db.collection("bills").doc(walleeBillId).set({
      userId: annaRef,
      checkouts: [db.doc(`checkouts/${walleeVisitId}`)],
      referenceNumber: walleeRef,
      amount: 21,
      currency: "CHF",
      paymentMethod: "wallee_web",
      document: "quittung",
      kind: "invoice",
      storagePath: null,
      created,
      paidAt: created,
      paidVia: "wallee_web",
      walleeTransactionId: 99123,
      walleePaymentBrand: "TWINT",
      pdfGeneratedAt: null,
      emailSentAt: created,
      paymentMethodConfirmationTime: created,
      paymentMethodConfirmationSource: "online",
      aggregatedIntoBillRef: null,
      source: "checkout",
    });

    return JSON.stringify(
      { visitId, origBillId, origRef, walleeBillId, walleeRef },
      null,
      2,
    );
  }

  if (kind === "camt053") {
    const outArg = typeof flags.out === "string" ? flags.out : "";
    const entriesArg = typeof flags.entries === "string" ? flags.entries : "";
    if (!outArg || !entriesArg) {
      throw new Error(
        "seam seed camt053 requires --out <file> --entries <refNumber:amount,...>",
      );
    }
    const debtorName =
      typeof flags.debtor === "string" ? flags.debtor : "Anna Architektin";
    const parsedEntries = entriesArg
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((pair, idx) => {
        const [rawRef, rawAmt] = pair.split(":");
        if (!rawRef || !rawAmt || Number.isNaN(Number(rawAmt))) {
          throw new Error(`Invalid --entries item "${pair}" (expected refNumber:amount)`);
        }
        const referenceNumber = parseReferenceNumber(rawRef);
        const scor = validScorFor(referenceNumber);
        const amount = Number(rawAmt).toFixed(2);
        const day = String(Math.min(28, 20 + idx)).padStart(2, "0");
        return { referenceNumber, scor, amount, bookingDate: `2026-11-${day}` };
      });

    const xmlEntries = parsedEntries
      .map(
        (e) => `    <Ntry>
      <Amt Ccy="CHF">${escapeXml(e.amount)}</Amt>
      <CdtDbtInd>CRDT</CdtDbtInd>
      <BookgDt><Dt>${escapeXml(e.bookingDate)}</Dt></BookgDt>
      <NtryDtls><TxDtls>
        <RltdPties><Dbtr><Nm>${escapeXml(debtorName)}</Nm></Dbtr></RltdPties>
        <RmtInf><Strd><CdtrRefInf><Ref>${escapeXml(e.scor)}</Ref></CdtrRefInf></Strd></RmtInf>
      </TxDtls></NtryDtls>
    </Ntry>`,
      )
      .join("\n");

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
  <BkToCstmrStmt><Stmt>
    <CreDtTm>2026-11-25T23:59:59Z</CreDtTm>
    <FrToDt><FrDtTm>2026-11-01T00:00:00Z</FrDtTm><ToDtTm>2026-11-25T23:59:59Z</ToDtTm></FrToDt>
    <Acct><Id><IBAN>CH9300762011623852957</IBAN></Id></Acct>
${xmlEntries}
  </Stmt></BkToCstmrStmt>
</Document>
`;
    const outFile = resolve(outArg);
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, xml);
    return JSON.stringify({ outFile, entries: parsedEntries }, null, 2);
  }

  throw new Error(
    `Unknown seam seed kind "${kind}" (supported: visit, active-membership, open-bills, admin-correction-bills, camt053)`,
  );
}

async function resolveUserDocForInspect(
  db: Firestore,
  arg: string,
): Promise<{ uid: string; data: FirebaseFirestore.DocumentData } | null> {
  const mappedUid = resolveUserUid(arg);
  const direct = await db.collection("users").doc(mappedUid).get();
  if (direct.exists) return { uid: direct.id, data: direct.data()! };

  const email = resolveEmailAlias(arg).toLowerCase();
  const byEmail = await db.collection("users").where("email", "==", email).limit(1).get();
  if (!byEmail.empty) {
    return { uid: byEmail.docs[0].id, data: byEmail.docs[0].data() };
  }
  return null;
}

async function handleInspectSubcommand(what: string, arg?: string): Promise<string> {
  const db = getVerificationFirestore();
  const auth = getVerificationAuth();

  if (what === "user") {
    if (!arg) throw new Error("seam inspect user <email|uid|member|admin|anna|bruno>");
    const found = await resolveUserDocForInspect(db, arg);
    if (!found) return `no users doc matching "${arg}"`;
    let authRec: Awaited<ReturnType<typeof auth.getUser>> | null = null;
    try {
      authRec = await auth.getUser(found.uid);
    } catch {
      authRec = null;
    }
    const d = found.data;
    return JSON.stringify(
      {
        uid: found.uid,
        doc: {
          name: `${d.firstName ?? ""} ${d.lastName ?? ""}`.trim(),
          email: d.email ?? null,
          phone: d.phone ?? null,
          roles: d.roles ?? [],
          userType: d.userType ?? null,
          termsAccepted: !!d.termsAcceptedAt,
          activeMembership: d.activeMembership?.path ?? null,
          billingAddress: d.billingAddress ?? null,
        },
        auth: authRec
          ? {
              email: authRec.email ?? null,
              phone: authRec.phoneNumber ?? null,
              disabled: authRec.disabled,
              claims: authRec.customClaims ?? {},
              providers: authRec.providerData.map((p) => p.providerId),
            }
          : "NO AUTH RECORD",
      },
      null,
      2,
    );
  }

  if (what === "bills") {
    const snap = arg
      ? await (async () => {
          const u = await resolveUserDocForInspect(db, arg);
          const uid = u?.uid ?? arg;
          return db.collection("bills").where("userId", "==", db.collection("users").doc(uid)).get();
        })()
      : await db.collection("bills").get();
    return JSON.stringify(
      snap.docs.map((b) => ({
        id: b.id,
        referenceNumber: b.get("referenceNumber"),
        document: b.get("document") ?? null,
        paymentMethod: b.get("paymentMethod") ?? null,
        kind: b.get("kind") ?? "invoice",
        amount: b.get("amount") ?? b.get("total") ?? null,
        paidAt: b.get("paidAt")?.toDate?.()?.toISOString?.() ?? null,
        paidVia: b.get("paidVia") ?? null,
        hasPdf: !!b.get("storagePath"),
        supersededBy: b.get("supersededByBillRef")?.id ?? null,
      })),
      null,
      2,
    );
  }

  if (what === "checkout") {
    const snap = arg
      ? await (async () => {
          const direct = await db.collection("checkouts").doc(arg).get();
          if (direct.exists) return { docs: [direct] };
          const u = await resolveUserDocForInspect(db, arg);
          const uid = u?.uid ?? arg;
          return db
            .collection("checkouts")
            .where("userId", "==", db.collection("users").doc(uid))
            .get();
        })()
      : await db.collection("checkouts").get();
    const out = [];
    for (const c of snap.docs) {
      const items = await c.ref.collection("items").get();
      out.push({
        id: c.id,
        status: c.get("status"),
        usageType: c.get("usageType"),
        workshopsVisited: c.get("workshopsVisited") ?? [],
        paymentMethod: c.get("paymentMethod") ?? null,
        billId: c.get("billRef")?.id ?? null,
        items: items.docs.map((i) => ({
          name: i.get("name") ?? i.get("description"),
          workshop: i.get("workshop") ?? null,
          origin: i.get("origin") ?? null,
          quantity: i.get("quantity"),
          unitPrice: i.get("unitPrice"),
          totalPrice: i.get("totalPrice"),
        })),
      });
    }
    return JSON.stringify(out, null, 2);
  }

  if (what === "membership") {
    const u = await resolveUserDocForInspect(db, arg ?? "member");
    const uid = u?.uid ?? arg ?? MEMBER_UID;
    const user = await db.collection("users").doc(uid).get();
    const ref = user.get("activeMembership");
    if (!ref) return `users/${uid} has no activeMembership`;
    const m = await ref.get();
    const invites = await ref.collection("invites").get();
    return JSON.stringify(
      {
        id: ref.id,
        type: m.get("type"),
        status: m.get("status"),
        validUntil: m.get("validUntil")?.toDate?.()?.toISOString?.() ?? null,
        owner: m.get("ownerUserId")?.path ?? m.get("owner")?.path ?? null,
        members: ((m.get("members") ?? []) as Array<{ path: string }>).map((r) => r.path),
        invites: invites.docs.map((i: FirebaseFirestore.QueryDocumentSnapshot) => ({
          id: i.id,
          email: i.get("email"),
          status: i.get("status"),
        })),
      },
      null,
      2,
    );
  }

  if (what === "token") {
    if (!arg) throw new Error("seam inspect token <badgeUid>");
    const t = await db.collection("tokens").doc(arg).get();
    return t.exists
      ? JSON.stringify(
          {
            uid: arg,
            owner: t.get("userId")?.path ?? null,
            label: t.get("label"),
            lastSdmCounter: t.get("lastSdmCounter") ?? null,
          },
          null,
          2,
        )
      : `tokens/${arg} does not exist (unregistered badge)`;
  }

  if (what === "catalog") {
    const snap = await db.collection("catalog").where("active", "==", true).get();
    const rows = snap.docs
      .map((d) => ({
        code: String(d.get("code") ?? ""),
        name: String(d.get("name") ?? ""),
        workshops: (d.get("workshops") ?? []) as string[],
        type: String(d.get("type") ?? "material"),
        userCanAdd: d.get("userCanAdd") !== false,
        variants: ((d.get("variants") ?? []) as Array<Record<string, any>>).map(
          (v) =>
            `${v.id}:${v.pricingModel}@${v.unitPrice?.default ?? "?"}` +
            (typeof v.unitPrice?.member === "number" ? `/${v.unitPrice.member}` : ""),
        ),
      }))
      .filter((r) => !arg || r.workshops.includes(arg));
    return rows
      .map(
        (r) =>
          `${r.code} | ${r.name} | ${r.workshops.join(",")} | ${r.variants.join(" ")}${r.userCanAdd ? "" : " | NOT user-addable"}`,
      )
      .join("\n");
  }

  if (what === "pricelists") {
    const snap = await db.collection("price_lists").get();
    return snap.docs
      .map(
        (d) =>
          `${d.id} | ${d.get("name")} | ${(d.get("items") ?? []).length} items | active=${d.get("active")} -> /visit/add/list/${d.id}`,
      )
      .join("\n");
  }

  if (what === "machines") {
    const snap = await db.collection("machine").get();
    return snap.docs
      .map(
        (d) =>
          `${d.id} | ${d.get("name")} | workshop=${d.get("workshop")} | blocked=${d.get("blocked")?.kind ?? "no"}`,
      )
      .join("\n");
  }

  throw new Error(
    "seam inspect <user|bills|checkout|membership|token|catalog|pricelists|machines> [arg]",
  );
}

export async function handleSeamCommand(
  args: string[],
  flags: Record<string, string | boolean>,
  ctx: SeamContext,
): Promise<string> {
  const [subcmd, ...rest] = args;
  const db = getVerificationFirestore();

  switch (subcmd) {
    case "reset": {
      await clearCheckoutsDeep(db);
      await clearCollections(
        db,
        "bills",
        "testing_wallee",
        "loginCodes",
        "paymentImports",
      );
      await db
        .doc("config/paymentImport")
        .delete()
        .catch(() => undefined);
      const tempMemRef = db.collection("memberships").doc("dossier-active-mem");
      if ((await tempMemRef.get()).exists) {
        await tempMemRef.delete();
      }
      await db
        .collection("users")
        .doc(MEMBER_UID)
        .update({ activeMembership: FieldValue.delete() })
        .catch(() => undefined);
      await db
        .doc("config/billing")
        .set({ nextBillNumber: 430010, referenceNumberFormat: "shifted-v1" });
      await db
        .doc("config/flags")
        .set({ values: { walleeWeb: true } });
      for (const tagUid of [NFC_TAG_UID, NFC_TAG_UID_2]) {
        await db
          .doc(`tokens/${tagUid}`)
          .update({
            lastSdmCounter: FieldValue.delete(),
            firstGreetedAt: Timestamp.fromMillis(Date.now() - 24 * 3600 * 1000),
          })
          .catch(() => undefined);
      }
      await db
        .doc(`tokens/${UNASSIGNED_TAG_UID}`)
        .delete()
        .catch(() => undefined);
      return "reset transient collections (checkouts+items, bills, testing_wallee, loginCodes, temporary memberships, badge counters)";
    }

    case "sign-in": {
      const [sessionName, who = "member"] = rest;
      if (!sessionName) throw new Error("seam sign-in <session> <member|admin|email>");
      const email = resolveEmailAlias(who);
      const s = ctx.core.session(sessionName);

      // Clear prior login codes for this email so per-email rate limits don't trigger.
      const priorCodes = await db
        .collection("loginCodes")
        .where("email", "==", email.toLowerCase())
        .get();
      if (!priorCodes.empty) {
        const batch = db.batch();
        priorCodes.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }

      const loginPath = s.kiosk ? "/login?kiosk" : "/login";
      await s.page.goto(loginPath);
      await s.page.getByTestId("login-email-input").fill(email);
      await s.page.getByTestId("login-email-submit").click();
      await s.page.getByTestId("login-code-stage").waitFor({ state: "visible", timeout: 10_000 });
      const code = await waitForLoginCode(db, email);
      await s.page.getByTestId("login-code-input").fill(code);
      await s.page.getByTestId("login-code-submit").click();
      await s.page.waitForURL((url) => !url.pathname.startsWith("/login"), {
        timeout: 15_000,
      });
      return `signed in "${sessionName}" as ${email}\n` + (await ctx.core.look(sessionName, String(flags.as ?? "sign-in")));
    }

    case "login-code": {
      const [who] = rest;
      if (!who) throw new Error("seam login-code <email|member|admin>");
      const email = resolveEmailAlias(who);
      const code = await waitForLoginCode(db, email, Number(flags.timeout ?? 8000));
      return code;
    }

    case "tap": {
      const [sessionName, badgeUid, counterStr = "0"] = rest;
      if (!sessionName || !badgeUid) {
        throw new Error("seam tap <session> <badgeUid> <counter> [--own-device]");
      }
      const s = ctx.core.session(sessionName);
      if (!s.kiosk && !flags["own-device"]) {
        throw new Error(
          `seam tap requires a --kiosk session ("${sessionName}" was opened without --kiosk); pass --own-device to simulate scanning the tag URL on a personal phone`,
        );
      }
      const { picc, cmac } = generateValidPICCAndCMAC(badgeUid, Number(counterStr));
      const tagUrl = `${ctx.appUrls.checkout}/?picc=${picc}&cmac=${cmac}`;
      let heard = 0;
      const runTransition = async () => {
        heard =
          s.kiosk && s.page.url().startsWith(ctx.appUrls.checkout)
            ? ((await s.page.evaluate(
                `window.__smokeNfcTap ? window.__smokeNfcTap(${JSON.stringify({ physicalUid: badgeUid, url: tagUrl })}) : 0`,
              )) as number)
            : 0;
        if (!heard) {
          const fallbackPath = s.kiosk
            ? `/checkin?kiosk&picc=${picc}&cmac=${cmac}`
            : `/?picc=${picc}&cmac=${cmac}`;
          await s.page.goto(fallbackPath);
        }
        await s.page.waitForTimeout(1500);
      };
      if (s.recorder) await s.recorder.withAction(runTransition);
      else await runTransition();
      return (
        `${heard ? "tap delivered as an NFC event" : `nobody listening — loaded ${s.kiosk ? "/checkin?kiosk" : "/"} with the tap`}\n` +
        (await ctx.core.look(sessionName, String(flags.as ?? "tap")))
      );
    }

    case "terminal": {
      const [sessionName, action] = rest;
      if (!sessionName || !["approve", "decline"].includes(action)) {
        throw new Error("seam terminal <session> approve|decline");
      }
      const s = ctx.core.session(sessionName);
      const fnName = action === "approve" ? "__approveTerminalTap" : "__declineTerminalTap";
      const runTransition = async () => {
        const ok = await s.page.evaluate(
          `typeof window.${fnName} === "function" ? (window.${fnName}(), true) : false`,
        );
        if (!ok) {
          throw new Error(
            `window.${fnName} is not installed on session "${sessionName}" — open session with --kiosk`,
          );
        }
        await s.page.waitForTimeout(600);
      };
      if (s.recorder) await s.recorder.withAction(runTransition);
      else await runTransition();
      return (
        `terminal tap ${action}d\n` +
        (await ctx.core.look(sessionName, String(flags.as ?? `terminal-${action}`)))
      );
    }

    case "wallee-settle-terminal": {
      const [visitId] = rest;
      if (!visitId) throw new Error("seam wallee-settle-terminal <visitId>");

      let parked: FirebaseFirestore.DocumentData | undefined;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const snap = await db.collection("checkouts").doc(visitId).get();
        parked = snap.data();
        if (parked?.terminalAttempts && Object.keys(parked.terminalAttempts).length > 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!parked?.terminalAttempts) {
        throw new Error(`Checkout ${visitId} has no terminalAttempts to settle`);
      }
      const attemptKeys = Object.keys(parked.terminalAttempts).sort(
        (a, b) => Number(b) - Number(a),
      );
      const attempt = parked.terminalAttempts[attemptKeys[0]];

      const walleeUrl = pathToFileURL(
        join(ctx.worktreeRoot, "functions/lib/src/payments/wallee.js"),
      ).href;
      const termUrl = pathToFileURL(
        join(ctx.worktreeRoot, "functions/lib/src/invoice/terminal_payment.js"),
      ).href;
      const { setWalleeApiForTest } = (await import(walleeUrl)) as {
        setWalleeApiForTest: (api: unknown) => void;
      };
      const { settleTransaction } = (await import(termUrl)) as {
        settleTransaction: (
          tx: unknown,
          source: string,
          cfg: { spaceId: number; userId: number; terminalId: number; referenceEnv: "S" | "P" },
        ) => Promise<string>;
      };

      const walleeTx = {
        id: 88001,
        state: "AUTHORIZED",
        authorizationAmount: attempt.amount,
        currency: "CHF",
        authorizedOn: new Date(),
        merchantReference: attempt.reference,
        userInterfaceType: "TERMINAL",
        terminalId: 300,
        authorizationEnvironment: "PRODUCTION",
        paymentBrand: "TWINT",
      };
      setWalleeApiForTest({
        getTransaction: async () => walleeTx,
        searchPaidTerminalTransactions: async () => [walleeTx],
        searchPaidWebTransactions: async () => [],
        createWebTransaction: async () => {
          throw new Error("unused");
        },
        getPaymentPageUrl: async () => "",
        getCustomerReceiptText: async () =>
          `*** Kundenbeleg ***\nTerminal: OWW-Kiosk A35\nTWINT Acquirer\nBetrag CHF: ${Number(attempt.amount).toFixed(2)}\nAutorisierung: 88001`,
        isSignatureValid: async () => true,
        listWebhookListeners: async () => [],
      });

      let outcome = "";
      try {
        const referenceEnv = String(attempt.reference).startsWith("S-") ? "S" : "P";
        outcome = await settleTransaction(walleeTx, "webhook", {
          spaceId: 100,
          userId: 200,
          terminalId: 300,
          referenceEnv,
        });
      } finally {
        setWalleeApiForTest(null);
      }

      const settledSnap = await db.collection("checkouts").doc(visitId).get();
      const billId = settledSnap.data()?.billRef?.id ?? null;
      return JSON.stringify({ outcome, visitId, billId }, null, 2);
    }

    case "wallee-online": {
      const [sessionName, action, explicitState] = rest;
      if (!sessionName || !action) {
        throw new Error(
          "seam wallee-online <session> enable|arrive|return [FULFILL|AUTHORIZED|FAILED] (or fulfill|authorize|fail)",
        );
      }
      const s = ctx.core.session(sessionName);
      await ensureWalleeRouteStub(s.context);

      if (action === "enable") {
        await db.doc("config/flags").set({ values: { walleeWeb: true } }, { merge: true });
        return "Wallee route stub + walleeWeb feature flag enabled on https://wallee.invalid/**";
      }

      if (action === "arrive") {
        await s.page.waitForURL(`${WALLEE_PAGE}/payment/*`, {
          timeout: Number(flags.timeout ?? 20_000),
        });
        const txId = new URL(s.page.url()).pathname.split("/").pop()!;
        lastWalleeTxBySession.set(sessionName, txId);
        return JSON.stringify({ txId, url: s.page.url() }, null, 2);
      }

      const shorthandStates: Record<string, string> = {
        fulfill: "FULFILL",
        authorize: "AUTHORIZED",
        fail: "FAILED",
      };
      const targetState =
        action === "return"
          ? (explicitState ?? "FULFILL").toUpperCase()
          : shorthandStates[action.toLowerCase()];
      if (!targetState) {
        throw new Error(
          `Unknown wallee-online action "${action}" (expected enable, arrive, return, fulfill, authorize, or fail)`,
        );
      }

      if (action !== "return" && !s.page.url().startsWith(`${WALLEE_PAGE}/payment/`)) {
        await s.page.waitForURL(`${WALLEE_PAGE}/payment/*`, {
          timeout: Number(flags.timeout ?? 20_000),
        });
      }

      const txId =
        typeof flags.tx === "string"
          ? flags.tx
          : s.page.url().startsWith(`${WALLEE_PAGE}/payment/`)
            ? new URL(s.page.url()).pathname.split("/").pop()!
            : lastWalleeTxBySession.get(sessionName);
      if (!txId) {
        throw new Error(
          `No Wallee transaction ID found on session "${sessionName}" (not at ${WALLEE_PAGE}/payment/<txId> and no --tx passed)`,
        );
      }
      lastWalleeTxBySession.set(sessionName, txId);

      const txRef = db.collection("testing_wallee").doc(txId);
      await txRef.update({ state: targetState });
      const returnUrl = (await txRef.get()).get("returnUrl") as string | undefined;
      if (!returnUrl) {
        throw new Error(`testing_wallee/${txId} has no returnUrl`);
      }
      const runTransition = async () => {
        await s.page.goto(returnUrl);
      };
      if (s.recorder) await s.recorder.withAction(runTransition);
      else await runTransition();
      return (
        `Wallee online tx=${txId} -> ${targetState}\n` +
        (await ctx.core.look(sessionName, String(flags.as ?? "wallee-return")))
      );
    }

    case "flags": {
      const values: Record<string, boolean> = {};
      for (const pair of rest) {
        const eq = pair.indexOf("=");
        if (eq <= 0) {
          throw new Error('seam flags [flag=true|false ...] [--user <uid|member|admin>]');
        }
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim().toLowerCase();
        if (v !== "true" && v !== "false") {
          throw new Error(`Invalid boolean "${v}" for flag "${k}" (expected true or false)`);
        }
        values[k] = v === "true";
      }
      const userFlag = typeof flags.user === "string" ? flags.user.trim() : undefined;
      if (userFlag) {
        const uid =
          userFlag === "member"
            ? MEMBER_UID
            : userFlag === "admin"
              ? ADMIN_UID
              : userFlag === "anna"
                ? ANNA_UID
                : userFlag === "bruno"
                  ? BRUNO_UID
                  : userFlag;
        await db.collection("users").doc(uid).update({
          featureFlags: Object.keys(values).length > 0 ? values : FieldValue.delete(),
        });
        return JSON.stringify({ scope: `users/${uid}`, featureFlags: values }, null, 2);
      }
      await db.doc("config/flags").set({ values });
      return JSON.stringify({ scope: "config/flags", values }, null, 2);
    }

    case "wallee-state":
    case "wallee-capture": {
      const [txId, rawState] = rest;
      const state = subcmd === "wallee-capture" ? "FULFILL" : (rawState ?? "").toUpperCase();
      if (!txId || !state) {
        throw new Error("seam wallee-state <txId> <FULFILL|AUTHORIZED|FAILED>");
      }
      await db.collection("testing_wallee").doc(txId).update({ state });
      return JSON.stringify({ txId, state }, null, 2);
    }

    case "monthly-run": {
      const backdateVisitId =
        typeof flags["backdate-visit"] === "string" ? flags["backdate-visit"] : undefined;
      if (backdateVisitId) {
        const lastMonth = Timestamp.fromMillis(Date.now() - 36 * 86400_000);
        const visitRef = db.collection("checkouts").doc(backdateVisitId);
        const visitSnap = await visitRef.get();
        if (!visitSnap.exists) {
          throw new Error(`Checkout ${backdateVisitId} does not exist`);
        }
        await visitRef.update({ created: lastMonth });
        const billRef = visitSnap.data()?.billRef;
        if (billRef?.id) {
          await db.collection("bills").doc(billRef.id).update({ created: lastMonth });
        }
      }

      const monthlyUrl = pathToFileURL(
        join(ctx.worktreeRoot, "functions/lib/src/invoice/monthly_bill_run.js"),
      ).href;
      const { runMonthlyBillRun } = (await import(monthlyUrl)) as {
        runMonthlyBillRun: (now: Date) => Promise<{ invoiceIds: string[] }>;
      };
      const summary = await runMonthlyBillRun(new Date());
      return JSON.stringify({ invoiceIds: summary.invoiceIds }, null, 2);
    }

    case "seed": {
      const [kind] = rest;
      if (!kind) {
        throw new Error(
          "seam seed <visit|active-membership|open-bills|admin-correction-bills|camt053>",
        );
      }
      return handleSeedSubcommand(kind, flags, ctx);
    }

    case "inspect": {
      const [what, arg] = rest;
      if (!what) {
        throw new Error(
          "seam inspect <user|bills|checkout|membership|token|catalog|pricelists|machines> [arg]",
        );
      }
      return handleInspectSubcommand(what, arg);
    }

    case "bill": {
      const [billId] = rest;
      if (!billId) {
        throw new Error('seam bill <billId> [--label "…"] [--session <session>] [--no-mail]');
      }
      const label = typeof flags.label === "string" ? flags.label : `Bill ${billId}`;
      const expectMail = !flags["no-mail"];

      let browser = await Promise.resolve(ctx.core.getBrowser());
      let tempBrowser: Browser | null = null;
      if (!browser && expectMail) {
        const { chromium } = await import("@playwright/test");
        tempBrowser = await chromium.launch();
        browser = tempBrowser;
      }

      let deliverable: DossierBillArtifact;
      try {
        deliverable = await collectBillDeliverable(billId, label, {
          outDir: ctx.outDir,
          expectMail,
          browser,
        });
      } finally {
        if (tempBrowser) {
          await tempBrowser.close().catch(() => undefined);
        }
      }

      ctx.onDeliverableCollected?.(deliverable);

      const absPdfPages = deliverable.pdfPageFiles.map((rel) => join(ctx.outDir, rel));
      const absMailCard = deliverable.mail?.imageFile
        ? join(ctx.outDir, deliverable.mail.imageFile)
        : null;

      if (typeof flags.session === "string") {
        const s = ctx.core.session(flags.session);
        const rec = s.recorder ?? (await ctx.core.ensureRecorder(s));
        rec.attachDeliverable(deliverable);
        const allVisualPages = [
          ...absPdfPages,
          ...(absMailCard ? [absMailCard] : []),
        ];
        if (allVisualPages.length > 0) {
          await rec.showImagePages(allVisualPages, deliverable.reference);
        }
      }

      const lines = [
        `billId: ${deliverable.billId}`,
        `reference: ${deliverable.reference} (${deliverable.documentLabel})`,
        `amount: ${deliverable.amountChf} (${deliverable.paid ? `paid via ${deliverable.paidVia}` : "open"})`,
        ...absPdfPages.map((p, idx) => `pdf page ${idx + 1}: ${p}`),
      ];
      if (deliverable.mail) {
        lines.push(
          `mail to: ${deliverable.mail.to}`,
          `mail template: ${deliverable.mail.templateAlias}`,
          `mail subject: ${deliverable.mail.subjectSummary}`,
        );
        if (absMailCard) lines.push(`mail card png: ${absMailCard}`);
      } else {
        lines.push("mail: none");
      }
      return lines.join("\n");
    }

    default:
      throw new Error(
        `Unknown seam command "${subcmd}" (expected reset, sign-in, login-code, tap, terminal, wallee-settle-terminal, wallee-online, wallee-state, monthly-run, seed, inspect, or bill)`,
      );
  }
}
