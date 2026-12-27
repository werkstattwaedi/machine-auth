// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Deterministic half of the walkthrough rule (ADR-0059): every PR that touches
// what people see (web UI, kiosk HTML, PDF builders, or email-contract.ts)
// carries either:
//   - a `## Walkthrough` section with `**Who:**`, numbered steps in words,
//     `**Domain journeys:** <IDs or none>`, and recorded media (or
//     `**Not recorded:** <reason>`), or
//   - `Walkthrough: none — <why nothing looks different>`.
//
// Whether `none` is honest is the code reviewer's job (REVIEW.md); whether the
// screens themselves are good is the black-box `visual-reviewer` subagent's.
//
// CLI (CI): PR_BODY, PR_AUTHOR and PR_FILES as for check-deploy-line.ts, run
// from the repo root with plain `node` (Node 24 native type stripping, zero
// npm install in CI — do not value-import workspace packages).

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { EXEMPT_AUTHORS, parsePrFiles, stripQuoted } from "./check-deploy-line.ts";
import type { WalkthroughParsed } from "./verify/types.ts";

export type { WalkthroughParsed };

/**
 * Files that decide what a person sees: web app components/styles/HTML,
 * Electron kiosk renderer files, PDF builders, and the transactional email
 * contract. Copy in plain `.ts` files is checked by code review (REVIEW.md).
 */
export function isUiFile(path: string): boolean {
  if (/\.test\.tsx?$/.test(path)) return false;
  return (
    /^web\/(apps\/[^/]+\/src|modules)\/(?!test\/).+\.(tsx|css)$/.test(path) ||
    /^web\/apps\/[^/]+\/(index|public\/.+)\.html$/.test(path) ||
    /^checkout-kiosk\/renderer\/.+\.(html|tsx|css)$/.test(path) ||
    /^functions\/src\/.+_pdf\.ts$/.test(path) ||
    /^shared\/src\/email-contract\.ts$/.test(path)
  );
}

const MEDIA_PATTERNS = [
  /https:\/\/raw\.githubusercontent\.com\/\S+/,
  /https:\/\/github\.com\/user-attachments\/(assets|files)\/\S+/,
  /!\[[^\]]*\]\(https:\/\/[^)\s]+\)/,
  /<(img|video)\s[^>]*src=/i,
];

const JOURNEY_ID_RE = /\b[A-Z]{2,5}-J\d+\b/g;

function hasTemplatePlaceholder(value: string): boolean {
  const withoutCodeSpans = value.replace(/`[^`]*`/g, "");
  return /<[^>]*>/.test(withoutCodeSpans);
}

function extractField(text: string, label: string): string | undefined {
  const re = new RegExp(`^\\s*\\*\\*${label}:?\\*\\*:?[ \\t]*(.*)$`, "im");
  return re.exec(text)?.[1].trim();
}

function hasNumberedProseSteps(text: string): boolean {
  for (const match of text.matchAll(/^\s*\d+\.\s+(.+)$/gm)) {
    const step = match[1].trim();
    if (step && !hasTemplatePlaceholder(step)) return true;
  }
  return false;
}

function hasMedia(text: string): boolean {
  return MEDIA_PATTERNS.some((pattern) => pattern.test(text));
}

function parseDomainJourneysField(
  raw: string | undefined,
): { valid: true; ids: string[] } | { valid: false; reason: string } {
  if (!raw) {
    return {
      valid: false,
      reason: "the walkthrough is missing `**Domain journeys:** <e.g. BIL-J4, or none>`",
    };
  }
  if (hasTemplatePlaceholder(raw)) {
    return {
      valid: false,
      reason:
        `\`**Domain journeys:** ${raw}\` still contains a template placeholder — ` +
        "name the touched journey IDs (e.g. `BIL-J4, BIL-J5`) or `none`",
    };
  }
  const ids = [...new Set(raw.match(JOURNEY_ID_RE) ?? [])];
  if (ids.length > 0) {
    return { valid: true, ids };
  }
  if (/\bnone\b/i.test(raw)) {
    return { valid: true, ids: [] };
  }
  return {
    valid: false,
    reason:
      `\`**Domain journeys:** ${raw}\` must list domain journey IDs (e.g. \`BIL-J4\`) or \`none\``,
  };
}

