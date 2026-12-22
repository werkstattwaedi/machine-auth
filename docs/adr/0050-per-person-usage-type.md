# ADR-0050: Usage Type per Person, Saved Persons

**Status:** Accepted (amends the #570 usage-type design; resolves the companion cons of [ADR-0048](0048-family-membership-account-holders-only.md)). Amended 2026-10-18, issue #799: machine time switches the owner to Reguläre Nutzung only while every person is on Begleitung. Amended 2026-11-04 by [ADR-0053](0053-usage-groups-from-workspace.md): Freiwilligengruppe / Interne Nutzung are gated by Workspace group, and only Interne Nutzung stays alone-only

**Date:** 2026-10-16

**Applies to:** `shared/src/pricing.ts` (`deriveVisitUsageType`, `personUsageOptions`, `machineUsageBlocked`), `shared/src/checkout-summary.ts`, `shared/src/checkout-kind.ts` (`isPurchaseOnly`), `shared/src/same-day-fee.ts`, `functions/src/invoice/close_checkout_and_get_payment.ts`, `functions/src/session/handle_upload_usage.ts` (`ownerSwitchForMachineTime`), the bill/PDF/stats readers of `persons[]`, the check-in and check-out steps of the checkout wizard, the admin visit correction editor, and `users/{uid}/savedPersons`

## Context

A checkout had **one** `usageType`, chosen on the Check Out step. It
discounted every person's entry fee the same way and, for `materialbezug` /
`volunteering` / `intern`, machines and material too. Issue #605 (from the
workshop) asks for different types per person: an adult who only accompanies
a child should pay nothing while the child pays the child's fee. A single
visit-wide type cannot say that.

