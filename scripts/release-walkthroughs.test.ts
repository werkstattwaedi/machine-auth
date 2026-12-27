// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildReleaseSummary,
  GH_PR_LIST_LIMIT,
  inRange,
  report,
  searchCutoffDay,
  warnIfPrListTruncated,
  type GithubPr,
} from "./release-walkthroughs.ts";

function makePr(overrides: Partial<GithubPr> & { number: number }): GithubPr {
  return {
    number: overrides.number,
    title: overrides.title ?? `PR ${overrides.number}`,
    url: overrides.url ?? `https://github.com/werkstattwaedi/machine-auth/pull/${overrides.number}`,
    body: overrides.body ?? "",
    mergeCommit: overrides.mergeCommit === undefined ? { oid: `sha-${overrides.number}` } : overrides.mergeCommit,
    files: overrides.files ?? [],
  };
}

test("searchCutoffDay subtracts 24h in UTC so CET midnight deploys never miss same-evening UTC merges", () => {
  // Deploy committed at 00:20 CET (UTC+1) on 2026-12-26 is 23:20 UTC on 2026-12-25;
  // subtracting 24h yields 2026-12-24 so any PR merged on 2026-12-25 UTC is fetched.
  assert.equal(searchCutoffDay("2026-12-26T00:20:00+01:00"), "2026-12-24");
  assert.equal(searchCutoffDay("2026-07-01T01:10:00+02:00"), "2026-06-29");
  assert.equal(searchCutoffDay("2026-12-26T15:00:00Z"), "2026-12-25");
  assert.throws(() => searchCutoffDay("not-a-date"), /Invalid ISO commit timestamp/);
});

test("warnIfPrListTruncated warns on stderr only when gh pr list hits --limit 500", () => {
  assert.equal(GH_PR_LIST_LIMIT, 500);
  const warnings: string[] = [];
  assert.equal(
    warnIfPrListTruncated(499, "2026-12-01", (msg) => warnings.push(msg)),
    false,
  );
  assert.equal(warnings.length, 0);

  assert.equal(
    warnIfPrListTruncated(500, "2026-12-01", (msg) => warnings.push(msg)),
    true,
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /--limit 500/);
  assert.match(warnings[0], /truncated/);
});

test("inRange filters strictly by commit membership, orders oldest-first, and handles empty rev-list", () => {
  const prs = [
    makePr({ number: 3, mergeCommit: { oid: "c" } }),
    makePr({ number: 1, mergeCommit: { oid: "a" } }),
    makePr({ number: 9, mergeCommit: { oid: "before-deploy" } }),
    makePr({ number: 8, mergeCommit: null }),
    makePr({ number: 2, mergeCommit: { oid: "b" } }),
  ];

  // `git rev-list --reverse since..HEAD` emits oldest -> newest: a, middle, b, c.
  const found = inRange(prs, ["a", "middle-commit-in-rebase", "b", "c"]);
  assert.deepEqual(
    found.map((p) => p.number),
    [1, 2, 3],
  );

  // Empty rev-list (HEAD == sinceRef) returns empty cleanly.
  assert.deepEqual(inRange(prs, []), []);
  assert.deepEqual(inRange(prs, [""]), []);
});

test("a PR that names BIL-J4 still has needsReleaseWalk: true and must be walked in Step 0", () => {
  const prNamingBilJ4 = makePr({
    number: 912,
    title: "Payment approved while money is still on its way",
    mergeCommit: { oid: "sha-912" },
    files: [{ path: "web/apps/checkout/src/routes/pay.tsx" }],
    body: `## Walkthrough

**Who:** signed-in member on their mobile phone.
**Setup:** open visit paid online in AUTHORIZED state before capture completes.

1. They pay online and return while capture is still pending.
2. They see that payment is approved and the receipt will arrive once settled.

**Domain journeys:** BIL-J4

![shot](https://raw.githubusercontent.com/werkstattwaedi/machine-auth/workqueue-media/912/a.png)
`,
  });

  const summary = buildReleaseSummary(
    [prNamingBilJ4],
    ["sha-912"],
    "deploy/prod/firebase/2026-12-20",
  );

  assert.equal(summary.entries.length, 1);
  assert.equal(summary.entries[0].number, 912);
  assert.equal(summary.entries[0].needsReleaseWalk, true);
  assert.deepEqual(
    summary.entries[0].walkthrough?.kind === "section"
      ? summary.entries[0].walkthrough.domainJourneys
      : [],
    ["BIL-J4"],
  );

  const md = report(summary);
  assert.match(md, /1 UI PR\(s\) to walk in Step 0/);
  assert.match(
    md,
    /### \[#912\]\(.*\/912\) Payment approved while money is still on its way — \*\*walk in Step 0\*\* \(charter context: `BIL-J4`\)/,
  );
  assert.doesNotMatch(md, /covered by domain journeys/);
});

