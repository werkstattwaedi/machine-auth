#!/usr/bin/env npx tsx
// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Compares the feature flags for everyone on staging with production
 * (ADR-0058). A smoke run on staging only says something about production
 * when both are the same: try an unfinished feature with a flag on the test
 * account instead. Prints no people, and changes nothing.
 *
 *   npx tsx scripts/compare-feature-flags.ts
 *
 * Exit code 1 when they differ. Needs ADC (`gcloud auth
 * application-default login`).
 */

import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { FEATURE_FLAG_IDS, differingFlags, isFeatureEnabled } from "@oww/shared";

const PROJECTS = {
  prod: process.env.DEPLOY_PROD_PROJECT || "oww-maco",
  staging: process.env.DEPLOY_STAGING_PROJECT || "oww-maco-staging",
};

async function valuesOf(projectId: string): Promise<unknown> {
  const db = getFirestore(initializeApp({ projectId }, projectId));
  return (await db.doc("config/flags").get()).get("values");
}

async function main(): Promise<number> {
  const [prod, staging] = await Promise.all([valuesOf(PROJECTS.prod), valuesOf(PROJECTS.staging)]);
  const differing = differingFlags(prod, staging);
  const show = (values: unknown, id: (typeof FEATURE_FLAG_IDS)[number]) =>
    (isFeatureEnabled(id, values, null) ? "on" : "off").padEnd(4);
  for (const id of FEATURE_FLAG_IDS) {
    console.log(
      `${differing.includes(id) ? "≠" : "="} ${id.padEnd(24)} prod ${show(prod, id)} staging ${show(staging, id)}`
    );
  }
  if (differing.length === 0) console.log("Staging has production's flags.");
  return differing.length === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(2);
  }
);
