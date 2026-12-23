// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import { sitesBelow, validMinVersion } from "./set-min-client-version.ts";

test("only a clean release can be the minimum", () => {
  assert.equal(validMinVersion("2026.11.4"), true);
  assert.equal(validMinVersion("2026.11.4-dev.1+g1a2b3c4d"), false);
  assert.equal(validMinVersion("2026.11.4+g1a2b3c4d.dirty"), false);
  assert.equal(validMinVersion("dev"), false);
});

test("names every site that doesn't serve the minimum yet", () => {
  assert.deepEqual(
    sitesBelow(
      [
        { site: "checkout", version: "2026.11.4" },
        { site: "admin", version: "2026.11.3" },
        { site: "other", version: null },
      ],
      "2026.11.4"
    ),
    ["admin serves 2026.11.3", "other serves (unreadable)"]
  );
  assert.deepEqual(sitesBelow([{ site: "checkout", version: "2026.12.1" }], "2026.11.4"), []);
});

test("doesn't wait for a site that is optional and not set up", () => {
  const mcp = { site: "mcp", optional: true };
  assert.deepEqual(sitesBelow([{ ...mcp, version: undefined }], "2026.11.4"), []);
  assert.deepEqual(sitesBelow([{ site: "admin", version: undefined }], "2026.11.4"), [
    "admin serves (unreadable)",
  ]);
  for (const version of [null, "2026.11.3"]) {
    assert.equal(sitesBelow([{ ...mcp, version }], "2026.11.4").length, 1);
  }
});
