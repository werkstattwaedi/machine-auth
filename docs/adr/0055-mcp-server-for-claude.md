# ADR-0055: An MCP Server Gives Claude Access by Account and Capability

**Status:** Accepted

**Date:** 2026-12-22

**Applies to:** issue #896. Built so far is the read-only part: sign-in,
connected apps, queries, "the person fills in names", and pages written by
Claude with their sandbox and the selection sent back
(`functions/src/mcp/`, `shared/src/mcp.ts`, the web app `web/apps/mcp/`,
Hosting target `mcp`, `functions/src/privacy/subject_data_map.ts`,
[`docs/data-protection.md`](../data-protection.md)). It is off until
`web.mcpOrigin` is set, and the staging checks below are still open. Not built:
proposing, applying and undoing changes, which will touch the admin handlers
behind the grouped callables ([ADR-0028](0028-grouped-callable-dispatchers.md))
and `functions/src/audit/`.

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
for production and a separate domain for staging. The server is
stateless and calls our own server code; it never gives out raw Firestore or
SQL access.

**The same address holds a small web app of its own.** It has the sign-in,
the approval, the connected apps, the page where a person fills in a name,
the pages Claude creates and later *Apply*. The MCP endpoint, the OAuth
endpoints and the discovery documents are fixed paths on that address;
everything else is the app.

- Pages written by Claude and the admin app's session never share an origin.
  This app's own session belongs to the same account, though: what keeps
  Claude's HTML away from that one is the sandbox below.
- It is Google-only from the start, checked on the server for every call and
  not only for the approval. It doesn't have to wait for the admin app.
- It has its own dependencies and could later serve members, who have no
  access to the admin app.

**The person signs in and approves; Claude gets a limited token.** We run a
small OAuth authorization server for this one resource:

- Claude opens the approval page. The person signs in with their existing
  account and sees the app, the environment and what it may do.
- Only the published client identities of claude.ai and Claude Code are
  accepted; there is no open client registration. This limits where a token
  can be sent, not who holds it: any local program can pose as Claude Code.
  The page therefore shows the redirect host, warns when it is the person's
  own computer, and says to approve only what they started themselves.
- Every new approval sends the account a mail, and the app lists the
  connected apps, where each can be disconnected.
- Access tokens last 1 hour and are renewed with rotating refresh tokens.
  After 30 days the person approves again.
- Tokens are random values, stored only as hashes, and bound to the account,
  the client and the environment. A person can disconnect Claude at any time.
- Approving with admin rights requires a recent Google sign-in, checked on
  the server, with the Google address equal to `users.email`. Otherwise
  someone with only the mailbox could sign in by e-mail code and link a
  Google account of their own. This only helps for an address that Google
  hosts (Gmail or Workspace): for any other, whoever reads the mailbox can
  open a Google account with that very address and pass the check.
