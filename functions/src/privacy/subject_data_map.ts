// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Subject-data map — the single source of truth for where personal data
 * lives and what happens to it (ADR-0038).
 *
 * The DSAR report and the processing register in docs/data-protection.md
 * consume this map directly. The erasure engine and the yearly trim
 * implement their per-collection logic in code (queries differ too much to
 * be table-driven) — the coverage tests in subject_data_map.test.ts keep
 * them aligned with the map, and assert every audited collection has an
 * entry, so a new collection cannot ship without a data-protection policy.
 *
 * Semantics of `erasure`:
 *  - "delete"          docs deleted outright (subject-owned)
 *  - "recursiveDelete" incl. subcollections (checkouts/items, memberships/invites)
 *  - "redact"          PII fields cleared in place, doc retained
 *  - "special"         engine-specific handling, described in `notes`
 *  - "none"            collection holds no personal data
 *  - "residual"        PII may remain; documented accepted risk
 *
 * `trim` marks collections covered by the yearly 3-year retention trim;
 * absent means TTL-bounded, identity data (kept until erasure), or no PII.
 */

export interface TrimSpec {
  ageField: string;
  retentionYears: number;
  /** Age fallback when ageField is null (e.g. unpaid bills, visits cancelled while open). */
  fallbackAgeField?: string;
}

export interface SubjectDataEntry {
  collection: string;
  piiFields: string[];
  legalBasis: string;
  retention: string;
  trim?: TrimSpec;
  erasure: "delete" | "recursiveDelete" | "redact" | "special" | "none" | "residual";
  notes?: string;
}

export const RETENTION_YEARS = 3;

