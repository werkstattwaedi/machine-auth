# ADR-0057: Claude Proposes Records, Not Actions

**Status:** Proposed

**Date:** 2026-12-23

**Applies to:** issue #896. Fills in "Claude prepares changes; a person applies
them in the app" of [ADR-0055](0055-mcp-server-for-claude.md). Nothing is built.

## Context

Claude can read. Next it should prepare changes, first to the kiosk greetings.
More kinds of work will follow, and we don't know most of them yet. If each
needs its own tool, page and endpoint, we end up with a second admin app.

The admin app's server functions don't help as they are. Each is one action
("extend by n days", "add this person to the family"). Whatever nobody thought
of, such as setting an exact end date or turning a single membership into a
family one, has no function.

## Decision

**A change is a list of records as they should look afterwards.** There is one
tool, `propose_changes`, for every collection. It takes *create*, *update* and
*delete*, with the names and handles that `query_data` returns. What Claude can
read is described the same way as what it can propose.

**What we write per collection, once, is its rules, not its use cases:**

- which fields may be changed; everything else is refused by name;
- a check of the *result*: is this a valid greeting, is this a valid
  membership? It sees the whole batch, so "cancel this one and add the person
  to that family" works in one go;
- what has to be written along with it, such as the greetings' version.

The admin app's functions use the same check, so there is one set of rules.
Collections that are not opened this way can't be changed at all.

**One page of ours shows and applies every change.** It lists each record with
its real name and every changed field, before and after. It knows only the field
map, so a new collection needs no new page. A collection may add a preview: a
greeting is also shown as on the kiosk.

- *Anwenden* takes the signed-in person's own rights, checks everything again,
  and writes all of it or nothing.
- It refuses if one of the records has changed since the proposal.
- *Rückgängig* is the reverse change by the same path, for 30 days and as long as
  nobody has edited the records after it. What was sent or triggered in the
  meantime, such as a mail, isn't taken back.
- Claude gets back whether it was applied, never a name.

**Names and other hidden values are filled in on our side.** Claude can't set a
hidden field to a text. There are two ways:

- It leaves a blank, and the person types the value on our page.
- A page by Claude proposes the change itself, with `oww.propose(changes)`. A
  person can paste a list of names there; the page's script matches them with
  the people we have, and the proposal goes to our server, not to the chat. The
  script is not trusted: the list of changes and *Anwenden* stay ours, outside
  the frame.

**What is not a record stays an action.** Marking a bill as paid, correcting a
visit, sending a mail or creating an account with its sign-in does more than
change a record, and its result can't be checked by looking at it. Such a step
names an existing server function and stands in the same list, with the same page
and the same button. We add one when it is needed, and never open bills or
visits as records.

**Every applied change is in the audit log**, with the person who applied it and
the note that Claude prepared it, also for deletions. Memberships aren't audited
at all today, so that is added before they are opened.

**Order.** The mechanism with the greetings (texts, conditions, pictures,
settings); then memberships as the second collection, which shows whether the
model holds; then `oww.propose`; actions when a case needs one.

### What this covers for memberships

| Works as records | Needs an action | Not possible |
|---|---|---|
| create, cancel, end on any date | send an invoice or a mail | editing a bill or a payment |
| single ↔ family, add and remove people, change the owner | create an account for someone new | a rule we would have to break, such as two active memberships |
| switch renewal on or off, notes | | |
| any of these for many people at once | | |

## Consequences

**Pros:**
- A new use case on an open collection needs no code.
- A new collection costs its rules and a list of fields, in one place.
- The person sees every change in the same form, whatever it is.

**Cons:**
- Rules that today are spread over single functions have to be written as rules
  about a record. For memberships that is real work, and the more important part
  of it.
- Checking the result doesn't show the intention: "extended by a year" appears
  as a new date.
- A batch is limited by what one transaction can hold and a person can review.
  We start with 200 records.
- A change that is valid but wrong is only caught by the person who reads it.

**Tradeoffs:**
- **One tool per use case** — rejected. It is the cost we want to avoid.
- **A list of the existing admin functions, callable by name** — rejected as the
  main way. It is quick to build, but only covers what somebody foresaw, and
  each function shows its effect differently. It remains for real actions.
- **Free writes to any field** — rejected. The rules live in our functions, not
  in the database, so nothing would stop an invalid record.
- **Scripts by Claude that run on our server** — rejected. They would cover
  everything and could be reviewed by nobody but a developer.
