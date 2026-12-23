// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { readFileSync } from "fs";
import { resolve } from "path";
import { ICON_DATA_URL } from "./icon";

describe("MCP icon", () => {
  it("is the one the web app serves, and small enough for Claude", () => {
    const served = readFileSync(resolve(process.cwd(), "../web/apps/mcp/public/icon.png"));
    expect(ICON_DATA_URL.split(",")[1]).to.equal(served.toString("base64"));
    expect(served.length).to.be.lessThan(10_000);
  });
});
