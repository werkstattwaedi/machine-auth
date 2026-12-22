# ADR-0055: An MCP Server Gives Claude Access by Account and Capability

**Status:** Proposed

**Date:** 2026-12-22

**Applies to:** issue #896. Nothing here is built yet. Touches, once built:
a new HTTPS function and Hosting target, the admin handlers behind the
grouped callables ([ADR-0028](0028-grouped-callable-dispatchers.md)),
`functions/src/audit/`, `functions/src/privacy/subject_data_map.ts`,
[`docs/data-protection.md`](../data-protection.md)

## Context

Admins want to do admin work by talking to Claude: ask which bills are
overdue, check and edit the catalog, reword the kiosk greetings. Today the
flexible questions need a script with direct database access, which only a
developer has. Every admin already has their own paid Claude plan, so AI
features inside the admin app would cost us API keys and per-call fees for
something they already own.

Four things shape the solution:

- **Not every admin is a developer.** Setup has to be "add this address and
  sign in", on any device.
- **Names must not end up in transcripts.** Admins may see member data, so
  this is not about hiding it from them. It is about where copies remain:
  what a tool returns is stored in the admin's own Claude account, outside
  our retention and erasure (ADR-0038).
- **Access will become finer.** We have admins and members today. Later
  there may be narrower rights, such as editing the catalog of one workshop.
- **The catalog has another source.** Categories, names and prices come from
  Mario's price-list workbook, and an import overwrites them.

## Decision

**One remote MCP server per environment, on its own domain.** It is a
function in `europe-west6` behind Firebase Hosting: `mcp.werkstattwaedi.ch`
for production and a separate domain for staging. The MCP endpoint, the
sign-in endpoints and the approval page share that domain, which keeps the
OAuth discovery documents away from the web apps' catch-all rewrites. The
server is stateless and calls our own server code; it never gives out raw
Firestore or SQL access.

**The person signs in and approves; Claude gets a limited token.** We run a
small OAuth authorization server for this one resource:

- Claude opens the approval page. The person signs in with their existing
  account and sees the app, the environment and what it may do.
- Only Claude's published client identities are accepted. There is no open
  client registration.
- Access tokens last 1 hour and are renewed with rotating refresh tokens.
  After 30 days the person approves again.
- Tokens are random values, stored only as hashes, and bound to the account,
  the client and the environment. A person can disconnect Claude at any time.
- Approving with admin rights requires a recent Google sign-in, checked on
  the server. An e-mail code is not enough, because access to a mailbox
  would then open the admin tools.

**Rights belong to the account, never to the token.** A tool names the
*capability* it needs, such as `catalog.read` or `bills.read`. It never asks
"is this an admin?". One function resolves an account to its capabilities,
and it runs on every call:

| Account | Capabilities today |
|---|---|
| `admin` role | all |
| anyone else | none, so the approval is refused |

The approved OAuth scopes (read, write) can only narrow this further. What a
call may do is the overlap of the two, so removing the admin role takes
effect on the next call.

**Ready for finer rights, without building them.** Three rules keep the way
open:

- A capability grant may later carry a limit, such as
  `catalog.write` for the workshop `holz`. The check therefore receives what
  the call touches, not only the capability's name. For a change it has to
  cover both the old and the new state, or an item could be moved into or
  out of a workshop the person has no rights in.
- The server passes the real account to the existing handlers and never
  invents an `admin` claim for them. Those handlers check that claim today.
  A narrower role therefore needs its handlers moved to the capability check
  first; until then they refuse, which is the safe failure.
- Tools for members, limited to their own data, would be further
  capabilities on the same server, not a second server.

Where finer roles are stored, how they are assigned and how the web apps and
Firestore rules follow them is a later decision.

**Queries return approved fields only.** A general read tool covers the
questions scripts answer today, with these limits:

- Each collection has a list of fields that may be returned. A field that is
  not listed is not returned, so new fields stay hidden until someone decides.
- Names, e-mail addresses, phone numbers, postal addresses, badge ids and
  free text about people are never listed. The same list applies to filters
  and sorting, which could otherwise reveal a hidden value.
- A person appears as an account id with a link to the admin app, where the
  name is shown. Claude can still count and group by person.
- Results are limited in size, to protect the transcript and the Firestore
  read budget.
- Derived values come from shared code. "Overdue" must mean the same here as
  in the admin app, so that rule moves to `@oww/shared` first.

**Changes go through preview, apply and undo.** A write tool first stores the
proposed change and returns the before and after. Applying takes that stored
change by its id, refuses if the data has changed since, and runs through the
same validation as the admin app. A batch can be undone as long as nobody has
edited the items after it. The audit log shows the person and that the change
came through Claude. Deletions record no actor today; that is fixed before
any tool can delete.

**The catalog has one source at a time.** While the workbook import is in
use, Claude may read and check the catalog, but production offers no edits to
fields the import owns. If chat editing proves itself on staging, we switch
once: the database becomes the source, the import is turned off and Excel
becomes an export. That switch gets its own decision.

**Rollout.** Staging first, with sign-in, a catalog query and overdue bills.
Production starts read-only. Know-how such as the picture style and the copy
rules goes into a Claude skill, which grants no access.

## Consequences

**Pros:**
- An admin sets it up once with an address and a sign-in; there is nothing to
  install and no AI cost on our side.
- Questions that needed a developer and a script become a conversation.
- A tool written today keeps working when roles become finer, because it
  already names what it needs.
- Validation and the audit trail stay in one place, whichever way a change
  arrives.

**Cons:**
- We own security-critical sign-in code. It needs a security review before
  production.
- It is a new public entry point to admin operations.
- Names stay out of tool results, but not out of what an admin types. Account
  ids and bill numbers are still personal data in the admin's Claude account;
  `docs/data-protection.md` has to cover this before production.
- Text stored in our data could try to steer Claude. Stored previews limit
  what a misled Claude can change, but it could also call the apply tool
  itself. The human check there is Claude's own tool confirmation, which the
  person can switch off.
- The field lists need upkeep, and a missing field looks like missing data
  until it is added.
- If Anthropic changes its client identities, sign-in stops until we follow.

**The staging prototype has to prove:**
- claude.ai and Claude Code both connect and renew their tokens, also after a
  cold start.
- Removing the admin role blocks the next call, and a staging token is
  refused in production.
- An approval link sent to another person does not connect the sender's
  Claude to that person's account. If it does, this sign-in design does not
  go to production.

**Tradeoffs:**
- **AI features in the admin app** — rejected. They need an API key and
  per-call cost, and each task would need its own screen.
- **A local MCP server** — rejected. Every admin would have to install and
  update it, and it does not work on a phone.
- **A shared API key** — rejected. The audit log could not tell who made a
  change, and one person's access could not be withdrawn alone.
- **Google as the authorization server** — rejected. It offers no client
  registration that Claude can use, so each admin would enter a client
  secret, and its tokens know nothing of our accounts and roles.
- **A hosted sign-in provider** — the fallback if the review or the prototype
  speaks against our own. It is one more company processing account data and
  one more dependency for signing in.
- **Hosting it on the admin app's domain** — rejected. It ties a server that
  may later serve members to the admin app.
- **Statistics-style totals only** — rejected. It would hide even bill numbers
  from people who work with them daily. For long-term trends, the
  pseudonymized BigQuery statistics (ADR-0039) remain the better source.
- **Building roles now** — rejected. Nobody needs a narrower role yet, and its
  shape depends on the first real case.
