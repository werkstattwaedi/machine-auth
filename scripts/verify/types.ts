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
  /** Relative paths to clean PNG stills captured during this step. */
  stills: string[];
  /** Full-seam bill PDFs + EMAIL_CONTRACT mail previews collected in this step. */
  deliverables?: DossierBillArtifact[];
}

export interface RecordedRunManifest {
  viewport: ViewportMeta;
  filmed: boolean;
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
  /** True when `walkthrough.kind === "section"` and `domainJourneys` has no `*-J*` IDs (must be walked explicitly at release time). */
  needsExtraReleaseWalk: boolean;
}

export interface ReleaseWalkthroughSummary {
  sinceRef: string;
  entries: ReleaseWalkthroughEntry[];
}
