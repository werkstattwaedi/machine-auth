// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Feature flags on the server (ADR-0058): the check the callables make, and
 * the two callables by which an admin switches a flag for everyone or for one
 * account. The rules let no client write either value, admins included, so
 * every switch is validated against the registry and audited.
 */

import * as logger from "firebase-functions/logger";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import {
  FieldValue,
  Timestamp,
  getFirestore,
  type DocumentReference,
} from "firebase-admin/firestore";
import {
  featureFlagValuesOf,
  isFeatureEnabled,
  isFeatureFlag,
  type FeatureFlag,
} from "@oww/shared";

const flagsDoc = () => getFirestore().doc("config/flags");

/** Whether `flag` is on for the account; a guest (null) gets everyone's value. */
export async function hasFeature(
  flag: FeatureFlag,
  account: DocumentReference | null
): Promise<boolean> {
  const [everyone, person] = await Promise.all([flagsDoc().get(), account?.get()]);
  return isFeatureEnabled(flag, everyone.get("values"), person?.get("featureFlags"));
}

function requireAdmin(request: CallableRequest<unknown>): string {
  if (!request.auth?.token?.admin) {
    throw new HttpsError("permission-denied", "Admin access required");
  }
  return request.auth.uid;
}

function requireFlag(flag: unknown): FeatureFlag {
  if (!isFeatureFlag(flag)) {
    throw new HttpsError("invalid-argument", "Unknown feature flag");
  }
  return flag;
}

/** Callable (`authCall`): switch a flag for everyone. */
export const setFeatureFlagHandler = async (
  request: CallableRequest<unknown>
): Promise<{ changed: boolean }> => {
  const actorUid = requireAdmin(request);
  const data = (request.data ?? {}) as { flag?: unknown; enabled?: unknown };
  const flag = requireFlag(data.flag);
  const { enabled } = data;
  if (typeof enabled !== "boolean") {
    throw new HttpsError("invalid-argument", "enabled must be a boolean");
  }
  const db = getFirestore();
  const changed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(flagsDoc());
    const before = featureFlagValuesOf(snap.get("values"));
    if ((before[flag] ?? false) === enabled) return false;
    const after = { ...before, [flag]: enabled };
    tx.set(flagsDoc(), { values: after, modifiedAt: FieldValue.serverTimestamp() });
    // `config` has no audit trigger, and the doc can't carry a modifiedBy:
    // it is publicly readable.
    tx.create(db.collection("audit_log").doc(), {
      collection: "config",
      docId: "flags",
      operation: snap.exists ? "update" : "create",
      actorUid,
      before: snap.exists ? { values: before } : null,
      after: { values: after },
      timestamp: Timestamp.now(),
    });
    return true;
  });
  logger.info("Admin switched a feature flag", { flag, enabled, by: actorUid, changed });
  return { changed };
};

/**
 * Callable (`authCall`): switch a flag for one account, or give it back
 * everyone's value (`enabled: null`). The users audit trigger records it.
 */
export const setUserFeatureFlagHandler = async (
  request: CallableRequest<unknown>
): Promise<{ changed: boolean }> => {
  const actorUid = requireAdmin(request);
  const data = (request.data ?? {}) as {
    userId?: unknown;
    flag?: unknown;
    enabled?: unknown;
  };
  const flag = requireFlag(data.flag);
  const { userId, enabled } = data;
  if (typeof userId !== "string" || !userId || userId.includes("/")) {
    throw new HttpsError("invalid-argument", "userId is required");
  }
  if (typeof enabled !== "boolean" && enabled !== null) {
    throw new HttpsError("invalid-argument", "enabled must be a boolean or null");
  }
  const db = getFirestore();
  const userRef = db.collection("users").doc(userId);
  const changed = await db.runTransaction(async (tx) => {
    const user = await tx.get(userRef);
    if (!user.exists) throw new HttpsError("not-found", "Person nicht gefunden.");
    const values = featureFlagValuesOf(user.get("featureFlags"));
    if ((values[flag] ?? null) === enabled) return false;
    if (enabled === null) delete values[flag];
    else values[flag] = enabled;
    tx.update(userRef, {
      featureFlags: Object.keys(values).length > 0 ? values : FieldValue.delete(),
      modifiedBy: actorUid,
      modifiedAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
  logger.info("Admin switched a feature flag for an account", {
    flag,
    enabled,
    userId,
    by: actorUid,
    changed,
  });
  return { changed };
};