export const SUBJECT_DATA_MAP: SubjectDataEntry[] = [
  {
    collection: "users",
    piiFields: ["firstName", "lastName", "email", "billingAddress", "celebratedMembershipId"],
    legalBasis: "Contract (membership / workshop usage)",
    retention: "Until erasure request",
    erasure: "special",
    notes:
      "Deleted in one batch with the user's tokens (badge-in hard-rejects a " +
      "token pointing at a missing user), then the Firebase Auth account. " +
      "Its savedPersons subcollection is deleted first (see users/savedPersons).",
  },
  {
    collection: "users/savedPersons",
    piiFields: ["firstName", "lastName", "userType"],
    legalBasis: "Contract (workshop usage — companions the account holder saved for the next check-in)",
    retention: "Until erasure request (or the account holder removes the person)",
    erasure: "delete",
    notes:
      "Third-party data the account holder entered (issue #605): name and " +
      "user type only, never the usage type. Deleted with the owning users " +
      "doc; the account holder deletes single entries in the check-in. " +
      "Closed checkouts keep only the savedPersonId link.",
  },
  {
    collection: "courses/links",
    piiFields: ["user", "edooboxUserId", "participantName", "linkedBy"],
    legalBasis: "Contract (course participation — edoobox booking linked to the account, #842)",
    retention:
      "While edoobox keeps the offer and the participant's booking (weekly check in syncCourses, CRS-18), or until erasure request",
    erasure: "delete",
    notes:
      "Deleted where user == subject (collectionGroup). The participant's data itself stays in " +
      "edoobox (their own processor). linkedBy on other people's links points " +
      "at the course leader and is left as a dangling identifier.",
  },
  {
    collection: "courses",
    piiFields: ["permissionSetBy", "closedBy", "closeChoices (keyed by edoobox participant id)"],
    legalBasis: "Contract (course administration, #842)",
    retention: "Until erasure request",
    erasure: "none",
    notes:
      "Course-level record (permission picked, close). Refers to the course " +
      "leader by ref and to participants only by edoobox ids; kept as " +
      "dangling identifiers.",
  },
  {
    collection: "tokens",
    piiFields: ["doc id = NFC tag UID", "userId", "label", "firstGreetedAt"],
    legalBasis: "Contract (badge access)",
    retention: "Until erasure request",
    erasure: "special",
    notes: "Deleted atomically with the users doc (same WriteBatch).",
  },
  {
    collection: "checkouts",
    piiFields: ["persons[].name", "persons[].email", "persons[].billingAddress", "notes", "firebaseUid", "cancellationReason", "cancelledBy", "terminalAttempts.*.persons[] (open checkouts only)", "webAttempts.*.persons[] (open checkouts only)", "walleeTransactionId (processor reference)"],
    legalBasis: "Contract (billing); DSG Art. 31(2)(e) for derived statistics",
    retention: `${RETENTION_YEARS} years after closedAt (cancelled by the person while open: created)`,
    trim: {
      ageField: "closedAt",
      retentionYears: RETENTION_YEARS,
      fallbackAgeField: "created",
    },
    erasure: "special",
    notes:
      "Subject-owned checkouts (by userId ref OR firebaseUid): recursiveDelete " +
      "incl. items. Appearances in OTHER owners' checkouts (persons[] via " +
      "userRef or email — family roster picks, walk-ins): matching entry " +
      "redacted in place; checkout, items, and other persons retained. " +
      "items.tokenId (tag UID) nulled where it references a deleted token. " +
      "The kiosk greeting counts a person's days in the workshop from these " +
      "docs (#872), so the trim lowers the day number, and after three years " +
      "away a person counts as new. " +
      "A visit its person cancelled (#872) never closed: no bill, no " +
      "statistics row, trimmed by created.",
  },
  {
    collection: "bills",
    piiFields: ["userId", "referenceNumber (person-linkable)", "storagePath", "cancellationReason", "correctionReason", "walleeTransactionId (processor reference)", "walleeReceiptText (masked card number)", "webAttempts.*.preparedBy", "webAttempts.*.transactionId (processor reference)"],

    legalBasis: "Contract (billing); OR Art. 958f for the PDF archive",
    retention: `${RETENTION_YEARS} years after paidAt (unpaid: created); PDF 10 years escrowed`,
    trim: {
      ageField: "paidAt",
      retentionYears: RETENTION_YEARS,
      fallbackAgeField: "created",
    },
    erasure: "special",
    notes:
      "Deleted (not anonymized — an anonymized bill re-links trivially to its " +
      "PDF via amount/referenceNumber). The invoice PDF is moved to the locked " +
      "archive bucket first. Guard: a bill referenced by a non-null " +
      "memberships.pendingRenewalBill is never deleted.",
  },
  {
    collection: "usage_machine",
    piiFields: ["userId"],
    legalBasis: "Contract (machine billing)",
    retention: `${RETENTION_YEARS} years after endTime`,
    trim: { ageField: "endTime", retentionYears: RETENTION_YEARS },
    erasure: "delete",
  },
  {
    collection: "memberships",
    piiFields: ["ownerUserId", "members[]", "notes"],
    legalBasis: "Contract (membership)",
    retention: "Until erasure request (expired) / blocker (active owned)",
    erasure: "special",
    notes:
      "Member (non-owner): arrayRemove from members[]. Expired/cancelled owned: " +
      "recursiveDelete incl. invites. Active owned: erasure blocker — admin " +
      "settles via the existing UI first.",
  },
  {
    collection: "memberships/invites",
    piiFields: ["email", "invitedBy", "resolvedUserId"],
    legalBasis: "Consent (invitation)",
    retention: "TTL 30 days (ttlAt)",
    erasure: "special",
    notes:
      "Deleted where email == subject email (collectionGroup); invitedBy on " +
      "other people's invites set to null.",
  },
  {
    collection: "loginCodes",
    piiFields: ["email"],
    legalBasis: "Contract (authentication)",
    retention: "TTL 5 minutes (expiresAt)",
    erasure: "delete",
    notes: "Deleted by email; near-no-op given the TTL.",
  },
  {
    collection: "authentications",
    piiFields: ["tokenId (links to tag UID)"],
    legalBasis: "Contract (badge authentication)",
    retention: `${RETENTION_YEARS} years after created (in-progress: TTL 5 min)`,
    trim: { ageField: "created", retentionYears: RETENTION_YEARS },
    erasure: "delete",
    notes: "Deleted where tokenId references one of the subject's deleted tokens.",
  },
  {
    collection: "machine_reports",
    piiFields: ["userId", "reporterName", "message (free text)"],
    legalBasis: "Legitimate interest (machine maintenance)",
    retention: "Until resolved + erasure request",
    erasure: "redact",
    notes:
      "userId → null, reporterName cleared. The free-text defect message is " +
      "retained (operational value); self-disclosed PII inside it is a " +
      "documented residual — redact manually on request.",
  },
  {
    collection: "audit_log",
    piiFields: ["before/after full doc copies of the eleven audited collections"],
    legalBasis: "Legitimate interest (operational audit)",
    retention: `${RETENTION_YEARS} years after timestamp`,
    trim: { ageField: "timestamp", retentionYears: RETENTION_YEARS },
    erasure: "special",
    notes:
      "Two-phase purge: entries for every deleted or persons-redacted audited " +
      "doc are removed by (collection, docId) — including the fresh " +
      "before-snapshots the erasure's own deletes trigger. Async trigger " +
      "delivery means phase B re-runs after a delay (CLI waits ~60s).",
  },
  {
    collection: "operations_log",
    piiFields: ["message (free text, may embed emails from error payloads)"],
    legalBasis: "Legitimate interest (operational monitoring)",
    retention: `${RETENTION_YEARS} years after timestamp`,
    trim: { ageField: "timestamp", retentionYears: RETENTION_YEARS },
    erasure: "residual",
    notes: "Documented residual; bounded by the yearly trim.",
  },
  {
    collection: "erasures",
    piiFields: ["none (receipt keyed by uid / HMAC(email); paths + counts only)"],
    legalBasis: "Legal obligation (erasure accountability)",
    retention: "Indefinite (proof of erasure)",
    erasure: "none",
  },
  {
    collection: "export_state",
    piiFields: ["none (export watermarks)"],
    legalBasis: "—",
    retention: "Operational",
    erasure: "none",
  },
  {
    collection: "terminalPaymentAlerts",
    piiFields: ["none (Wallee transaction id, payment reference, alert outcome)"],
    legalBasis: "—",
    retention: "TTL 7 days (expiresAt)",
    erasure: "none",
    notes: "Dedupes terminal payment alerts (ADR-0051); the reference names a checkout id, no person.",
  },
  {
    collection: "printJobs",
    piiFields: ["createdBy (admin uid)"],
    legalBasis: "Legitimate interest (label printing)",
    retention: "TTL ~1 hour (ttlAt)",
    erasure: "none",
  },
  // MCP server for Claude (ADR-0055). Function-only; every doc has a TTL.
  // Erasure deletes them by userId (functions/src/mcp/cleanup.ts).
  {
    collection: "mcpAuthRequests",
    piiFields: ["none (client, redirect address and PKCE challenge of a sign-in nobody answered yet)"],
    legalBasis: "—",
    retention: "TTL 10 minutes (expiresAt)",
    erasure: "none",
  },
  {
    collection: "mcpAuthCodes",
    piiFields: ["userId"],
    legalBasis: "Contract (authentication)",
    retention: "TTL 1 minute (expiresAt)",
    erasure: "delete",
  },
  {
    collection: "mcpGrants",
    piiFields: ["userId", "clientId", "lastUsedAt"],
    legalBasis: "Contract (authentication)",
    retention: "TTL 30 days after the approval (expiresAt), or until disconnected",
    erasure: "delete",
  },
  {
    collection: "mcpTokens",
    piiFields: ["userId"],
    legalBasis: "Contract (authentication)",
    retention: "TTL 1 hour (access) / 30 days (refresh) (expiresAt), or until disconnected",
    erasure: "delete",
    notes: "Doc id is the token's hash; the token itself is never stored.",
  },
  {
    collection: "mcpSessions",
    piiFields: ["userId", "key (decrypts the record ids, names and contact data in a transcript or a saved page)"],
    legalBasis: "Legitimate interest (administration)",
    retention: "TTL 7 days after the start, at most until the connection ends (expiresAt), or until disconnected",
    erasure: "delete",
  },
  {
    collection: "mcpQueries",
    piiFields: ["userId", "filledWith", "title (text from Claude)"],
    legalBasis: "Legitimate interest (administration)",
    retention: "TTL: with its session",
    erasure: "delete",
    notes: "Also deleted where the subject is the person picked (filledWith).",
  },
  {
    collection: "mcpPages",
    piiFields: ["userId", "title, html, queries (from Claude; people appear as encrypted handles or hidden values)", "selection (encrypted handles)"],
    legalBasis: "Legitimate interest (administration)",
    retention: "TTL: with its session",
    erasure: "delete",
    notes:
      "Handles of an erased person resolve to nothing. A hidden value Claude wrote into the text is the " +
      "value itself, encrypted, and is shown until the page expires, as is a name an admin typed into " +
      "the chat. Rows from the page's queries are read on opening and not stored.",
  },
  {
    collection: "mcpChanges",
    piiFields: ["userId", "appliedBy, undoneBy", "subjects[] (everyone the change is about)", "title, operations (from Claude)", "applied (field values before and after)"],
    legalBasis: "Legitimate interest (administration)",
    retention: "TTL: with its query session; once applied, 30 days (expiresAt)",
    erasure: "delete",
    notes:
      "Found by who had it prepared and by subjects[]. With it goes the possibility to undo it. Its " +
      "audit_log entry holds only record paths, and neither a person's id nor a badge's.",
  },
  // Audited collections without personal data — listed so the coverage
  // test forces an explicit statement rather than an omission.
  {
    collection: "machine",
    piiFields: ["none"],
    legalBasis: "—",
    retention: "Operational",
    erasure: "none",
  },
  {
    collection: "permission",
    piiFields: ["none"],
    legalBasis: "—",
    retention: "Operational",
    erasure: "none",
  },
  {
    collection: "maco",
    piiFields: ["none"],
    legalBasis: "—",
    retention: "Operational",
    erasure: "none",
  },
  {
    // Not audited (the subcollection is outside the audit trigger's path);
    // listed so the register states it holds no personal data.
    collection: "maco/*/status, gateways/*/status, kiosks/*/status",
    piiFields: ["none (device version, online state, boot times)"],
    legalBasis: "—",
    retention: "Operational (one doc per device, overwritten in place)",
    erasure: "none",
    notes: "Device status reports, ADR-0045 phase 2c.",
  },
  {
    collection: "catalog",
    piiFields: ["none"],
    legalBasis: "—",
    retention: "Operational",
    erasure: "none",
  },
  {
    collection: "greeting_rules",
    piiFields: ["none (texts with a first-name placeholder, never a name)"],
    legalBasis: "—",
    retention: "Operational",
    erasure: "none",
  },
  {
    collection: "greeting_illustrations",
    piiFields: ["none"],
    legalBasis: "—",
    retention: "Operational",
    erasure: "none",
  },
];

export function mapEntry(collection: string): SubjectDataEntry | undefined {
  return SUBJECT_DATA_MAP.find((e) => e.collection === collection);
}

/** Entries the yearly trim processes, in deletion order. */
export function trimEntries(): Array<SubjectDataEntry & { trim: TrimSpec }> {
  return SUBJECT_DATA_MAP.filter(
    (e): e is SubjectDataEntry & { trim: TrimSpec } => e.trim !== undefined
  );
}
