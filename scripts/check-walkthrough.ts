// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Deterministic half of the walkthrough rule (ADR-0059): a PR that touches
// what people see says so in its description, either with a `## Walkthrough`
// section — who, the steps in words, and the recording — or with a
// `Walkthrough: none — <why nothing looks different>` line. Whether `none` is
// honest is the reviewer's job (REVIEW.md); whether the screens are any good
// is the walkthrough-reviewer agent's.
//
// CLI (CI): PR_BODY, PR_AUTHOR and PR_FILES as for check-deploy-line.ts, run
// from the repo root with plain `node` (type stripping, no deps).

import { EXEMPT_AUTHORS, parsePrFiles, stripQuoted } from "./check-deploy-line.ts";

export type Walkthrough =
  | { kind: "none"; reason: string }
  | { kind: "section"; text: string };

/**
 * Files that decide what a person sees: components and styles of the web
 * apps, and the code that draws the PDFs. Copy also lives in plain `.ts`
 * files, which would catch far too much; the reviewer asks for those.
 */
export function isUiFile(path: string): boolean {
  if (/\.test\.tsx?$/.test(path)) return false;
  return (
    /^web\/(apps\/[^/]+\/src|modules)\/(?!test\/).+\.(tsx|css)$/.test(path) ||
    /^web\/apps\/[^/]+\/(index|public\/.+)\.html$/.test(path) ||
    /^functions\/src\/.+_pdf\.ts$/.test(path)
  );
}

// An upload to the pull request, an embedded picture, or a page.
const MEDIA = [
  /https:\/\/github\.com\/user-attachments\/(assets|files)\/\S+/,
  /https:\/\/claude\.ai\/(code\/artifact|artifact|public\/artifacts)\/\S+/,
  /!\[[^\]]*\]\(https:\/\/[^)\s]+\)/,
  /<(img|video)\s[^>]*src=/i,
];

const whoOf = (text: string) => /\*\*who:?\*\*:?[ \t]*(.*)/i.exec(text)?.[1].trim();

// Something visible that couldn't be recorded keeps its words, so that the
// release recording can still show it.
const NOT_RECORDED = /\*\*not recorded:?\*\*:?[ \t]*(?!<[^>]*>[ \t]*$)\S/im;

/** What the description says, or undefined when it says nothing. */
export function parseWalkthrough(body: string): Walkthrough | undefined {
  const lines = stripQuoted(body).split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+walkthrough\s*$/i.test(l));
  let text = "";
  if (start >= 0) {
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((l) => /^##?\s/.test(l));
    text = (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
  }
  const line = lines.find((l) => /^\s*walkthrough:/i.test(l));
  if (line !== undefined) {
    const none = /^\s*walkthrough:\s*none\b\s*[—–-]*\s*(.*)$/i.exec(line);
    // Anything else after the colon is prose, not an answer.
    if (none) return { kind: "none", reason: none[1].trim() };
  }
  // The template as it came is not an answer.
  return text && !/^<[^>]*>$/.test(whoOf(text) ?? "") ? { kind: "section", text } : undefined;
}

export function checkWalkthrough(input: { body: string; author: string; paths: string[] }): string[] {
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
    if (!found.reason || /^<[^>]*>\.?$/.test(found.reason)) {
      return ["`Walkthrough: none` needs a reason: `Walkthrough: none — <why nothing looks different>`"];
    }
    return [];
  }

  const errors: string[] = [];
  if (!whoOf(found.text)) errors.push("the walkthrough doesn't say who the person is (`**Who:** …`)");
  if (!/^\s*\d+\.\s+(?!<[^>]*>\s*$)\S/m.test(found.text)) {
    errors.push("the walkthrough has no numbered steps in words");
  }
  if (!MEDIA.some((m) => m.test(found.text)) && !NOT_RECORDED.test(found.text)) {
    errors.push(
      "the walkthrough has no recording: attach the video or pictures to the PR, link the page, or write `**Not recorded:** <why>`",
    );
  }
  return errors;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const errors = checkWalkthrough({
    body: process.env.PR_BODY ?? "",
    author: process.env.PR_AUTHOR ?? "",
    paths: parsePrFiles(process.env.PR_FILES ?? "").map((f) => f.path),
  });
  for (const e of errors) console.error(`::error::${e}`);
  if (errors.length === 0) console.log("Walkthrough ok");
  process.exit(errors.length === 0 ? 0 : 1);
}
