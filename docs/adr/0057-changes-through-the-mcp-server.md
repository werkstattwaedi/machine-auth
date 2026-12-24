# ADR-0057: Claude Proposes Changes from a Set of Operations

**Status:** Accepted

**Date:** 2026-12-23

**Applies to:** issue #896. Fills in "Claude prepares changes; a person applies
them in the app" of [ADR-0055](0055-mcp-server-for-claude.md). Code:
`functions/src/mcp/change/`.

## Context

Claude can read. Next it prepares changes: greetings first, then memberships,
permissions and badges, the inventory, and corrections of visits and bills. We
want neither an endpoint per use case nor a general editor for records, whose
rules and consequences nobody could describe completely.

## Decision

**A few broad operations per area, one way to propose, apply and undo them.**

- An operation *sets* things, such as `set_greeting` with any of its fields. A
  field that is left out stays as it is. That covers most wishes nobody listed
  beforehand, while the rules stay in one function per operation.
- Claude calls one tool, `propose_changes`, with a title and a list of
  operations. `describe_changes` gives it the operations of an area.
- Nothing is changed by that. A person opens our page, sees every record before
  and after, unticks what they don't want, and presses «Anwenden». Their own
  rights count at that moment. No MCP tool can apply a change.

**Each operation is one function, `plan`.** It reads, checks, and says what to
write and what that leads to. The preview runs it and throws the writes away;
«Anwenden» runs it again and keeps them. So there is no second description of the
rules that could go out of date, and what the page showed is what happens.

- Plans see the operations before them, already laid over the database. A
  greeting can use the picture that the same change adds (`as` / `new`).
- What it leads to is worked out once all operations are planned, so it describes
  the outcome of the whole change.
- Consequences that come later, such as an invoice, are sentences the plan
  returns. Where a daily job decides, the plan asks the job's own code.
- Claude gets the refusals and consequences back with handles instead of names,
  per operation, and corrects itself. It learns the rules by proposing.
- If a plan gives another result on «Anwenden» than the page showed, nothing is
  written; the page shows the new result and the person decides again.
- What must hold for a whole area after any change is checked once per area, also
  on undo.

**The fields may change with any deploy.** Claude's three tools stay the same;
the operations and their fields come from `describe_changes`, which it reads in
every chat. So no version has to be kept alive. A change that was prepared before
its fields changed can't be applied any more and has to be prepared again; undo
doesn't need them. [`docs/mcp-changes.md`](../mcp-changes.md) is generated from the
code and a test keeps it current, so that a review sees every change of the schema.

**What there is so far:**

| Area | Operations |
|---|---|
| Greetings | `set_greeting`, `remove_greeting`, `set_greeting_picture`, `remove_greeting_picture`, `set_greeting_settings` |
| Memberships | `set_membership` (create, end, extend, renewal, owner, type, people) |
| Permissions | `set_permission`, `remove_permission`, `set_person_permissions`, `set_machine` (what it requires) |
| Badges | `set_badge` (block, unblock) |
| Inventory | `replace_catalog` (a workshop or category as a whole), `set_catalog_item`, `remove_catalog_item`, `set_price_list`, `remove_price_list` |
| Visits | `set_visit` (an open one: lines, cancel), `correct_visit` (one with a bill: lines, people, tip, cancel) |
| Bills | `set_bill_payment`, `send_bill`, `cancel_renewal` |

Left out on purpose: taking a machine out of service, because nothing outside the
admin app respects it yet; registering a badge, which takes the badge itself; and
roles, usage groups and e-mail addresses, on which access itself depends.

**The inventory takes finished data, not modifications.** Prices are worked out
in a spreadsheet, however its author likes, and stay there. What comes to us is
the result: every article of a workshop with its prices. We work out what is new,
changed or no longer there. The same data can come from Claude (`replace_catalog`)
or as a CSV file in the admin app under Inventar → Import. Both run the same
operation, so they check and show the same. The upload has no «Rückgängig»: the
file from before does it.

- An article that is missing in the data is switched off, never deleted: visits
  refer to it. For the same reason a file with any mistake changes nothing.
- Machine time, services, membership and badge are not part of such a list. The
  code refers to them; only their prices and descriptions can be changed.
- A code is never given to another article. It is on the printed labels.
- A single article can be changed as well. If it is on the spreadsheet, the next
  upload wins, and the page says so.

**A visit with a bill is corrected exactly as in the admin app**
([ADR-0042](0042-bill-cancellation-and-revisions.md)): `correct_visit` runs the
same code, only that it writes into the plan. So the page can show the new amount
and what happens to a Sammelrechnung before anybody applies it. Its reason, which
the person reads in the mail, is one of a fixed list, because a text by Claude
would go out in our name. Not possible here, only in the admin app: a price that is
not the catalog's, another person on the visit, and bills that are paid or hold a
membership or a badge, which the admin app refuses, too.

**All ticked operations are applied in one transaction, or none.** One that
builds on an unticked one is left out with it.

**«Rückgängig» for 30 days.** The values from before are kept with the change.
Undo compares only the fields the change wrote and refuses if one of them has
been edited since.

**A change knows everyone it is about.** Erasing a person deletes it, and with it
the possibility to undo it.

**The proposal is stored with real references, not handles,** and disappears with
its query session. An applied one outlives the session and the connection. The
audit log gets an entry of its own, with who applied it and who had it prepared.

**A mail or a PDF is a step after the change.** A plan registers it with
`ctx.after`; it runs once, when the records are stored, by calling the existing
server function. If it fails, the change stays, and the page and Claude's tool say
what is missing. One change sends at most 20 mails, since the person waits for them.

**What has left the house can't be undone.** An operation that sends a mail or
numbers a bill is marked `undo: false`. The page says so before «Anwenden», and a
change with one such operation has no «Rückgängig» at all.

**Names and other hidden values** never come from Claude. Where an operation needs
one, it leaves a blank that the person fills in on our page.

## Consequences

**Pros:**
- One page, one button, one undo for everything. A new operation needs no new
  page and no new endpoint.
- The rules are ordinary code with ordinary tests.
- A person sees consequences, not only fields.

**Cons:**
- What no operation covers is not possible until somebody adds one.
- An operation repeats some of what an admin handler does. Both use the same
  validation; where they don't, they can drift apart.
- A change is limited by what one transaction and one document can hold (100
  operations, 800 KB). More has to be split.

**Tradeoffs:**
- **Free changes to records of any collection, judged by a set of rules** —
  rejected after a draft of it. It needs every rule and every consequence of a
  collection up front, and moves all code around it, before the first greeting
  can be changed.
- **One tool per use case** — rejected: a page and an undo each.
- **Letting Claude apply after its app asked the person** — rejected: that
  question can't show names, and a click on "always allow" would end it.
