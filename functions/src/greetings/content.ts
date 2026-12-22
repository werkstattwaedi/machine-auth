// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The curated greetings, cached per instance (#872). Rules and pictures are
 * ~100 docs with up to 100 KB each, far too much for every badge tap. A tap
 * reads one small doc, `config/greetingsVersion`, and reloads the rest only
 * when an admin has changed something.
 */

import { getFirestore, type Transaction } from "firebase-admin/firestore";
import {
  DEFAULT_GREETING_SETTINGS,
  greetingSettingsOrDefault,
  isKnownGreetingRule,
  type GreetingIllustration,
  type GreetingRuleWithId,
  type GreetingSettings,
} from "@oww/shared";

export const GREETING_RULES = "greeting_rules";
export const GREETING_ILLUSTRATIONS = "greeting_illustrations";

export interface GreetingContent {
  /** Only rules this build understands (ADM-24). */
  rules: GreetingRuleWithId[];
  illustrations: ReadonlyMap<string, GreetingIllustration>;
  settings: GreetingSettings;
}

/** Leads to the built-in texts. */
export const NO_GREETING_CONTENT: GreetingContent = {
  rules: [],
  illustrations: new Map(),
  settings: DEFAULT_GREETING_SETTINGS,
};

export const greetingSettingsDoc = () => getFirestore().doc("config/greetings");
export const greetingsVersionDoc = () => getFirestore().doc("config/greetingsVersion");

function versionOf(snap: FirebaseFirestore.DocumentSnapshot): number | null {
  const version = snap.get("version");
  return typeof version === "number" ? version : null;
}

/**
 * Call FIRST in every transaction that writes a rule, a picture or the
 * settings (it reads), and run the returned function with the writes.
 * Reading the counter also serialises these transactions against each other:
 * a rule can't start using a picture while that picture is being deleted.
 */
export async function prepareGreetingsVersionBump(tx: Transaction): Promise<() => void> {
  const ref = greetingsVersionDoc();
  const next = (versionOf(await tx.get(ref)) ?? 0) + 1;
  return () => {
    tx.set(ref, { version: next });
  };
}

interface Loaded {
  version: number | null;
  content: GreetingContent;
}

let cached: Loaded | null = null;
let loading: Promise<Loaded> | null = null;

/** All of it from one snapshot, so the version always fits the content. */
async function loadFromFirestore(): Promise<Loaded> {
  const db = getFirestore();
  return db.runTransaction(
    async (tx) => {
      const [version, settings, rules, illustrations] = await Promise.all([
        tx.get(greetingsVersionDoc()),
        tx.get(greetingSettingsDoc()),
        tx.get(db.collection(GREETING_RULES)),
        tx.get(db.collection(GREETING_ILLUSTRATIONS)),
      ]);
      return {
        version: versionOf(version),
        content: {
          rules: rules.docs
            .map((doc) => ({ ...doc.data(), id: doc.id }) as GreetingRuleWithId)
            .filter(isKnownGreetingRule),
          // One written by hand and incomplete must not break a tap.
          illustrations: new Map(
            illustrations.docs
              .map((doc) => [doc.id, doc.data() as GreetingIllustration] as const)
              .filter(([, { svg, tint }]) => typeof svg === "string" && typeof tint === "string")
          ),
          settings: greetingSettingsOrDefault(settings.data()),
        },
      };
    },
    { readOnly: true }
  );
}

function load(): Promise<Loaded> {
  // Taps arriving together share one load.
  loading ??= loadFromFirestore()
    .then((loaded) => (cached = loaded))
    .finally(() => {
      loading = null;
    });
  return loading;
}

export async function loadGreetingContent(): Promise<GreetingContent> {
  const version = versionOf(await greetingsVersionDoc().get());
  // Without a version doc there is nothing to notice a change by.
  const isCurrent = (loaded: Loaded | null): loaded is Loaded =>
    loaded !== null && version !== null && loaded.version === version;

  if (isCurrent(cached)) return cached.content;
  const joined = loading !== null;
  let loaded = await load();
  // A load that was already running may have started before the change this
  // tap has seen; one started now can't have.
  if (joined && !isCurrent(loaded)) loaded = await load();
  return loaded.content;
}

/** Tests: forget what this instance has loaded. */
export function resetGreetingContentCache(): void {
  cached = null;
  loading = null;
}
