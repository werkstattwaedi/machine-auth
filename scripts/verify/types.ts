// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Shared types across the unified visual & full-seam verification engine
 * (ADR-0059): browser core, offscreen recorder, emulator seams, HTML dossier /
 * walkthrough compiler, release walkthrough extractor, and black-box
 * `visual-reviewer`.
 */

import type { BillDocumentType, PaymentMethod } from "@oww/shared";

export interface ViewportMeta {
  width: number;
  height: number;
  mobile: boolean;
}

export interface DossierUiStep {
  index: number;
  title: string;
  caption: string;
  imageFile: string;
  /** The still this picture was copied from, which is the name reviewers know. */
  stillFile?: string;
  /** Optional PR numbers behind this step (used in Step 0 combined release walkthroughs). */
  prs?: number[];
}

export interface DossierMailPreview {
  to: string;
  templateAlias: string;
  subjectSummary: string;
  attachments: string[];
  variables: Record<string, string>;
  /** Optional rendered PNG card path relative to the run/domain output dir. */
  imageFile?: string;
}

export interface DossierBillArtifact {
  label: string;
  billId: string;
  reference: string;
  document: BillDocumentType;
  documentLabel: string;
  paymentMethod: PaymentMethod | null;
  paidVia: string | null;
  amountChf: string;
  paid: boolean;
  pdfPageFiles: string[];
  mail: DossierMailPreview | null;
}

export interface RecordedStep {
  index: number;
  caption: string;
  /** Relative path to per-step `.webm` clip when recorded with `--video`. */
  clip?: string;
  /** Relative path to per-step animated `.webp` clip when recorded with `--video`. */
  webpClip?: string;
  /** Optional PR numbers (`#NNN`) behind this step in a Step 0 combined release walkthrough. */
  prs?: number[];
  /** Relative paths to clean PNG stills captured during this step. */
  stills: string[];
  /** Full-seam bill PDFs + EMAIL_CONTRACT mail previews collected in this step. */
  deliverables?: DossierBillArtifact[];
}

export interface RecordedRunManifest {
  viewport: ViewportMeta;
  filmed: boolean;
  /** Relative path to animated `.webp` full-run animation when recorded with `--video`. */
  webpVideo?: string;
  steps: RecordedStep[];
}

export interface DossierJourneyRecord {
  id: string;
  title: string;
  actorAndChannel: string;
  invariantsCovered: string[];
  summary: string;
  steps: DossierUiStep[];
  deliverables: DossierBillArtifact[];
  /** Optional `.webm` video relative path if the journey was filmed. */
  videoFile?: string;
}

export type DossierVerdictLevel = "OK to deploy" | "OK with remarks" | "NOT OK";

export interface DossierAuditFinding {
  severity: "blocker" | "major" | "minor" | "cosmetic";
  journeyId?: string;
  step?: string;
  /** True when absent in `before/` (or when no `before/` baseline exists). */
  isNew?: boolean;
  summary: string;
}

export interface DossierDomainVerdict {
  domainId: string;
  commit: string;
  auditedAt: string;
  verdict: DossierVerdictLevel;
  journeyResults: Array<{ id: string; result: "OK" | "REMARK" | "FAIL"; note: string }>;
  findings: DossierAuditFinding[];
  noticedAlongTheWay: string[];
  notCovered: string[];
}

/** One run of a domain's invariant suite, written by `npm run dossier:invariants`. */
export interface InvariantResult {
  domainId: string;
  commit: string;
  passed: boolean;
  durationMs: number;
  finishedAt: string;
}

export type WalkthroughParsed =
  | {
      kind: "none";
      reason: string;
    }
  | {
      kind: "section";
      text: string;
      who: string;
      setup?: string;
      domainJourneys: string[];
      notRecordedReason?: string;
    };

export interface ReleaseWalkthroughEntry {
  number: number;
  title: string;
  url: string;
  walkthrough: WalkthroughParsed | undefined;
  /** UI/PDF/mail files touched by this PR. */
  uiFiles: string[];
  /**
   * True when this PR changed user-visible screens/PDFs/mails (`walkthrough.kind === "section"`
   * — even when `domainJourneys` names a journey — or a UI PR missing a walkthrough) and must
   * be considered for Step 0's combined release walkthrough at `HEAD`.
   */
  needsReleaseWalk: boolean;
}

export interface ReleaseWalkthroughSummary {
  sinceRef: string;
  /** The commit the list was made for. */
  commit?: string;
  entries: ReleaseWalkthroughEntry[];
}

/** A changed PR that Step 0 leaves out on purpose (`.dossier/left-out.json`). */
export interface LeftOutChange {
  number: number;
  reason: string;
}
