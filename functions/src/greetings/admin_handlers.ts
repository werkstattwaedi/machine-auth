// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * `catalogCall` methods behind the admin app's greeting editor (#872,
 * ADM-22 … ADM-27). They are the only writers of `greeting_rules`,
 * `greeting_illustrations` and `config/greetings`: what they check is more
 * than Firestore rules can.
 *
 * Every write bumps `config/greetingsVersion` in its transaction, which is
 * what makes the kiosk pick it up (content.ts).
 */

import {
  getFirestore,
  Timestamp,
  type Query,
  type Transaction,
} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import {
  DEFAULT_GREETING_TINT,
  isGreetingDocId,
  validateGreetingIllustrationMeta,
  validateGreetingRule,
  validateGreetingSettings,
  type GreetingValidation,
} from "@oww/shared";
import {
  GREETING_ILLUSTRATIONS,
  GREETING_RULES,
  greetingSettingsDoc,
  prepareGreetingsVersionBump,
} from "./content";
import { cleanGreetingSvg } from "./svg_clean";

function requireAdmin(request: CallableRequest<unknown>): string {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Authentication required");
  }
  if (request.auth.token.admin !== true) {
    throw new HttpsError("permission-denied", "Admin role required");
  }
  return request.auth.uid;
}

function requireObject(data: unknown): Record<string, unknown> {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new HttpsError("invalid-argument", "Ungültige Daten");
  }
  return data as Record<string, unknown>;
}

function requireId(id: unknown): string {
  if (!isGreetingDocId(id)) throw new HttpsError("invalid-argument", "Ungültige ID");
  return id;
}

/** `undefined` and null both mean "create"; anything else must be an id. */
function optionalId(id: unknown): string | null {
  return id === undefined || id === null ? null : requireId(id);
}

function requireValid<T>(validation: GreetingValidation<T>): T {
  if (validation.ok) return validation.value;
  const messages = validation.problems.map((problem) => problem.message);
  throw new HttpsError("invalid-argument", [...new Set(messages)].join(". "), {
    problems: validation.problems,
  });
}

/** Every instance keeps all of them in memory, and loads them during a tap. */
const MAX_RULES = 500;
const MAX_ILLUSTRATIONS = 200;

async function requireRoom(
  tx: Transaction,
  collection: Query,
  max: number,
  message: string
): Promise<void> {
  const { count } = (await tx.get(collection.count())).data();
  if (count >= max) throw new HttpsError("failed-precondition", message);
}

/** The audit entry of a delete has no actor: the doc that names one is gone. */
function logDelete(collection: string, id: string, uid: string): void {
  logger.info("greeting content deleted", { collection, id, uid });
}

function stamp(uid: string) {
  return { modifiedBy: uid, modifiedAt: Timestamp.now() };
}

export const saveGreetingRuleHandler = async (
  request: CallableRequest<unknown>
): Promise<{ id: string }> => {
  const uid = requireAdmin(request);
  const data = requireObject(request.data);
  const id = optionalId(data.id);
  const rule = requireValid(validateGreetingRule(data.rule));

  const db = getFirestore();
  const rules = db.collection(GREETING_RULES);
  const ref = id ? rules.doc(id) : rules.doc();
  await db.runTransaction(async (tx) => {
    const bumpVersion = await prepareGreetingsVersionBump(tx);
    if (!id) {
      await requireRoom(
        tx,
        rules,
        MAX_RULES,
        `Mehr als ${MAX_RULES} Grüsse gehen nicht. Lösche zuerst einen, den es nicht mehr braucht.`
      );
    } else if (!(await tx.get(ref)).exists) {
      throw new HttpsError("not-found", "Diesen Gruss gibt es nicht mehr.");
    }
    if (rule.illustration !== null) {
      const picture = await tx.get(
        db.collection(GREETING_ILLUSTRATIONS).doc(rule.illustration)
      );
      if (!picture.exists) {
        throw new HttpsError("failed-precondition", "Das gewählte Bild gibt es nicht mehr.");
      }
    }
    tx.set(ref, { ...rule, ...stamp(uid) });
    bumpVersion();
  });
  return { id: ref.id };
};

