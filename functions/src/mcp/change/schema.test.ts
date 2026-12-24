// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { z } from "zod";
import { AREAS, OPERATIONS, isOperation } from "./operations";
import { EXAMPLE, operationsDocument, shapeOf } from "./schema";

const DOCUMENT = resolve(process.cwd(), "../docs/mcp-changes.md");

describe("schema of the operations", () => {
  it("is the one in docs/mcp-changes.md, so that a review sees every change of it", () => {
    const current = operationsDocument(AREAS, Object.values(OPERATIONS));
    if (process.env.UPDATE_MCP_SCHEMA) writeFileSync(DOCUMENT, current);
    expect(readFileSync(DOCUMENT, "utf8"), "run `npm run mcp:schema` in functions/").to.equal(
      current
    );
  });

  it("comes with an example that fits it", () => {
    for (const { op, as: _, ...input } of EXAMPLE.operations as Record<string, unknown>[]) {
      if (typeof op !== "string" || !isOperation(op)) throw new Error(`no operation ${String(op)}`);
      expect(OPERATIONS[op].input.safeParse(input).success, op).to.equal(true);
    }
  });

  it("has a shape that follows the fields, not their wording", () => {
    const shape = (description: z.ZodType) => shapeOf({ input: z.strictObject({ description }) });
    expect(shape(z.string().describe("a"))).to.equal(shape(z.string().describe("b")));
    expect(shape(z.string())).to.not.equal(shape(z.string().max(3)));
  });
});