ADR-0048 removed login-less family members and the family quick-add chips, so
companions are retyped on every visit, and a companion returning the same day
pays the entry fee again — the same-day waiver (#268) keys on an account link
only the owner still has.

The top-level `usageType` also carried a second meaning: `materialbezug` on an
open checkout marked a **purchase-only** checkout (a badge, membership or
renewal the server bought on its own; CHK-9), which the kiosk and the bill
wording (#660) read as "no visit".

The design was agreed in a design session (mockup *Gespeicherte Personen &
Nutzungsart*, v10; screens in `.wq-capture/issue-605/`).

## Decision

**Each person has their own usage type, chosen on the check-in.**

- `checkouts.persons[].usageType` decides that person's entry fee. The Check
  Out step only shows a read-only summary, with one confirmation sentence per
  discounted person.
- *Nur Materialbezug* becomes **Begleitung / nur Materialbezug** — the same id
  (`materialbezug`), now also for someone who only accompanies.
- **Freiwilligengruppe / Interne Nutzung are owner-only**: only on the
  identified person's own line and only while they are alone on the visit;
  while one is chosen no further person can be added. They waive machines (and
  material) for the whole visit, so they cannot sit next to a paying person.
  The server refuses them anywhere else (`invalid-argument`) — until now only
  the app withheld them.
- **The visit's type is derived** on the server (`deriveVisitUsageType`): the
  owner's Freiwilligengruppe / Interne Nutzung; else Begleitung when every
  person has it; else Reguläre Nutzung. It is still written to
  `checkouts.usageType` and drives what the single type always drove for
  machines and material, the stats `usage_type`, and the intern / membership /
  badge guards.
- Machine usage while every person is on Begleitung is refused
  (`machineUsageBlocked`); Check Out shows the error and the person changes the
  type on the check-in.
- **Machine time switches the owner to Reguläre Nutzung.** When a terminal
  adds a machine session to an open checkout whose owner line is on
  Begleitung, the server moves that line to Reguläre Nutzung and re-derives
  the visit type (`ownerSwitchForMachineTime`, CHK-40): someone who ran a
  machine worked in the workshop. Owner-only types and the other persons stay
  as they are. *(Amended by #799: only while every person is on Begleitung —
  see the amendment below.)*

**Purchase-only is derived from the persons.** A checkout on which nobody
works in the workshop — every person on Begleitung / nur Materialbezug, i.e.
the derived `usageType === "materialbezug"` — is purchase-only (CHK-9,
`isPurchaseOnly`); anyone on another type makes it a visit. The server's
badge, membership and renewal checkouts put their buyer on Begleitung and are
purchase-only by that rule. "Besuch starten" (KIO-18) writes the persons as
entered and can't be pressed while every one of them is on Begleitung
(KIO-21) — nobody works in the workshop, so there is no visit to start and
"Material erfassen" is the default; the persons' types alone make the
checkout a visit. The check-in
keeps the derived type on the open checkout current, so it reads as a visit
or a purchase before the close. On the bill, the buyer of a purchase-only
checkout reads "Nur Materialbezug" rather than "Begleitung".

**Saved persons.** An identified person (signed in or by badge tap) can tick
"Für nächstes Mal speichern" on a typed-in companion. The companion's name and
user type — not the usage type — are saved on continuing, in
`users/{uid}/savedPersons/{id}`, never twice with the same name and type.
A namesake of a saved person who is on the visit already is not saved or linked;
they stay a line of their own.
"Person hinzufügen" then offers them as a menu, each with a way to remove it.
Saved persons belong to the account, whatever its membership, and are deleted
with it. A checkout line added from one carries its `savedPersonId` as a plain
link. An admin correction carries it over to the replacement, but only ids the
original checkout carried.

**A line has its own id while the visit is open** (#872). Several devices may
show the same open visit and change its persons; without an id they could only
guess who is who by name or position, which doubled or mixed up people. The
checkout app gives a line a random `lineId` when it is made and stores it with
the line. The same line is: the same `lineId`, else the same account, else the
same saved person — each of those is on a visit once. A line without an id
(from the server or an older app) is told by its whole content, only if that is
unambiguous, and gets its id with the next save. Two typed people of one name
have two ids and stay two; a line removed on one device is gone, even if
another was editing it. The close doesn't keep the id, and drops a line that
repeats an account together with its name instead of billing it as a guest.

**Same-day usage-fee waiver by person, on the opening day** (replaces the
#268 rule). A person pays no usage fee an earlier visit of the account already
covered that day:

- The owner is matched by account id, everyone else by **name + person type**
  — the name lowercased, trimmed, whitespace collapsed and its words sorted
  ("Anna Alpha" = " alpha  anna"), no diacritic folding. Saved or not makes no
  difference; `savedPersonId` takes no part.
- A person is waived in full when they are on another closed, non-cancelled
  visit of the same account (`userId`) **opened** (`created`, 03:00 boundary)
  on the same business day as this one, on a usage type whose fee multiplier
  is at least their type's now — they pay the difference to what they already
  paid today: a regular morning covers a regular or reduced afternoon; a
  morning on Begleitung or Hangenmoos AG (no fee) covers nothing, so a regular
  afternoon is charged in full; a reduced morning does not cover a regular
  afternoon (charged in full — KulturLegi then regular does not validly
  occur). A line whose type carries no fee is never marked. A purchase-only
  checkout (badge, membership, renewal) is no visit and counts for nothing.
  Guests (no account) are never waived.
- The opening day is the open checkout's `created`, "now" for a checkout
  created and closed at once, and the original's `created` for an admin
  correction. A correction skips the visit it replaces and counts only visits
  closed before it, so a later visit that was waived because of it cannot
  waive it back.
- The rule is one pure function in `@oww/shared` (`samedayPersonKey`,
  `sameDayCoveredPersons`). The server applies it on close
  (`markEntryFeeWaivedToday`, authoritative) and writes
  `persons[].entryFeeWaivedToday`, which the bill, PDF and stats keep
  reading; the Check Out page applies it to the owner's closed checkouts to
  show the same total before paying.

**Old documents are read, not migrated**: every fee reader uses
`person.usageType ?? checkout.usageType`. Writes have no such fallback: the close
and the admin correction refuse (`invalid-argument`) any person without a
usage type of their own, and take no visit-wide type from the client.

## Consequences

**Pros:**
- An accompanying parent pays nothing; the child pays the child's fee (#605).
- The usage type is decided where the people are entered, and the Check Out
  step becomes a summary to confirm.
- Companions are one click again, without putting them on a membership.
- A companion returning the same day no longer pays twice — saved or typed
  in again.
- The Check Out page shows the waiver before paying, from the same function
  the server bills with.
- Freiwilligengruppe / Interne Nutzung are refused by the server, not just
  hidden by the app.
- Purchase-only needs no field of its own: one derived type answers both
  "what does the visit cost" and "was it a visit".

**Cons:**
- Every reader of `persons[]` that prices the entry fee (bill trigger, PDF,
  stats, correction editor) has to know the per-person type and its fallback.
- Names are not unique: two different companions with the same name and
  person type on visits of one account the same day are taken for one person
  and only the first pays. A typo or a nickname ("Ann" vs "Anna") makes the
  same person pay twice.
- A checkout left open overnight belongs to the day it was opened, so its
  persons are not waived by — and do not waive — visits of the day it is
  closed on.
- A visit with an owner-only type cannot include anyone else; a volunteer
  bringing a child checks in twice.
- A group that only accompanies and buys material reads as a purchase, not a
  visit ("Danke für deinen Einkauf"), although they came in.

**Tradeoffs:**
- **A separate `checkouts.purchaseOnly` flag** (true on the server's
  purchase checkouts, false on every client-created one, cleared by "Besuch
  starten") — first shipped in this PR, then rejected: nobody working in the
  workshop means no visit is the honest reading; the flag left a purchase
  checkout whose owner switched to Reguläre Nutzung on the web stuck as a
  purchase (only the kiosk's "Besuch starten" cleared it), and turned print
  pickups into visits because the client created them.
- **Derive Reguläre Nutzung for an all-Begleitung visit** — rejected: it makes
  the derived type lie about what the visit costs.
- **Owner-only types next to other persons, waived only on the owner's line** —
  rejected: machines and material are not per person, so the visit would be
  waived for paying companions too.
- **Remember the last usage type per saved person** — rejected for now: the
  type is a per-visit declaration (KulturLegi, Begleitung) and should be chosen
  each time.
- **Key the same-day waiver on the saved person's id** (`saved:<id>`, the first
  version of this ADR) — replaced: a companion typed in again without ticking
  "speichern" paid twice, and the visitor can't tell the difference. Name +
  person type is good enough within one account and one day.
- **Waive whenever the person was on an earlier visit that day, whatever it
  charged** (the first version of this ADR) — replaced: Begleitung is free
  because the person did not use the workshop, Hangenmoos AG because the
  Hangenmoos AG sponsors its residents — different semantics the types don't
  carry explicitly, so a free morning saying nothing about a paid afternoon
  is the one consistent rule: the person pays the difference to what they
  already paid today.
- **Compare close instants instead of opening days** — rejected: a visit left
  open past 03:00 would land on the next day's waiver.

## Amendment (2026-10-18, issue #799): the owner switch needs an all-Begleitung visit

A parent brings their kid: the parent is on Begleitung, the kid on a paying
type, and the kid works the machines on the parent's badge — a kid has none.
The switch above moved the parent to Reguläre Nutzung, charging a usage fee
for someone who only accompanied; setting it back on the check-in worked, but
only after the last upload, and nobody knew to do it.

`ownerSwitchForMachineTime` now switches only while **every** person is on
Begleitung (`machineUsageBlocked`) — exactly the visit whose close would
otherwise be refused (CHK-8). With anyone on another type the owner keeps
Begleitung. Machine time and material are billed in full either way: that
person makes the derived visit type Reguläre Nutzung (CHK-29).

- **The terminal still can't tell who stood at the machine.** An adult who
  did work and declared Begleitung next to a paying companion now keeps it
  without effort (before, it took a manual change back). The Begleitung
  declaration on Check Out (CHK-30) is the safeguard; only that person's
  usage fee is at stake.
- **Machine time keeps the badge holder's price tier** — a member parent's
  machine time is billed at the member rate even when the kid did the work.
  Intended: the badge identifies the account, not the hands.