export const deleteGreetingRuleHandler = async (
  request: CallableRequest<unknown>
): Promise<{ id: string }> => {
  const uid = requireAdmin(request);
  const id = requireId(requireObject(request.data).id);
  const db = getFirestore();
  const ref = db.collection(GREETING_RULES).doc(id);
  await db.runTransaction(async (tx) => {
    const bumpVersion = await prepareGreetingsVersionBump(tx);
    if (!(await tx.get(ref)).exists) {
      throw new HttpsError("not-found", "Diesen Gruss gibt es nicht mehr.");
    }
    tx.delete(ref);
    bumpVersion();
  });
  logDelete(GREETING_RULES, id, uid);
  return { id };
};

export const saveGreetingIllustrationHandler = async (
  request: CallableRequest<unknown>
): Promise<{ id: string }> => {
  const uid = requireAdmin(request);
  const data = requireObject(request.data);
  const id = optionalId(data.id);
  const meta = requireValid(
    validateGreetingIllustrationMeta({ name: data.name, tint: data.tint })
  );
  let svg = data.svg;
  if (svg !== undefined) {
    if (typeof svg !== "string") {
      throw new HttpsError("invalid-argument", "Das Bild ist keine SVG-Datei.");
    }
    const cleaned = cleanGreetingSvg(svg);
    if (!cleaned.ok) throw new HttpsError("invalid-argument", cleaned.message);
    svg = cleaned.svg;
  } else if (!id) {
    throw new HttpsError("invalid-argument", "Ein neues Bild braucht eine SVG-Datei.");
  }

  const db = getFirestore();
  const pictures = db.collection(GREETING_ILLUSTRATIONS);
  const ref = id ? pictures.doc(id) : pictures.doc();
  await db.runTransaction(async (tx) => {
    const bumpVersion = await prepareGreetingsVersionBump(tx);
    if (id) {
      if (!(await tx.get(ref)).exists) {
        throw new HttpsError("not-found", "Dieses Bild gibt es nicht mehr.");
      }
      tx.update(ref, { ...meta, ...(svg === undefined ? {} : { svg }), ...stamp(uid) });
    } else {
      await requireRoom(
        tx,
        pictures,
        MAX_ILLUSTRATIONS,
        `Mehr als ${MAX_ILLUSTRATIONS} Bilder gehen nicht. Lösche zuerst eines, das es nicht mehr braucht.`
      );
      tx.set(ref, { tint: DEFAULT_GREETING_TINT, ...meta, svg, ...stamp(uid) });
    }
    bumpVersion();
  });
  return { id: ref.id };
};

export const deleteGreetingIllustrationHandler = async (
  request: CallableRequest<unknown>
): Promise<{ id: string }> => {
  const uid = requireAdmin(request);
  const id = requireId(requireObject(request.data).id);
  const db = getFirestore();
  const ref = db.collection(GREETING_ILLUSTRATIONS).doc(id);
  await db.runTransaction(async (tx) => {
    const bumpVersion = await prepareGreetingsVersionBump(tx);
    if (!(await tx.get(ref)).exists) {
      throw new HttpsError("not-found", "Dieses Bild gibt es nicht mehr.");
    }
    // Inactive rules count too: switching one on must not lose its picture.
    const users = await tx.get(
      db.collection(GREETING_RULES).where("illustration", "==", id)
    );
    if (!users.empty) {
      const rules = users.docs.map((doc) => String(doc.get("name") ?? doc.id)).sort();
      throw new HttpsError(
        "failed-precondition",
        `Das Bild wird noch verwendet: ${rules.join(", ")}`,
        { rules }
      );
    }
    tx.delete(ref);
    bumpVersion();
  });
  logDelete(GREETING_ILLUSTRATIONS, id, uid);
  return { id };
};

export const saveGreetingSettingsHandler = async (
  request: CallableRequest<unknown>
): Promise<{ ok: true }> => {
  const uid = requireAdmin(request);
  const settings = requireValid(validateGreetingSettings(request.data));
  await getFirestore().runTransaction(async (tx) => {
    const bumpVersion = await prepareGreetingsVersionBump(tx);
    tx.set(greetingSettingsDoc(), { ...settings, ...stamp(uid) });
    bumpVersion();
  });
  return { ok: true };
};