test("buildReleaseSummary flags section walkthroughs and missing-walkthrough UI PRs for Step 0 while excluding Walkthrough: none", () => {
  const prWithJourney = makePr({
    number: 101,
    title: "Show pending online capture state",
    mergeCommit: { oid: "sha-101" },
    files: [{ path: "web/apps/checkout/src/routes/pay.tsx" }],
    body: `## Walkthrough

**Who:** member on phone.
**Setup:** open visit.

1. They pay online and inspect the pending banner.

**Domain journeys:** BIL-J4

![shot](https://raw.githubusercontent.com/werkstattwaedi/machine-auth/workqueue-media/101/a.png)
`,
  });

  const prWithoutJourney = makePr({
    number: 102,
    title: "Add kiosk idle screensaver",
    mergeCommit: { oid: "sha-102" },
    // Squash or multi-commit rebase: files come straight from GitHub PR files list
    files: [
      { path: "checkout-kiosk/renderer/App.tsx" },
      { path: "checkout-kiosk/renderer/App.test.tsx" },
    ],
    body: `## Walkthrough

**Who:** workshop visitor in front of the kiosk.

1. They leave the kiosk idle for 60s and click to dismiss the screensaver.

**Domain journeys:** none

![shot](https://raw.githubusercontent.com/werkstattwaedi/machine-auth/workqueue-media/102/a.png)
`,
  });

  const prMissingWalkthrough = makePr({
    number: 103,
    title: "Hotfix mail subject variable",
    mergeCommit: { oid: "sha-103" },
    files: [{ path: "shared/src/email-contract.ts" }],
    body: "## Summary\n\nQuick subject tweak.\n",
  });

  const prNone = makePr({
    number: 104,
    title: "Extract Tailwind button helper",
    mergeCommit: { oid: "sha-104" },
    files: [{ path: "web/modules/components/button.tsx" }],
    body: "Walkthrough: none — identical DOM and styles",
  });

  const prBackendOnly = makePr({
    number: 105,
    title: "Tune Firestore batch chunk size",
    mergeCommit: { oid: "sha-105" },
    files: [{ path: "functions/src/usage/sync.ts" }],
    body: "## Summary\n\nInternal batching.\n",
  });

  const summary = buildReleaseSummary(
    [prBackendOnly, prNone, prMissingWalkthrough, prWithoutJourney, prWithJourney],
    ["sha-101", "sha-102", "rebase-child-1", "sha-103", "sha-104", "sha-105"],
    "deploy/prod/firebase/2026-12-20",
  );

  assert.equal(summary.sinceRef, "deploy/prod/firebase/2026-12-20");
  assert.deepEqual(
    summary.entries.map((e) => e.number),
    [101, 102, 103, 104],
  );

  assert.equal(summary.entries[0].needsReleaseWalk, true);
  assert.deepEqual(
    summary.entries[0].walkthrough?.kind === "section"
      ? summary.entries[0].walkthrough.domainJourneys
      : [],
    ["BIL-J4"],
  );

  assert.equal(summary.entries[1].needsReleaseWalk, true);
  // Test file excluded from uiFiles
  assert.deepEqual(summary.entries[1].uiFiles, ["checkout-kiosk/renderer/App.tsx"]);

  assert.equal(summary.entries[2].walkthrough, undefined);
  assert.deepEqual(summary.entries[2].uiFiles, ["shared/src/email-contract.ts"]);
  assert.equal(summary.entries[2].needsReleaseWalk, true);

  assert.deepEqual(summary.entries[3].walkthrough, {
    kind: "none",
    reason: "identical DOM and styles",
  });
  assert.equal(summary.entries[3].needsReleaseWalk, false);

  const md = report(summary);
  assert.match(md, /# Changes on the screens since deploy\/prod\/firebase\/2026-12-20/);
  assert.match(
    md,
    /3 UI PR\(s\) to walk in Step 0 \(2 with walkthroughs, 1 missing a walkthrough\), 1 `Walkthrough: none` PR\(s\)\./,
  );
  assert.match(
    md,
    /### \[#101\]\(.*\/101\) Show pending online capture state — \*\*walk in Step 0\*\* \(charter context: `BIL-J4`\)/,
  );
  assert.match(
    md,
    /### \[#102\]\(.*\/102\) Add kiosk idle screensaver — \*\*walk in Step 0\*\* \(domain journeys: none\)/,
  );
  assert.match(
    md,
    /## UI PRs missing a walkthrough \(include in Step 0 if user-visible\)\n\n- \[#103\]\(.*\/103\) Hotfix mail subject variable \(shared\/src\/email-contract\.ts\)/,
  );
  assert.match(md, /## `Walkthrough: none` PRs\n\n- \[#104\]\(.*\/104\) Extract Tailwind button helper: identical DOM and styles/);
  assert.doesNotMatch(md, /Tune Firestore batch chunk size/);
});