- The admin app itself still accepts e-mail codes; making it Google-only is a
  separate follow-up (#905).

**Rights belong to the account, never to the token.** A tool names the
*capability* it needs, such as `catalog.read` or `bills.read`. It never asks
"is this an admin?". One function resolves an account to its capabilities,
and it runs on every call. It reads `users.roles`, because the `admin` claim
is a copy that can lag behind:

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

**Queries use the Firestore schema; what must not be read is encrypted in
place.** A general read tool covers the questions scripts answer today. The aim
is that no name or contact data can be read in a chat transcript. It is not
anonymity: amounts and dates can still point to a person. The tool is new server
code, because the admin app reads Firestore directly (ADR-0023); its field map
is the gate.

- Collections and fields have their Firestore names (`users`,
  `checkouts/items`, `billRef`). A second set of names would be a second schema
  to maintain, and names would collide or drift apart.
- The map gives every field one of three treatments. *Plain*: amounts, dates,
  statuses, catalog text. *Hidden*: names, contact data and free text, which
  come back encrypted. *Left out*: never leaves the server in any form. A
  field the map doesn't know is left out, too, and a test compares the map with
  `firestore/schema.jsonc`, so every new field needs a decision. An empty value
  stays visibly empty.
- What we compute is under `_synthetic`, so it can't be mistaken for a stored
  field: a bill's printed number and status, or whether a permission holds now.
- Record ids are encrypted where they stand, each for itself: a document is
  `users/7k2f…`, a line of a visit `checkouts/9x4c…/items/3b8d…`. We call such a
  path a *handle*. A hidden value is `hidden_5m1q…`, the value itself,
  encrypted and padded so that its length says little.
- All of it belongs to a *query session*, which has one random key. The server
  stores that key and no table of what it encrypted.
- The encryption is deterministic and authenticated (AES-SIV, from a
  maintained library). The same id or value looks the same within a session, so
  Claude can count and group by it, and see that two people share an address.
  Anything altered or invented is refused. Another session has another key.
- Follow-up queries accept a handle where an id would go ("the bills of
  `users/7k2f…`"). Claude can't sort, search or filter by hidden fields; the
  person can, as below.
- A query session belongs to the account that started it and is separate from
  the 30-day approval. Its key is deleted 7 days after the start, or as soon
  as the connection it was started from ends: a session that outlived it
  could no longer be ended by hand. From then on nobody can decrypt what
  is left in a transcript. An older chat starts a new session and repeats the
  query.
- Results are limited in size, to protect the transcript and the Firestore
  read budget.
- Derived values come from shared code. "Overdue" must mean the same here as
  in the admin app, so that rule moves to `@oww/shared` first.

**The person fills in names on our page.** For "what does this person still
owe?", Claude prepares the query with a blank and gets a link. On our page
the person picks who is meant and sees the result with real names. Claude
gets the same result with handles.

- The link carries only the id of the stored query, and only the account that
  started it can fill it in.
- Claude opens the link through MCP's URL elicitation, made for input that
  must not pass through the client. Where that is missing or times out, the
  tool returns a plain link and Claude fetches the result once the person
  says they are done.
- This is a separate page, not a panel inside Claude. Panels (MCP Apps) don't
  exist in Claude Code, and their tool calls run through Claude's servers. A
  panel can come later as a convenience, as long as no name passes through it.

**Claude writes the page, our server fills in the data.** For a report or a
chart, Claude saves a *page*: HTML with styles and scripts, plus the queries
the page needs. The tool returns a link. When a person opens it, the server
runs those queries with that person's rights and hands the page the current
rows, with real names.

- Claude never copies numbers into the page by hand, so they are right and
  current. No tool returns what the page shows.
- The page requires sign-in and checks the viewer's own capabilities. The link
  alone shows nothing. It expires with its session.
- It is our page and not a Claude artifact, because an artifact is stored with
  Anthropic and the names would be too.
- Where the app supports MCP Apps, a small card under the tool call
  opens the page and tells Claude to go on with the selection. It holds no
  name and needs no sign-in; other apps show the link as before.

**That HTML runs in a sandbox.** It is a frame without an origin of its own,
so it can't reach our session, our app or our server. A content security
policy blocks the requests a page can make, and the app around it stops the
frame from navigating away. Neither covers everything: what they leave open is
below. Scripts and styles are inline; outside libraries are blocked.
We can offer a chart library of our own later.

- Data goes in through a small bridge. A person arrives as a name and a handle.
- Only handles that are in the page's own data come out, for "these three are
  selected". The person sends a selection to Claude with a button of ours
  outside the frame. Free text can't come out: this is where a name could slip
  into a transcript by accident. The server sorts the handles, so their order
  says nothing; a script written for it could still encode a text in *which*
  records it selects.
- Only the scripts Claude wrote run, by a nonce given to them before any data
  is added. Names and reports are typed in by members, some by strangers. One
  of them can be HTML with code in it, and Claude's script may put it on the
  page as HTML, which is a common habit.
- A click on a link leads nowhere, except to a place on the same page. The
  sandbox doesn't stop one that opens a new tab.
- Around the frame, our app says that Claude made the page, when the data was
  read and what the queries read, in words written by the server.
- **Accepted risk:** a script could still send data out over WebRTC, which the
  policy doesn't stop in Chromium (tested 2026-12-22). Our own code switches it
  off before Claude's script starts. It blocks every way we know, which is a
  hurdle and no guarantee. It would take text that misleads Claude into writing
  a script for exactly this gap, and an admin who opens the page. What we guard
  against is names reaching a transcript or another server by accident or
  through text in our data, not a Claude that sets out to steal them.

**Claude prepares changes; a person applies them in the app.** A write tool
only stores a proposed change and returns a link. No MCP tool can apply one.

- Claude may write a page that presents the change, such as the new greetings
  as the kiosk would show them. It runs in the sandbox like any other page.
- The number of changes, the list with before and after, and the *Apply*
  button are ours and sit outside the frame. A page by Claude could say
  something else than what would be applied, even by an honest mistake.
- Applying needs the signed-in person's own right to make the change, checked
  at that moment. It is refused if the data has changed since the proposal,
  and it runs through the same validation as the admin app.
- One click applies the whole batch. The batch can be undone on the same page
  as long as nobody has edited the items after it.
- The audit log shows the person who applied it and that Claude prepared it.
  Deletions record no actor today; that is fixed before a proposal can
  contain one.
- A proposal stores real references, not handles: undo has to work after the
  session's key is gone.
- A proposal nobody applied expires with its query session. An applied one
  keeps what undo needs for 30 days.

**The catalog has one source at a time.** While the workbook import is in
use, Claude may read and check the catalog, but production offers no edits to
fields the import owns. If chat editing proves itself on staging, we switch
once: the database becomes the source, the import is turned off and Excel
becomes an export. That switch gets its own decision.

**Every tool call leaves a line in the log.** It says which account called
which tool, on which collections, how many rows came back and how it ended,
so we can answer who read what if a token is ever misused. It never holds a
parameter or a value. The log is Cloud Logging, not a collection of ours.

**The request limit counts per account.** Everyone on claude.ai arrives from
the same few addresses, so a limit per address would let one admin slow down
the others. On `/mcp` the address only has a wide limit against floods; the
sign-in endpoints keep the narrow one.

**Rollout.** Staging first, with sign-in, a catalog query, and overdue bills
with a page. Production starts read-only. Know-how such as the picture style and the copy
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
- It is a third web app to build, test and deploy, with a sign-in of its own.
- Pages by Claude can look wrong or mislead. Only what stands around the
  frame is ours.
- An admin can still type a name into the chat. Tool results are pseudonymous
  and land in the admin's own Claude account; `docs/data-protection.md` has to
  cover this before production.
- Query sessions and pages are more server state to store, expire and enter
  in the subject-data map.
- Seeing names takes a click out of the chat.
- Handles are around 60 characters long, which makes large results bulkier.
  Hidden values are at least as long, so a hidden field only comes when asked
  for. Hidden parts of a shown field come with it.
- Names do enter transcripts, encrypted. Whoever got both a transcript and the
  session's key, within its 7 days or from a backup, could read them.
- A hidden value on a page is the one Claude got, unless the page's own query
  reads it. The name of a record is always the current one. So after an erasure
  such a page still shows the value until its session ends, at most 7 days. We
  accept that: without decrypting every page, nobody can tell whose value it is.
- Text stored in our data could try to steer Claude into proposing a wrong
  change. It can't apply one, but a person who clicks without reading can.
- Every batch of changes takes a click outside the chat.
- The field map needs upkeep: a field is missing for Claude until someone adds
  it, and a renamed Firestore field also changes what stored pages may ask for.
- If Anthropic changes its client identities, sign-in stops until we follow.

**Decided before production:**
- Whether a second gap in the sandbox is accepted like WebRTC. No policy stops
  `<link>` hints in Chromium (tested 2026-12-23): `prerender` sends a whole
  request with any address, and `preconnect` and `dns-prefetch` give away a
  host name, each of which can contain a person's name. This one is easy to
  use: one element is enough. Such elements are therefore taken out of Claude's
  HTML, and our code keeps its scripts from making one in every way we know.
  As with WebRTC, a script written to get around that may find another way.

**Checked on staging before production:**
- claude.ai and Claude Code both connect and renew their tokens, also after a
  cold start.
- Every admin's `users.email` is hosted by Google, or we have decided how to
  protect the others.
- Google's sign-in window works under the app's content security policy.
- An admin without a linked Google sign-in is sent to the admin app, can link
  it there, and then signs in.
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
- **Using the admin app for these pages** — rejected. It would save an app, but
  put HTML by Claude next to the admin session, and members could never use it.
- **Structured blocks instead of HTML** (heading, text, list, table) — built
  first, then replaced. They are safe but allow no charts, and Claude copied
  the numbers by hand.
- **Names only on pages without scripts** — rejected. It closes the WebRTC gap,
  but rules out interactive pages with names for a risk we accept.
- **Permanent ids with a link to the admin app** — rejected. A list would need
  one click per name, and the ids would stay usable for good.
- **A personal key pasted into Claude instead of OAuth** — rejected. It is less
  to build and rules out forged approval links, but it means handling a
  secret and re-adding the connector for every new key. We need OAuth anyway
  once more people connect.
- **Applying from the chat** — rejected. Claude could then apply its own
  proposal, and the only human check would be Claude's tool confirmation,
  which the person can switch off.
- **Names of our own for collections and fields** (`people`, `visits`) — built
  first, then replaced. They read well, but were a second schema beside the real
  one: "status" of a bill was computed and "status" of a visit stored, and
  nothing showed which.
- **Encrypting only a reference to a hidden value** — built first, then
  replaced. No name entered a transcript even encrypted, but Claude couldn't
  tell whether two values are equal, and an unknown field showed up as a handle
  that says it exists.
- **Real document ids** — rejected. They would stay valid for good, in every
  transcript, and could be matched between chats.
- **Hashed handles** — rejected. A hash can't be turned back into a record, so
  the server would also have to store a table of every handle.
- **One key for all sessions** — rejected. Handles would be the same in every
  transcript, and no session's handles could expire on their own.
- **Statistics-style totals only** — rejected. It could not answer which
  bills are overdue, or whose. For long-term trends, the
  pseudonymized BigQuery statistics (ADR-0039) remain the better source.
- **Building roles now** — rejected. Nobody needs a narrower role yet, and its
  shape depends on the first real case.
