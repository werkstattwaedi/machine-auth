# Data Protection — Operating Manual

How the Offene Werkstatt Wädenswil machine-auth system meets the Swiss
DSG: what personal data exists where, how long it lives, and how to serve
data-subject requests. Architecture rationale lives in
[ADR-0038](adr/0038-data-lifecycle-retention-dsar-erasure.md) (lifecycle)
and [ADR-0039](adr/0039-anonymized-statistics-bigquery.md) (statistics).

**Controller:** Verein Offene Werkstatt Wädenswil. DSAR contact: the
Vorstand via the official association email address.

## Processing register

The machine-readable source of truth is
[`functions/src/privacy/subject_data_map.ts`](../functions/src/privacy/subject_data_map.ts)
— per collection: PII fields, legal basis, retention, trim spec, and
erasure strategy. A CI test forces every audited collection to carry an
entry, so this register cannot silently go stale. Summary (hand-synced;
the map wins on conflict):

| Data | Where | Legal basis | Retention |
|---|---|---|---|
| Account (name, email, address) | `users`, Firebase Auth | Contract | Until erasure |
| Saved persons — companions an account holder saved for the next check-in (name, user type; issue #605) | `users/{uid}/savedPersons` | Contract | Until the holder removes them or the account is erased |
| NFC badge (tag UID) | `tokens`, `items.tokenId` | Contract | Until erasure |
| Visits incl. guests' names/emails; admin cancellation reason (ADR-0042) | `checkouts` (+ `persons[]`) | Contract | 3 years after the close (cancelled visits age out the same way; one its person cancelled before any close, 3 years after it was opened) |
| Machine usage | `usage_machine` | Contract | 3 years |
| Invoices incl. cancellation / correction reasons (ADR-0042) | `bills` | Contract | 3 years |

| Invoice PDFs | Storage `invoices/`, then archive bucket | OR Art. 958f | 10 years (escrowed) |
| Badge auth records | `authentications` | Contract | 3 years (in-progress: 5 min TTL) |
| Login codes | `loginCodes` | Contract | 5 min TTL |
| MCP client connections of admins (Claude, Google Antigravity), their query sessions and saved pages (ADR-0055) | `mcpGrants`, `mcpTokens`, `mcpAuthCodes`, `mcpSessions`, `mcpQueries`, `mcpPages` | Contract / legitimate interest | Connection 30 days, sessions and pages 7 days but not past the connection (TTL), or until disconnected |
| Changes to the data that Claude prepared, with who applied them and the values before and after (ADR-0057) | `mcpChanges` | Legitimate interest | With the query session; once applied, 30 days (TTL) |
| Membership invites | `memberships/invites` | Consent | 30 days TTL |
| Audit copies | `audit_log` | Legitimate interest | 3 years |
| Ops/error log | `operations_log` | Legitimate interest | 3 years |
| Machine issue reports | `machine_reports` | Legitimate interest | Until erasure (redacted) |
| Pseudonymized statistics | BigQuery `stats` | DSG Art. 31(2)(e) | Indefinite (salt-destructible) |

## Processors

- **Google Cloud / Firebase** (europe-west6, Zürich): Firestore, Auth,
  Storage, Functions, BigQuery. Cloud Logging retains function logs
  ~30 days; phone-auth SMS route through Google's SMS providers.
- **Resend**: transactional email (invoices, login codes, invites).
  Retention per Resend; manual deletion on request via their dashboard.
- **Wallee** (when enabled): card and TWINT payments at the terminal and on
  Wallee's payment page. We send the amount, a reference (document id, no
  name or e-mail) and one neutral line item; what the person enters on the
  payment page stays with Wallee. We keep the transaction id.

## MCP clients (Claude, Google Antigravity)

Admins can connect their own Claude or Google Antigravity account and ask
questions about the data ([ADR-0055](adr/0055-mcp-server-for-claude.md)). What
a tool returns is stored in that admin's account (with Anthropic or Google),
**outside our retention and erasure**. So:

- Tools return amounts, dates, statuses and bill numbers. Record ids, names,
  contact data and free text about people are encrypted; fields nobody has
  decided about are left out. So nobody can read a name in the transcript; it is
  **not anonymity**, since an amount and a date can still point to a person.
- The encrypted values **are** in the transcript. They can be decrypted only
  with the session's key, which we hold and never return. It is deleted 7 days
  after the start, or earlier when the 30-day connection ends or the admin
  disconnects the client under «Verbundene Apps». The Firestore TTL can lag by a
  day, but an expired key is no longer used; backups keep it as long as any
  other deleted document (see Residuals).
- Real names appear only on pages of our own web app at the MCP address, to an
  admin signed in with Google.
- A page written by an MCP client stores its text and its queries. The rows are
  not stored: they are read with the viewer's rights each time it is opened.
  The exception is a hidden value the client copied into the text itself; it is
  stored there encrypted and shown as it was. The page runs in a sandbox that
  blocks network access as far as a browser can. The admin can send the client
  a selection from it, which holds handles only.
- An erasure request deletes the connections of the person and every stored
  query in which they were picked. Handles in old transcripts then lead
  nowhere. Their name in another admin's transcript stays encrypted until that
  session's key is deleted, at most 7 days later. For as long, a page whose
  text holds such a value still shows it to admins; we accept that.
- **Rule for admins:** don't type names or contact data into the chat. If it
  happened, delete the chat in Claude or Antigravity; our tools can't.

## DSAR: access request (Art. 25)

Expectation: answer within 30 days. Procedure:

