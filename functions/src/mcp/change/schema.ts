// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The fields of the operations: as Claude gets them, and as docs/mcp-changes.md
 * shows them to people. Both come from the zod schemas beside the rules.
 */

import { createHash } from "crypto";
import { z } from "zod";
import { isPlainMap } from "../query/read";
import type { Area, AreaName, Operation } from "./operation";

type Json = Record<string, unknown>;

/** For Claude. */
export function fieldsOf({ input }: Pick<Operation, "input">): Json {
  const { $schema: _, ...fields } = z.toJSONSchema(input, { io: "input" });
  return fields;
}

/**
 * Changes when stored input may no longer fit. Without the descriptions: a
 * better wording outdates nothing.
 */
export function shapeOf(operation: Pick<Operation, "input">): string {
  const json = JSON.stringify(fieldsOf(operation), (key, value: unknown) =>
    key === "description" && typeof value === "string" ? undefined : value
  );
  return createHash("sha256").update(json).digest("hex").slice(0, 16);
}

const HANDLE = "Handle";
const isHandle = (options: Json[]) =>
  options.length === 2 &&
  options[0].type === "string" &&
  isPlainMap(options[1].properties) &&
  Object.keys(options[1].properties).join() === "new";

/** Limits that the type itself doesn't show. */
function limitsOf(schema: Json): string[] {
  const { minLength, maxLength, minItems, maxItems, minimum, maximum, format, type } = schema;
  const range = (min: unknown, max: unknown, unit: string) => {
    // zod's bounds of a safe integer say nothing.
    const [from, to] = [min, max].map((n) =>
      typeof n === "number" && Math.abs(n) < Number.MAX_SAFE_INTEGER ? n : null
    );
    if (from === null && to === null) return [];
    const text =
      from === null ? `up to ${to}` : to === null ? `at least ${from}` : `${from} to ${to}`;
    return [`${text}${unit}`];
  };
  return [
    ...(type === "integer" ? ["whole number"] : []),
    ...(typeof format === "string" ? [format] : []),
    ...range(minLength, maxLength, " characters"),
    ...range(minItems, maxItems, " entries"),
    ...range(minimum, maximum, ""),
  ];
}

function typeOf(schema: Json, indent: string): string {
  const options = (schema.anyOf ?? schema.oneOf) as Json[] | undefined;
  if (options) {
    return isHandle(options) ? HANDLE : options.map((o) => typeOf(o, indent)).join(" | ");
  }
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (schema.type === "array") {
    const item = typeOf(schema.items as Json, indent);
    return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
  }
  if (schema.type === "object") return objectOf(schema, indent);
  if (schema.type === "integer") return "number";
  if (typeof schema.type === "string") return schema.type;
  throw new Error("docs/mcp-changes.md can't show this kind of field yet");
}

function objectOf(schema: Json, indent: string): string {
  const required = (schema.required ?? []) as string[];
  const inner = `${indent}  `;
  const lines = Object.entries((schema.properties ?? {}) as Record<string, Json>).flatMap(
    ([name, field]) => {
      const options = (field.anyOf ?? []) as Json[];
      const of = [field, ...(isHandle(options) ? [] : options)];
      const text = of.map((s) => s.description).find((d) => typeof d === "string");
      const notes = [
        // What every handle's description says is at the top of the document.
        (text as string | undefined)?.replace(/^Handle of (.*), or \{"new".*$/, "$1"),
        of.flatMap(limitsOf).join(", "),
      ].filter(Boolean);
      const type = typeOf(field, inner);
      return [
        ...(notes.length > 0 ? [`${inner}// ${notes.join(" — ")}`] : []),
        `${inner}${name}${required.includes(name) ? "" : "?"}: ${type}`,
      ];
    }
  );
  return lines.length > 0 ? `{\n${lines.join("\n")}\n${indent}}` : "{}";
}

/** Exported so that a test keeps it valid. */
export const EXAMPLE = {
  session: "from describe_data",
  title: "Kreissäge nur noch mit Einführung",
  operations: [
    { op: "set_permission", as: "saw", name: "Kreissäge" },
    {
      op: "set_machine",
      machine: "machine/7k2f…",
      requiredPermission: [{ new: "saw" }],
    },
  ],
};

/** docs/mcp-changes.md */
export function operationsDocument(
  areas: Readonly<Record<AreaName, Area>>,
  operations: readonly Operation[]
): string {
  const sections = Object.entries(areas).map(([name, area]) => {
    const parts = operations
      .filter((operation) => operation.area === name)
      .map((operation) =>
        [
          `### ${operation.name}`,
          operation.description,
          `Needs \`${operation.capability}\`.`,
          "```ts\n" + typeOf(fieldsOf(operation), "") + "\n```",
        ].join("\n\n")
      );
    return [`## ${name}`, area.description, ...parts].join("\n\n");
  });
  return (
    [
      "# Changes Claude can propose",
      "<!-- Generated from functions/src/mcp/change/. Don't edit: `npm run mcp:schema` in functions/. -->",
      "The operations of the MCP server ([ADR-0057](adr/0057-changes-through-the-mcp-server.md)), " +
        "as Claude gets them from `describe_changes`. The descriptions are written for Claude.",
      '`Handle` is the encrypted id of a record from a query, or `{"new": label}` for one that the ' +
        "same change creates. `?` marks what may be left out.",
      "One change is one call of `propose_changes`. Its operations run in order; `as` gives a record " +
        "that one of them creates a label for the later ones:",
      "```json\n" + JSON.stringify(EXAMPLE, null, 2) + "\n```",
      ...sections,
      "",
    ]
      .join("\n\n")
      .trimEnd() + "\n"
  );
}