/**
 * Parses either a `Walkthrough: none — <reason>` declaration or a
 * `## Walkthrough` section from a PR body. Returns `undefined` when absent or
 * when the `## Walkthrough` block is still the untouched PR template.
 */
export function parseWalkthrough(body: string): WalkthroughParsed | undefined {
  const lines = stripQuoted(body).split(/\r?\n/);

  const noneLine = lines.find((l) => /^\s*walkthrough:\s*none\b/i.test(l));
  if (noneLine !== undefined) {
    const match = /^\s*walkthrough:\s*none\b(?:\s*[—–-]+\s*(.*))?$/i.exec(noneLine);
    const reason = (match?.[1] ?? "").trim();
    return { kind: "none", reason };
  }

  const start = lines.findIndex((l) => /^##\s+walkthrough\s*$/i.test(l));
  if (start < 0) return undefined;

  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^##?\s/.test(l));
  const text = (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
  if (!text) return undefined;

  const whoRaw = extractField(text, "who");
  const setupRaw = extractField(text, "setup");
  const journeysRaw = extractField(text, "domain journeys");
  const notRecordedRaw = extractField(text, "not recorded");

  const who = whoRaw && !hasTemplatePlaceholder(whoRaw) ? whoRaw : "";
  const setup = setupRaw && !hasTemplatePlaceholder(setupRaw) ? setupRaw : undefined;
  const stepsOk = hasNumberedProseSteps(text);
  const journeys = parseDomainJourneysField(journeysRaw);
  const notRecordedReason =
    notRecordedRaw && !hasTemplatePlaceholder(notRecordedRaw) ? notRecordedRaw : undefined;
  const mediaOk = hasMedia(text);

  // If every single field is empty or still the untouched PR template placeholder,
  // treat the section as unpopulated.
  if (!who && !setup && !stepsOk && !journeys.valid && !notRecordedReason && !mediaOk) {
    return undefined;
  }

  return {
    kind: "section",
    text,
    who,
    ...(setup ? { setup } : {}),
    domainJourneys: journeys.valid ? journeys.ids : [],
    ...(notRecordedReason ? { notRecordedReason } : {}),
  };
}

export function checkWalkthrough(input: {
  body: string;
  author: string;
  paths: string[];
}): string[] {
  if (EXEMPT_AUTHORS.has(input.author)) return [];
  const ui = input.paths.filter(isUiFile);
  if (ui.length === 0) return [];

  const found = parseWalkthrough(input.body);
  const example = `${ui[0]}${ui.length > 1 ? ` and ${ui.length - 1} more` : ""}`;
  if (!found) {
    return [
      `this PR changes what people see (${example}) but its description has no \`## Walkthrough\` section with content — ` +
        "see .agents/skills/walkthrough/SKILL.md, or write `Walkthrough: none — <why nothing looks different>`",
    ];
  }

  if (found.kind === "none") {
    if (!found.reason || hasTemplatePlaceholder(found.reason)) {
      return [
        "`Walkthrough: none` needs a reason: `Walkthrough: none — <why nothing looks different>`",
      ];
    }
    return [];
  }

  const errors: string[] = [];
  if (!found.who) {
    errors.push("the walkthrough doesn't say who the person is (`**Who:** …`)");
  }
  if (!hasNumberedProseSteps(found.text)) {
    errors.push("the walkthrough has no numbered steps in words (`1. …`)");
  }
  const journeys = parseDomainJourneysField(extractField(found.text, "domain journeys"));
  if (!journeys.valid) {
    errors.push(journeys.reason);
  }
  if (!hasMedia(found.text) && !found.notRecordedReason) {
    errors.push(
      "the walkthrough has no recording: publish media via `npm run verify:publish`, attach pictures/video to the PR, or write `**Not recorded:** <why>`",
    );
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkWalkthrough({
    body: process.env.PR_BODY ?? "",
    author: process.env.PR_AUTHOR ?? "",
    paths: parsePrFiles(process.env.PR_FILES ?? "").map((f) => f.path),
  });
  for (const e of errors) console.error(`::error::${e}`);
  if (errors.length === 0) console.log("Walkthrough ok");
  process.exit(errors.length === 0 ? 0 : 1);
}
