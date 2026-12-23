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
- one function that judges a change, below;
- what has to be written along with it, such as the greetings' version.

The admin app's functions use the same rules, so there is one set of them.
Collections that are not opened this way can't be changed at all.

**The judging function sees before and after, and answers two questions.** The
result alone is not enough: "active" is a valid status, but going there from
"cancelled" undoes somebody's decision. It gets the whole batch, so "cancel this
one and add the person to that family" works in one go.

1. *Is it allowed?* Each rule is about the record, the step from before to
   after, or other records. What no rule allows is refused: a field that isn't
   listed, a status step that isn't listed.
2. *What does it do?* It returns the consequences as sentences, from a fixed
   set, computed from the data. They are what the fields don't show: who loses
   the member price from when, whether and when an invoice goes out. A
   consequence that is easy to miss is marked and stands on top.

| Example (membership) | Answer |
|---|---|
| second active membership for a person | refused |
| two people in a single membership | refused |
| cancelled → active | allowed, marked: takes back a cancellation |
| later end date | allowed: extended without an invoice; the renewal invoice goes out 30 days before the new date |
| end date less than 28 days away, renewal on | allowed, marked: no renewal invoice is sent any more, because the daily job only looks 28 to 30 days ahead |
| end date in the past | refused: use the status, or it would change by itself overnight |
| person removed from a family | allowed: pays the normal price from now on |

- `describe_data` tells Claude which fields can be changed, taken from the same
  definition the check uses. The rules it learns by proposing: it gets the
  refusals and consequences back at once, without names, and can correct itself
  before anyone opens the page.
- The person sees the same sentences on our page, with names, above the fields.
  They are ours; Claude's own explanation is shown as Claude's.
- They are computed again on *Anwenden*. If they differ from what was shown, the
  page shows the new ones and asks again.

**Nothing describes the code; the code itself is asked.** A list of rules beside
the functions and jobs would soon be out of date. So there is no list:

- *Allowed:* every write to an open collection goes through the one judging
  function, also those of the admin app, the member's own pages and the daily
  jobs. A rule that is wrong or missing an allowed step makes that function
  fail in its own tests, not only for Claude.
- *Consequences:* what the system will do with a record is decided in one small
  function without side effects, such as "this membership gets its renewal
  invoice on 3 March" or "these people get the member price". The daily job and
  the price calculation use that function to act. The page calls the same one
  for before and after and shows the difference. When the job changes, so does
  what the page says.
- *New code can't go around it:* only the collection's own module may read or
  write it directly; the rest of the code asks the module. A test in CI fails
  on a direct access elsewhere.
- A job that finds its records with a query decides partly in that query. A test
  lets the real job run day by day over many made-up records and compares what
  it did with what the function had said.

For greetings this is already so: the kiosk, the editor and the server share the
rules and the choice of a greeting. For memberships it means restructuring the
existing code first, without changing what it does.

**A change may span collections; it is judged as one.** The rules and the
functions that decide consequences don't read the database directly but a *view*:
the database with the whole batch already laid over it. A new picture and the
greeting that uses it, or a person and their membership, fit in one batch, in any
order, and a new record can be referred to before it has an id.

- *Each rule belongs to one collection*, the one whose record would be wrong: "my
  picture exists" belongs to the greeting, not to the picture. A module asks
  another one through the view and doesn't repeat its rules.
- *Which records are looked at:* the changed ones, those they point to, and those
  that point to them. The field map already knows every reference, so nobody
  keeps a list of dependencies. Deleting a picture therefore checks the
  greetings that use it, and changing a membership shows what it means for each
  person in it.
- That is one step. If a module needs a wider look, it names those records
  itself. This is the part that can be forgotten; the day-by-day test is what
  finds it.
- *Copies are never changed by hand.* `users.activeMembership` is a copy of what
  the memberships say. The membership module computes it, in the view and in the
  same transaction as the change, instead of a trigger a moment later.
- Every touched collection needs its own right. One refusal stops the batch.
- All or nothing holds for records. An action, such as a mail, can't be taken
  back, so actions run after the records are written, and the page shows for each
  whether it worked.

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
settings), which already span three collections; then memberships as the second collection, which shows whether the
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
- The person sees every change in the same form, with what it leads to.

**Cons:**
- Opening a collection means restructuring the code around it. For memberships
  that is real work, and the more important part of it.
- New behaviour inside the collection's own module can still be written past the
  shared function. That is one place to look at in a review, not the whole code.
  The before and after of each field is always shown.
- A batch is limited by what one transaction can hold and a person can review.
  We start with 200 records.
- A change that is valid but wrong is only caught by the person who reads it.

**Tradeoffs:**
- **One tool per use case** — rejected. It is the cost we want to avoid.
- **A list of the existing admin functions, callable by name** — rejected as the
  main way. It is quick to build, but only covers what somebody foresaw, and
  each function shows its effect differently. It remains for real actions.
- **A written list of rules and consequences** — rejected. It is quicker to start
  with, but nothing notices when a job changes and the list doesn't.
- **Free writes to any field** — rejected. The rules live in our functions, not
  in the database, so nothing would stop an invalid record.
- **Scripts by Claude that run on our server** — rejected. They would cover
  everything and could be reviewed by nobody but a developer.