```bash
# Emulator dry-run first if unsure; then production:
FIREBASE_PROJECT_ID=oww-maco npx tsx scripts/privacy-cli.ts report \
  --email person@example.com --prod > report.json
```

The JSON contains the full subject graph (auth account, user doc, badges,
saved persons, visits incl. items (co-visitors reduced to user type and
usage type), appearances in other people's checkouts — the
subject's own entry only —, invoices + PDF list, machine usage,
memberships, invites, login codes, machine reports, audit-log counts), the
statistics disclosure, this processor list, and the residuals. Manual
follow-ups NOT covered by the tool: Resend email history, Cloud Logging
(30-day window — usually already expired).

## DSAR: erasure request (Art. 32)

```bash
# 1. Preview — lists every action, writes nothing:
npx tsx scripts/privacy-cli.ts erase --email person@example.com --dry-run --prod

# 2. If blocked (open checkout, unpaid bill, active owned membership):
#    settle via the admin UI first — the CLI prints the exact paths.

# 3. Live run (confirm-email is the typo guard):
npx tsx scripts/privacy-cli.ts erase --email person@example.com \
  --confirm-email person@example.com --prod
```

The engine flushes unexported stats first, deletes the subject graph,
moves invoice PDFs to the escrow archive, redacts the person out of other
people's checkouts (keeping only user type and usage type), deletes the
saved persons together with the account, deletes the Auth account, and purges the audit log —
then the CLI waits ~60s and repeats the purge until the async audit
triggers stop producing entries. The receipt (`erasures/{subjectId}`,
PII-free) is the proof of erasure; keep it.

Anonymous walk-ins (no account): same command with `--email` — only their
`persons[]` entries, invites, and login codes exist, and only those are
redacted/deleted.

Tell the requester about the residuals (below) — in particular that
pseudonymized statistics are retained under DSG Art. 31(2)(e) and that
invoice PDFs remain in a locked archive for the legal 10 years.

## Ops calendar

- **January (yearly): retention trim.**
  ```bash
  npx tsx scripts/privacy-cli.ts trim --dry-run --prod   # review counts!
  npx tsx scripts/privacy-cli.ts trim --prod
  ```
  Deletes checkouts/bills/usage/authentications/audit/ops-log older than
  Jan 1 three years back; moves trimmed bills' PDFs to the archive. The
  dry-run review is mandatory — first prod run doubly so.
- **After schema changes to the stats tables:** re-run
  `scripts/deploy/setup-bigquery.ts` (idempotent; every deploy runs it).
  It also pushes the column descriptions and the data agent — what the
  dataset means for analysts is in [`statistics.md`](statistics.md).
- **Monthly, and after any restore or bulk import: identity audit**
  (ADR-0043).
  ```bash
  npx tsx scripts/privacy-cli.ts audit-identity --prod         # report first
  npx tsx scripts/privacy-cli.ts audit-identity --fix --prod   # then repair
  ```
  Lists users docs without an Auth record, Auth records without a users
  doc, and e-mail / phone mismatches — **uids only**, so the output is safe
  to paste into an issue. `--fix` recreates missing Auth records under the
  same uid, corrects Auth e-mails (reclaiming bare records), normalises
  doc e-mails and unlinks mismatched phones. It never touches duplicate
  e-mails, doc-less non-bare Auth records or disabled accounts — those need
  a human. Exit code 4 while findings remain. A PITR/backup restore brings
  back users docs but **not** their Auth records, so run it right after one.

## Residuals & accepted risks

- **MCP client transcripts**: amounts, dates and bill numbers from tool
  results, and any name an admin typed, stay in that admin's Claude or Google
  Antigravity account until they delete the chat. Not covered by the report or
  the erasure tool.
- **Backups / PITR**: Firestore point-in-time recovery retains deleted docs
  for 7 days after an erasure, the daily managed backup schedule for 30 days
  (see `docs/disaster-recovery.md` for why 30 — a deletion bug that goes
  unnoticed for a couple of weeks must still be recoverable). Erased data
  therefore ages out of every copy within 30 days of the erasure. If a
  backup/PITR restore is ever performed, re-apply any erasure/trim requests
  made after the snapshot before returning the database to service.
- **Escrowed PDFs**: 10-year archive readable only via break-glass IAM
  (bucket audit-logged); expires via `daysSinceCustomTime` lifecycle.
- **Free text**: `operations_log.message` (error payloads can embed
  emails) and `machine_reports.message` (self-disclosed details) persist
  until the 3-year trim; redact manually on request.
- **Saved persons as data subjects**: a saved person carries no e-mail,
  so the tools can't find one from their own request. Look them up by
  name across the `savedPersons` subcollections by hand (there is no index
  for it) and delete the matching docs; closed checkouts keep only an opaque `savedPersonId`, which
  resolves to nothing afterwards.
- **Dangling identifiers**: paths/UIDs in receipts and old references
  resolve to nothing after erasure (`resolveRef` falls back to the raw
  id).
- **Stats divergence**: admin-SDK edits to already-exported docs never
  reach BigQuery (export-once, ADR-0039). The exception is the sanctioned
  correction path (ADR-0042): cancelled visits and their replacements are
  flushed explicitly by the daily export (`visits.cancelled_at`), and
  erasure flushes them first if that pass has not run yet.
- **Outside our systems**: the Verein's bank records keep (date, amount,
  payer) for 10 years — the same join the PDF escrow defeats internally.
- **Re-identification**: BigQuery rows are pseudonymous, not anonymous; a
  break-glass archive read plus BQ access could re-link. Mitigations:
  write-only SA, audit logging, hour truncation, salt destruction as the
  kill switch.
