import {
  UploadUsageRequest,
  UploadUsageResponse,
  MachineUsage,
} from "../proto/firebase_rpc/usage.js";
import * as logger from "firebase-functions/logger";
import * as crypto from "crypto";
import {
  getFirestore,
  Timestamp,
  FieldValue,
  type DocumentReference,
  type Firestore,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import {
  defaultOwnerUsageType,
  deriveVisitUsageType,
  machineUsageBlocked,
  personUsageType,
  usageGroupsOf,
  type UsageType,
} from "@oww/shared";
import type {
  MachineEntity,
  CatalogEntity,
  CheckoutEntity,
  CheckoutPersonEntity,
  UserEntity,
  DiscountLevel,
} from "../types/firestore_entities.js";
import { resolveVerifiedMembership } from "../membership/verified_membership.js";

/**
 * Handle a `UploadUsageRequest` from a terminal/gateway.
 *
 * Idempotency contract: each `usage_machine` doc ID is derived deterministically
 * as `sha256(authId|machineId|checkIn)` (truncated to 80 bits). We use
 * `.create()` so concurrent retries are atomic — the second writer gets
 * `ALREADY_EXISTS` and is skipped. Only newly-inserted records flow into
 * `accumulateUsageIntoCheckout`, which prevents double-billing on retry.
 *
 * `machineId` is part of the hash because authIds can recur across machines
 * (a tag re-authed elsewhere reuses the auth doc), so `(authId, checkIn)`
 * alone is not unique system-wide.
 */
export async function handleUploadUsage(
  request: UploadUsageRequest,
  _options: {
    masterKey: string;
    systemName: string;
  }
): Promise<UploadUsageResponse> {
  logger.info("Processing upload usage request");

  if (!request.history) {
    throw new Error("Missing usage history");
  }

  logger.info("Processing usage history with", {
    recordCount: request.history.records?.length || 0,
    machineId: request.history.machineId?.value,
  });

  const machineId = request.history.machineId?.value;
  if (!machineId) {
    throw new Error("Missing machine ID in usage history");
  }

  const db = getFirestore();
  const machineRef = db.collection("machine").doc(machineId);

  // Load machine doc to get workshop for denormalization
  const machineDoc = await machineRef.get();
  const machineData = machineDoc.exists ? machineDoc.data() as MachineEntity : null;
  const workshop = machineData?.workshop ?? null;

  // Machines whose control tracks actual activity (via gateway sensing, e.g. the
  // xTool laser) bill only the reported in-use time; everything else bills
  // wall-clock session length.
  const billsOnActiveTime = machineData?.control?.type === "gateway_sensing";

  // Create usage_machine records from device-uploaded history.
  // Use deterministic IDs + .create() so retries are idempotent: a record
  // that already exists is skipped (caught as ALREADY_EXISTS) and does not
  // flow into accumulation.
  const newRecords: MachineUsage[] = [];
  for (const record of request.history.records || []) {
    if (!record.userId?.value || !record.authenticationId?.value) {
      logger.warn("Skipping record with missing user or authentication ID");
      continue;
    }

    if (!record.checkOut) {
      logger.warn("Skipping record with no end time (open session)", {
        userId: record.userId.value,
      });
      continue;
    }

    const checkInUnix = Number(record.checkIn);
    const checkOutUnix = Number(record.checkOut);
    const usageId = deriveUsageId(
      record.authenticationId.value,
      machineId,
      checkInUnix,
    );
    const usageRef = db.collection("usage_machine").doc(usageId);

    // Freeze the billable duration at record-creation time so the machine's
    // control type (which decides the billing basis) can't retroactively
    // change an already-billed record. Accumulation sums this field.
    const activeSeconds = record.activeSeconds ?? 0;
    const wallClockSeconds = Math.max(0, checkOutUnix - checkInUnix);
    const billableSeconds = billsOnActiveTime ? activeSeconds : wallClockSeconds;

    // Info, not a warning: someone badging in and then not cutting is
    // ordinary use. The line stays so a firmware/config mismatch (old
    // firmware without activeSeconds on a gateway_sensing machine) can
    // still be traced — it would show as every session on that machine.
    if (billsOnActiveTime && activeSeconds === 0 && wallClockSeconds > 60) {
      logger.info("sensed machine billed 0 active seconds over a >60s session", {
        machineId,
        userId: record.userId.value,
        wallClockSeconds,
      });
    }

    try {
      await usageRef.create({
        userId: db.doc(`users/${record.userId.value}`),
        authenticationId: db.doc(`authentications/${record.authenticationId.value}`),
        machine: machineRef,
        startTime: Timestamp.fromMillis(checkInUnix * 1000),
        endTime: Timestamp.fromMillis(checkOutUnix * 1000),
        activeSeconds,
        billableSeconds,
        endReason: record.reason?.reason
          ? JSON.stringify({ reason: record.reason.reason.$case })
          : null,
        checkoutItemRef: null, // Will be set by accumulation logic
        workshop,
      });
      newRecords.push(record);
    } catch (err: unknown) {
      const code = (err as { code?: number | string } | null)?.code;
      // Firestore uses 6 = ALREADY_EXISTS (gRPC status code).
      if (code === 6 || code === "already-exists") {
        logger.info("Usage record already exists, skipping (idempotent retry)", {
          usageId,
          authId: record.authenticationId.value,
          machineId,
        });
        continue;
      }
      throw err;
    }
  }

  // Accumulate usage into checkout items — only run for records we just
  // inserted, so a pure-retry batch does no work and never re-adds to the
  // open checkout item.
  if (newRecords.length > 0) {
    await accumulateUsageIntoCheckout(db, machineRef, machineData, newRecords);
  } else {
    logger.info("No new usage records inserted, skipping accumulation");
  }

  logger.info("Successfully processed usage history", {
    totalRecords: request.history.records?.length || 0,
    newRecords: newRecords.length,
  });

  return { success: true };
}

/**
 * Derive the deterministic `usage_machine` doc ID for a given record.
 *
 * Hashed because authIds can recur across machines, and the hash gives a
 * uniform-length doc ID that can't accidentally collide with existing
 * auto-IDs. 80 bits is overkill given the small (machineId, authId) tuple
 * space — collision risk is effectively zero. The "|" separator avoids any
 * ambiguity if a field ever contained underscores.
 */
function deriveUsageId(authId: string, machineId: string, checkInUnix: number): string {
  return crypto
    .createHash("sha256")
    .update(`${authId}|${machineId}|${checkInUnix}`)
    .digest("hex")
    .slice(0, 20);
}

/**
 * NFC session → checkout item accumulation.
 *
 * For each user in the (filtered, newly-inserted) records:
 * 1. Look up machine → get workshop + checkoutTemplateId (catalog ref)
 * 2. Find user's open checkout (or create one)
 * 3. Query items subcollection where catalogId == checkoutTemplateId
 * 4. Sum all unlinked usage_machine hours for this catalog entry
 * 5. Update/create checkout item with new totals
 * 6. Set usage_machine.checkoutItemRef to the checkout item
 */
async function accumulateUsageIntoCheckout(
  db: Firestore,
  machineRef: DocumentReference,
  machineData: MachineEntity | null,
  newRecords: MachineUsage[],
): Promise<void> {
  if (!machineData) {
    logger.warn("Machine not found for accumulation", { machineId: machineRef.id });
    return;
  }
  if (!machineData.checkoutTemplateId) {
    logger.info("Machine has no checkoutTemplateId, skipping accumulation", {
      machineId: machineRef.id,
    });
    return;
  }

  const catalogRef = machineData.checkoutTemplateId;
  const workshop = machineData.workshop;

  // Guard: checkoutTemplateId must be a DocumentReference
  if (typeof catalogRef?.get !== "function") {
    logger.warn("checkoutTemplateId is not a DocumentReference", {
      machineId: machineRef.id,
      checkoutTemplateId: String(catalogRef),
    });
    return;
  }

  // Load catalog entry for pricing
  const catalogDoc = await catalogRef.get();
  if (!catalogDoc.exists) {
    logger.warn("Catalog entry not found", { catalogId: catalogRef.id });
    return;
  }
  const catalogData = catalogDoc.data() as CatalogEntity;

  // Group records by userId
  const userRecords = new Map<string, MachineUsage[]>();
  for (const record of newRecords) {
    if (!record.userId?.value) continue;
    const uid = record.userId.value;
    if (!userRecords.has(uid)) userRecords.set(uid, []);
    userRecords.get(uid)!.push(record);
  }

  for (const [userId] of userRecords) {
    try {
      await accumulateForUser(db, userId, catalogRef, catalogData, workshop);
    } catch (error) {
      logger.error("Failed to accumulate usage for user", {
        userId,
        errorMessage: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : undefined,
      });
    }
  }
}

async function accumulateForUser(
  db: Firestore,
  userId: string,
  catalogRef: DocumentReference,
  catalogData: CatalogEntity,
  workshop: string,
): Promise<void> {
  const userRef = db.doc(`users/${userId}`);

  // Determine discount level from the user's active membership. The
  // user-doc `activeMembership` is denormalized by the onMembershipWritten
  // trigger + the daily expiry job. The membership must list the user in
  // `members[]` (a pointer alone proves nothing — issue #745), and we
  // re-validate `validUntil > now` here so a stale denorm — for instance, a
  // membership that lapsed an hour ago and the hourly expiry job hasn't
  // run yet — can't grant a member discount on a usage upload. When the
  // mismatch occurs we log it; persistent lag would warrant a closer look.
  const userDoc = await userRef.get();
  // A volunteer's checkout opens and switches on Freiwilligengruppe
  // (CHK-44, CHK-40, ADR-0053).
  const ownerUsageType = defaultOwnerUsageType(
    usageGroupsOf(userDoc.data()?.usageGroups),
  );
  let discountLevel: DiscountLevel = "none";
  if (userDoc.exists) {
    const membership = await resolveVerifiedMembership(
      userRef,
      userDoc.data() as UserEntity,
    );
    if (membership) {
      if (membership.data.validUntil?.toMillis?.() > Date.now()) {
        discountLevel = "member";
      } else {
        logger.warn(
          "User activeMembership stale; falling back to non-member pricing",
          {
            userId,
            membershipId: membership.ref.id,
            validUntil: membership.data.validUntil?.toDate?.()?.toISOString?.(),
          },
        );
      }
    }
  }

  // Machine auto-bill resolves through the catalog item's canonical
  // variant (`variants[0]`). Machines have a single variant by design.
  const primaryVariant = catalogData.variants?.[0];
  if (!primaryVariant) {
    logger.warn("Catalog template has no variants — billing 0", {
      catalogId: catalogRef.id,
    });
  }
  const variantId = primaryVariant?.id ?? null;
  const pricingModel = primaryVariant?.pricingModel ?? null;
  const variantUnitPrice = primaryVariant?.unitPrice;
  const unitPrice = variantUnitPrice
    ? (discountLevel === "member" && typeof variantUnitPrice.member === "number"
        ? variantUnitPrice.member
        : variantUnitPrice.default)
    : 0;

  // All machines sharing this catalog template: their sessions add up in one
  // row.
  const machinesWithTemplate = await db.collection("machine")
    .where("checkoutTemplateId", "==", catalogRef)
    .get();
  const machineRefs = machinesWithTemplate.docs.map(d => d.ref);

  // One transaction from finding the open checkout to linking the sessions:
  // the person can cancel (or close) the visit meanwhile, and machine time
  // must not land on a checkout that is no longer open — the retry then finds
  // none and opens a new one (CHK-44). It also re-reads `persons`, which the
  // check-in screen writes too.
  const result = await db.runTransaction(async (tx) => {
    // --- reads (all before any write) ---
    const checkoutsQuery = await tx.get(
      db.collection("checkouts")
        .where("userId", "==", userRef)
        .where("status", "==", "open")
        .limit(1),
    );
    const existing = checkoutsQuery.empty ? null : checkoutsQuery.docs[0];
    const checkoutRef = existing?.ref ?? db.collection("checkouts").doc();

    const itemsQuery = existing
      ? await tx.get(
        checkoutRef.collection("items").where("catalogId", "==", catalogRef).limit(1),
      )
      : null;
    const existingItem = itemsQuery?.docs[0] ?? null;

    // Firestore 'in' operator supports max 30 values per query
    const unlinkedDocs: QueryDocumentSnapshot[] = [];
    for (let i = 0; i < machineRefs.length; i += 30) {
      const usageQuery = await tx.get(
        db.collection("usage_machine")
          .where("userId", "==", userRef)
          .where("machine", "in", machineRefs.slice(i, i + 30))
          .where("checkoutItemRef", "==", null),
      );
      unlinkedDocs.push(...usageQuery.docs);
    }
    // A concurrent upload for the same person already took these sessions
    // along; opening a checkout for no time would bill a visit fee.
    if (unlinkedDocs.length === 0) return null;

    let totalHours = 0;
    for (const usageDoc of unlinkedDocs) {
      const data = usageDoc.data();
      // Prefer the frozen billableSeconds (in-use time for activity-tracked
      // machines). Legacy docs predate the field → fall back to wall-clock.
      let billableSeconds: number;
      if (typeof data.billableSeconds === "number") {
        billableSeconds = data.billableSeconds;
      } else {
        const startTime = (data.startTime as Timestamp).toMillis();
        const endTime = (data.endTime as Timestamp).toMillis();
        billableSeconds = (endTime - startTime) / 1000;
      }
      totalHours += billableSeconds / (60 * 60);
    }
    // Round to 2 decimal places
    totalHours = Math.round(totalHours * 100) / 100;
    const totalPrice = Math.round(totalHours * unitPrice * 100) / 100;

    // --- writes ---
    const now = Timestamp.now();
    let ownerSwitch: ReturnType<typeof ownerSwitchForMachineTime> = null;
    if (!existing) {
      tx.set(checkoutRef, {
        userId: userRef,
        status: "open",
        usageType: ownerUsageType,
        created: now,
        workshopsVisited: [workshop],
        persons: [],
        modifiedBy: null,
        modifiedAt: now,
      });
    } else {
      ownerSwitch = ownerSwitchForMachineTime(
        existing.data() as CheckoutEntity,
        ownerUsageType,
      );
      // Written even when neither field changes: it makes the new time a
      // change of the checkout itself, so a concurrent cancellation or close
      // conflicts on the document and not only on its items.
      tx.update(checkoutRef, {
        workshopsVisited: FieldValue.arrayUnion(workshop),
        ...(ownerSwitch ?? {}),
        modifiedAt: now,
      });
    }

    const itemRef = existingItem?.ref ?? checkoutRef.collection("items").doc();
    if (existingItem) {
      // Add previously linked hours to the new unlinked hours
      const existingHours = existingItem.data().quantity ?? 0;
      const combinedHours = Math.round((existingHours + totalHours) * 100) / 100;
      tx.update(itemRef, {
        quantity: combinedHours,
        totalPrice: Math.round(combinedHours * unitPrice * 100) / 100,
      });
    } else {
      tx.set(itemRef, {
        workshop,
        description: catalogData.name,
        origin: "nfc",
        // NFC usage is always machine usage (issue #105).
        type: "machine",
        catalogId: catalogRef,
        variantId,
        pricingModel,
        created: now,
        quantity: totalHours,
        unitPrice,
        totalPrice,
      });
    }

    for (const usageDoc of unlinkedDocs) {
      tx.update(usageDoc.ref, { checkoutItemRef: itemRef });
    }
    return {
      checkoutId: checkoutRef.id,
      createdCheckout: !existing,
      switchedTo: ownerSwitch?.usageType ?? null,
      itemId: itemRef.id,
      totalHours,
      totalPrice,
    };
  });

  if (!result) {
    logger.info("Usage already accumulated by a concurrent upload", { userId });
    return;
  }
  if (result.switchedTo) {
    logger.info("Machine time switched the owner off Begleitung", {
      checkoutId: result.checkoutId,
      usageType: result.switchedTo,
    });
  }
  logger.info("Accumulated usage into checkout", { userId, ...result });
}

/**
 * Machine time on a visit where nobody else works in the workshop means the
 * owner did (CHK-40, ADR-0050): when every person is on Begleitung / nur
 * Materialbezug, the owner line moves to `ownerUsageType` — Reguläre
 * Nutzung, for a volunteer Freiwilligengruppe (ADR-0053) — and the stored
 * visit type follows (which also ends a purchase-only checkout, CHK-9). With
 * anyone on another type the owner keeps Begleitung — a parent whose badge
 * runs the machines for their kid (#799); machine time is billed in full
 * either way, since that person makes the visit regular. Owner-only types
 * (volunteering/intern) and other persons stay as they are. Returns the
 * update, or null when nothing changes. Persons without their own type
 * (pre-#605) get the one they read as today, so moving the checkout's type
 * doesn't silently move theirs. Pure.
 */
export function ownerSwitchForMachineTime(
  checkout: Pick<CheckoutEntity, "userId" | "persons" | "usageType">,
  ownerUsageType: UsageType = "regular",
): { persons: CheckoutPersonEntity[]; usageType: UsageType } | null {
  const ownerId = checkout.userId?.id ?? null;
  if (!ownerId) return null;
  const fallback = (checkout.usageType ?? "regular") as UsageType;
  const persons = checkout.persons ?? [];
  const isOwner = (p: CheckoutPersonEntity) => p.userRef?.id === ownerId;
  const owner = persons.find(isOwner);
  if (!owner || !machineUsageBlocked(persons, true, fallback)) return null;

  const next = persons.map((p) => ({
    ...p,
    usageType: isOwner(p) ? ownerUsageType : personUsageType(p, fallback),
  }));
  const usageType = deriveVisitUsageType(
    next.map((p) => ({ usageType: p.usageType, isOwner: isOwner(p) })),
  );
  return { persons: next, usageType };
}
