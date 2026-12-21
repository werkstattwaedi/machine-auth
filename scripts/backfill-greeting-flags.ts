#!/usr/bin/env npx tsx
// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * One-shot backfill (#872): mark every existing badge as greeted
 * (`tokens.firstGreetedAt`) and every current membership as celebrated
 * (`users.celebratedMembershipId`). The kiosk's greeting screen treats a
 * missing flag as "new", so without this every regular would be welcomed
 * with a new badge and every member with a new membership.
 *
 * Runs BEFORE the functions that read the flags are deployed. The functions
 * live until then neither read nor write them, so taps in between change
 * nothing here. A badge or membership added between this run and the deploy
 * stays unmarked and gets its greeting, which is right: it is new.
 *
 * Runs once. A finished run leaves `config/greetingFlagsBackfill`, and later
 * runs stop there: once the new functions are live, a missing flag means a
 * badge nobody has greeted yet, and marking it would give a first-time
 * visitor the self-starting visit the first-badge screen prevents. A run
 * that was interrupted has no marker and can simply be repeated; flags
 * already set are left alone.
 *
 * Writes leave `modifiedAt`/`modifiedBy` alone (not a user edit); each write
 * fires the collection's audit trigger. Prints counts only.
 *
 * Usage:
 *   # Emulator
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 FIREBASE_PROJECT_ID=oww-maco \
 *     npx tsx scripts/backfill-greeting-flags.ts [--dry-run]
 *
 *   # Staging / production (ADC; dry-run first)
 *   FIREBASE_PROJECT_ID=oww-maco-staging npx tsx scripts/backfill-greeting-flags.ts --prod --dry-run
 *   FIREBASE_PROJECT_ID=oww-maco-staging npx tsx scripts/backfill-greeting-flags.ts --prod
 */

const argv = process.argv.slice(2);
const PROD_MODE = argv.includes("--prod");
const DRY_RUN = argv.includes("--dry-run");

const PARALLEL_WRITES = 50;

async function main() {
  const { getApps, initializeApp } = await import("firebase-admin/app");
  const { getFirestore, Timestamp } = await import("firebase-admin/firestore");

  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new Error("FIREBASE_PROJECT_ID not set");
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
  if (!emulatorHost && !PROD_MODE) {
    throw new Error(
      "Refusing to touch a real project without --prod. " +
        "Either set FIRESTORE_EMULATOR_HOST or pass --prod explicitly.",
    );
  }
  console.log(`Project: ${projectId}, Target: ${emulatorHost ?? "REAL PROJECT"}, Dry-run: ${DRY_RUN}`);
  if (!getApps().length) initializeApp({ projectId });
  const db = getFirestore();

  const markerRef = db.doc("config/greetingFlagsBackfill");
  const finishedAt = (await markerRef.get()).get("finishedAt") as
    | FirebaseFirestore.Timestamp
    | undefined;
  if (finishedAt) {
    console.log(`Already done on ${finishedAt.toDate().toISOString()}. Nothing to do.`);
    return;
  }

  // Well in the past: a badge greeted within the last minutes still gets its
  // first greeting (kiosk_greeting.ts, isFirstGreeting).
  const greetedAt = Timestamp.fromMillis(Date.now() - 24 * 60 * 60 * 1000);
  type Update = {
    ref: FirebaseFirestore.DocumentReference;
    data: Record<string, unknown>;
  };

  const tokens = await db.collection("tokens").select("firstGreetedAt").get();
  const tokenUpdates: Update[] = tokens.docs
    .filter((doc) => !doc.get("firstGreetedAt"))
    .map((doc) => ({ ref: doc.ref, data: { firstGreetedAt: greetedAt } }));

  const users = await db
    .collection("users")
    .select("activeMembership", "celebratedMembershipId")
    .get();
  const members = users.docs.filter((doc) => doc.get("activeMembership"));
  const userUpdates: Update[] = members
    .filter((doc) => !doc.get("celebratedMembershipId"))
    .map((doc) => ({
      ref: doc.ref,
      data: {
        celebratedMembershipId: (
          doc.get("activeMembership") as FirebaseFirestore.DocumentReference
        ).id,
      },
    }));

  console.log(
    `Badges: ${tokens.size}, to mark: ${tokenUpdates.length}\n` +
      `Users: ${users.size}, with a membership: ${members.length}, to mark: ${userUpdates.length}`,
  );
  if (DRY_RUN) {
    console.log("Dry-run: no writes performed.");
    return;
  }

  const updates = [...tokenUpdates, ...userUpdates];
  let gone = 0;
  for (let i = 0; i < updates.length; i += PARALLEL_WRITES) {
    await Promise.all(
      updates.slice(i, i + PARALLEL_WRITES).map(async ({ ref, data }) => {
        try {
          await ref.update(data);
        } catch (err) {
          if ((err as { code?: number }).code !== 5) throw err; // 5 = NOT_FOUND
          gone++; // deleted since it was read
        }
      }),
    );
  }
  await markerRef.set({ finishedAt: Timestamp.now() });
  console.log(
    `Done: marked ${updates.length - gone}` + (gone ? `, ${gone} deleted meanwhile` : "") + ".",
  );
}

main().catch((err) => {
  console.error("Failed:", err);
  process.exit(1);
});
