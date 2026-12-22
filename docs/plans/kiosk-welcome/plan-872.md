<!-- claude-workqueue-plan -->
## Implementation plan (from design session)

### Understanding
A badge tap at the kiosk starts a visit after 5 s (KIO-10). People who don't expect it — above all a new badge tapped right after buying it — end up with a visit they didn't mean and can't undo; an empty visit costs the full usage fee. The board wants to keep the walk-by start, make it obvious what is happening, and add a way out. Design settled with the product owner on 2026-11-26 (mockup: https://claude.ai/artifact/DtfRKEazi2zWZhNk1jaRdc).

### Design

**1. Greeting screen (kiosk, badge tap only, no open checkout).** Replaces landing on the check-in with the filling button.
- Layout «Werkbank» (decided 2026-12-21): a wall in the greeting's tint over the upper two thirds of the screen, a white surface below it. On the wall, left, the greeting `"Hoi {Vorname}!"` with one line under it; right, the illustration, standing on the edge between wall and surface. The footer sits on the white. Layout prototype: https://claude.ai/artifact/P8WNLhG6arSjjZo9YJid4R. No stepper, **no name / usage type / price** (that's what the Besuch step is for).
- Transition «Schnell wachsen» (decided 2026-12-21; playable: https://claude.ai/artifact/TzTMCZk5U8jKC2dKnzeyo9): the start screen's badge field turns teal while the tap is verified, then grows into the wall in about 0.3 s, greeting and illustration arriving with it; the logo stays in place. When the visit starts, or is cancelled, the wall shrinks back into the badge field in about 0.4 s with everything on it, uncovering the start screen; only then is the page replaced, unnoticed. "Zu meinem Besuch" slides the white surface up over the wall into the Besuch step. A second badge during the countdown (KIO-6) takes the wall all the way back into the badge field, which turns teal and reads the new badge as on a first tap, with a line saying whose visit was started; the next greeting grows out of it (2026-12-22). An unregistered badge grows no wall: the field returns to its idle look and today's «Neuer Badge erkannt» dialog opens (KIO-13).

- Footer: no hint text — the filling button is the only sign of the countdown, as today (decided 2026-12-21: no UI explanations). Right `Zu meinem Besuch →` (outline, → the Besuch step with the countdown gone) and `✓ Besuch starten` (primary, fills and presses itself).
- Countdown: **8 s** with fewer than 5 earlier days in the workshop, plus the box `So funktioniert's: Beim Reinkommen badgen startet deinen Besuch. Beim Gehen nochmals badgen, dann Material erfassen und bezahlen.`; **5 s** otherwise. "Days in the workshop" = days before today on which the person is on a checkout of their own account (any usage type, purchase-only included, cancelled not), each day once. Days as a further person on someone else's checkout don't count (not linked to an account, CHK-11).
- A click or a key press anywhere, or a dialog, stops the countdown (the kiosk is a regular computer with mouse and keyboard for now, no touchscreen; a touch counts the same should one come). The button just stops filling — no hint text. It does not restart for that tap (KIO-11, KIO-17).
- "Besuch starten" starts the visit with exactly what the check-in would be prefilled with today and resets the kiosk with the existing toast `Besuch von {Vorname} gestartet. Viel Spass in der Werkstatt!` (KIO-9, KIO-16).
- **One framework for everything on this screen** (decided 2026-12-21). Every greeting, the first-badge screen and the membership celebration included, is a **rule** in Firestore: *when* it applies (conditions), how it *ranks*, which *layout* it uses, which *picture*, and one or more *texts*. Admins edit all of it (section 5). Of the active rules whose conditions all match, the highest rank wins; the pick among the texts of those rules is a hash of (user, text) walked by presence day, so a greeting is stable for a day and doesn't repeat on consecutive days. Texts are Swiss German, first name only, nothing judgemental.
- **Conditions** are a fixed vocabulary in code; a rule combines any of them, all must match: situation (first badge / new badge / new membership), day number in the workshop (list), time of day, weekday, date (fixed day, range within a year, or "second Saturday in June"), weather, most visited workshop. A new combination or a new date needs no build; a new *kind* of condition does. The catalog's `when` objects are nearly this already; the seed script maps the rest (`event` → situation, `worldDay` → its date, `milestone` → day number).
- **Layouts** are templates in code with named slots; the rule picks one and the editor shows a field per slot:

  | Layout | Slots | Used by the seed for |
  |---|---|---|
  | Standard | title, line, picture | everyday, workshops, world days, weather |
  | Wimpel | as Standard, with a pennant chain across the wall | badge, membership, milestone |
  | Erklärung | title, line, picture, three tiles (heading + text) | first badge |

  All share the Werkbank wall, the tint, the footer and the transition. A new layout is a code change.
- **What the content can't change:** the buttons and the countdown follow the situation, in code, so no edit can bring back the unwanted start. **First badge** = the first greeting screen of a badge (earlier badges and machine-terminal taps don't count) for a person with no earlier day in the workshop: no countdown, buttons `Nur ausprobiert` on the left (reset, nothing started, toast `Alles klar, es wurde nichts gestartet. Bis bald, {Vorname}!`) and `✓ Besuch jetzt starten`. With earlier days, a new badge is the ordinary "new badge" situation with the normal countdown. **New membership** matches once, on the first greeting screen after a membership of the person became active (bought, invitation, admin-created; never a renewal); on a badge's first screen it waits for the next one.
- **Seed texts of the two special ones:** first badge: `Dein Badge funktioniert, {Vorname}! 🎉` / `So geht's ab jetzt:`, tiles **Reinkommen** `Badge an den Leser halten. Dein Besuch startet nach ein paar Sekunden von selbst.` · **Werken** `Maschinen gibst du mit dem gleichen Badge frei.` · **Gehen** `Nochmals badgen. Dann Material erfassen und bezahlen.` Membership: `Willkomme im Verein, {Vorname}!` / `Schön, dass du jetzt Mitglied bisch.` The newcomers' «So funktioniert's» text is editable too.
- **Fallback:** nothing matching, or no content at all → built-in `Hoi {Vorname}!` without picture; for a first badge the built-in explanation above. The kiosk never depends on curated content.
- **Pictures:** animated SVG, 320×240, standing on the Werkbank edge, transform/opacity only, every animation ends in its hero pose within about 4 s. **No reduced-motion variant** (decided 2026-12-21: the kiosk has no such setting for its users). The seed library is the 28 pictures of round 2, drawn only in Mario's palette (`scripts/seed-data/greetings/motive.html`, https://claude.ai/artifact/6onMbzwvFjo9Nw9nF5fRko): the tool wall for every day, nine workshops, badge (the white key fob with OWW), membership, milestone, course, ten world days, four kinds of weather.
- **Still to draw (round 3):** pictures for the time-of-day and season texts, which use the tool wall so far. Proposal, five motifs: morning (steaming mug on the bench in low sun), evening (work lamp switched on), spring (seedlings in a wooden box), summer (open workshop door with sun), autumn (Räbeliechtli). Same style and palette.
- **World days** are ordinary rules with a date condition; the seed brings ten, admins add others. World Craft Day is seeded switched off until Mario confirms its date.
- **Weather** (source decided 2026-12-21: MeteoSwiss open data). MeteoSwiss runs a station in Wädenswil (`WAE`) and publishes its measurements every 10 minutes as a CSV, without a key: `https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/wae/ogd-smn_wae_t_now.csv` (all of today; times in UTC). These are measurements, not a forecast, so a hot day counts once it is hot. **The thresholds and the station live in the database** (`config/greetings.weather`), editable in the admin app; starting values:

  | Weather | Matches when | Starting value |
  |---|---|---|
  | rain | precipitation over the last 60 minutes at or above, and warmer than the snow limit | 0.2 mm |
  | snow | the same precipitation, at or below the snow limit | 1 °C |
  | heat | today's highest temperature so far at or above | 30 °C |
  | frost | the current temperature at or below | −3 °C |

  Without data, or when the latest measurement is over an hour old, no weather greeting matches. The licence (CC BY) asks for the source: «Quelle: MeteoSchweiz» next to the thresholds in the admin app.

**5. Greeting editor (admin app, `/greetings`, nav «Grüsse»).** The UI is explored in a clickable mockup before the editor is built (Mike, 2026-12-21): `prototype/editor.src.html`, https://claude.ai/artifact/XxJEa6qbRkgoPrXYYG6AYb, **agreed with Mike on 2026-12-21**, including two details: the editor shows the placeholders as `{Vorname}` and `{Anzahl}`, and the Erklärung layout has a title budget of 28 characters, because its type is smaller and the first-badge title has 26. What the editor has to do:
- **Grüsse:** the rules, sorted by rank. Per rule: name, conditions (built from the vocabulary, read back as a sentence such as «Samstag, 9–11 Uhr»), rank, layout, picture (from thumbnails), its texts with the fields of the layout's slots, active on/off; add, duplicate, delete. Live preview at kiosk size with a sample first name and with a 25-character name; a title over the length budget (22 characters plus name; Erklärung 28) or an unknown placeholder is flagged and can't be saved. A rule using a condition or layout the running build doesn't know is marked and never shown at the kiosk.
- **Bilder:** grid of the animated thumbnails with the rules using each; upload a new SVG, replace one, rename, delete (refused while a rule uses it). The server refuses an SVG that isn't 320×240 viewBox, is over 100 KB, or contains scripts, event attributes, `foreignObject` or external references; the message names the reason.
- **Einstellungen:** the newcomers' «So funktioniert's» text and the weather thresholds (section 1).
- **Vorschau:** pick a date/time and a person's visit history (presets like the Gruss-Labor: new, regular, 10th visit, membership, a world day, rain…) and see which greeting would show and which other ones compete.
- Code sign-in at the kiosk never sees the greeting screen; a badge tap that runs the welcome onboarding (ACC-2) lands on the check-in after it (unchanged).

**2. Stepper.** Labels `Besuch · Material · Check Out · Bezahlen` everywhere (kiosk + own device). Steps are clickable until the commit as CHK-59 allows (back always; forward only as the step's own continue would; Bezahlen only via a payment method; nothing after the commit / terminal approval). Clickable steps show it only on hover and focus (teal underline, pointer); no dotted underline (decided 2026-12-21).

**3. Besuch step while a visit runs** (kiosk and own device). Landing: opening the app / badge tap / kiosk code sign-in with an open checkout from **today** → Besuch; from an earlier day → Check Out (unchanged).
- The step looks as it does today (decided 2026-12-21): the grey box per person with name, Nutzungsart and Nutzungsgebühr, editable as today, and «Person hinzufügen». **No status card and nothing accumulated** (no running time, material, machine time or amount) — a repeat tap must not suddenly show a different first step.
- At the kiosk, the badge field grows into the person's grey box with the same movement as into the greeting's wall (section 1).
- Footer: left `Besuch stornieren` (`Stornieren` on phone width), right primary `Material erfassen →`; with something recorded also outline `Zum Check Out →`.

**4. Besuch stornieren** (identified person's open visit; guests keep "Von vorne beginnen").
- Nothing recorded (no item, no machine time): dialog `Besuch stornieren?` / `Dein Besuch von heute {HH:MM} wird storniert. Es entstehen keine Kosten.` / small `Gedacht für einen Besuch, der aus Versehen gestartet wurde.` / buttons `Zurück`, `Besuch stornieren` (destructive). → checkout marked cancelled, no bill; kiosk resets with toast `Besuch storniert, es entstehen keine Kosten. Bis bald!`; own device returns to the start.
- Something recorded: the button is **disabled** (decided 2026-12-21), and the reason is its tooltip (hover, focus, tap), not text on the screen and not a dialog: `Geht nicht mehr: Auf deinem Besuch ist schon Material oder Maschinenzeit erfasst. Das Team vor Ort hilft dir weiter.` (wording to confirm). The server refuses the cancel too.
- No time limit. Cancelled visits: not in the Nutzungsverlauf, no stats row, shown as cancelled in admin (with when/by whom).

**Out of scope:** visit-duration statistics (separate issue), admin delete of open visits (ADM-20 stays; open question recorded), new kinds of conditions and layouts from the admin app (they ship with a build), the "Kurs heute" condition (#895, needs course dates without a live edoobox call), the course-photo style (dropped 2026-12-14), drawing pictures and bulk-editing texts with Claude (#896: a skill plus an MCP server, using the server functions of this plan; no Anthropic API key in our backend).

<media markdown from scripts/wq-media.ts>

### Approach
**Shared (`shared/src/`)**
- `greetings.ts`: zod schemas for `GreetingRule` (`{ name, when, rank, weight?, layout, illustration, texts: [{ slots }], active }`) and the illustration doc; the condition vocabulary (`when` keys: `situation`, `dayNumber`, `hour`, `weekday`, `date` as day / range / nth weekday, `weather`, `topWorkshop`), each with its matcher and its German sentence; the layout registry (id → slots); `GreetingContext`, `pickGreeting(ctx, rules, date)`, `fillPlaceholders` (`{name}`, `{n}`), the title-length check, the built-in fallbacks. An unknown condition key or layout makes the rule not match, never throw. Used by the kiosk server, the editor and its preview. Unit-tested.
- Stepper labels + step routing helpers if shared by both apps (checkout only today).

**Functions**
- `functions/src/checkout/kiosk_session.ts` → `buildKioskUserPayload` gains `greeting: { layout, slots, illustration, howto? }` and `countdownSeconds: 5 | 8 | null` (null = first badge: no countdown, the two first-badge buttons), computed only for badge taps (tokenId present). New `greeting_context.ts`: one bounded query for the checkouts of the person's own account → distinct presence days, top workshop (`workshopsVisited`), milestone; first-badge = `tokens/{tokenId}.firstGreetedAt` unset (set it in the same mint); membership celebration = active membership id ≠ `users.celebratedMembershipId` (server-written, set on mint; renewals keep the id). Reads only, plus at most one write per celebration.
- Rules and pictures are read from Firestore (`greeting_rules`, `greeting_illustrations`, the newcomers' text and the weather thresholds in `config/greetings`), cached per R5. The payload carries the filled-in slots and the SVG markup, so the kiosk reads nothing and the plain badge session's rules (#854) stay as they are.
- `catalogCall` methods `saveGreetingRule` / `deleteGreetingRule` / `saveGreetingSettings` (shape, known conditions and layout, length budget, placeholders — ADM-23) and `saveGreetingIllustration` / `deleteGreetingIllustration` (the only writers of both collections; deleting a picture still in use is refused and names the rules). Validation: parse as XML, allowlist of elements/attributes (svg, g, path, rect, circle, ellipse, line, polyline, polygon, text/tspan, defs, linearGradient/radialGradient/stop, clipPath, mask, use with local `#` refs only, style), no `on*` attributes, no `href` other than `#…`, no `url()` except `url(#…)` in `<style>`, `@import` refused, viewBox `0 0 320 240`, ≤ 100 KB. Stored without the notes of the drawing program (file paths, author, layer names, descriptions, comments also in the CSS).
- New `functions/src/checkout/weather.ts`: reads the station's CSV (columns by header name: `tre200s0` temperature, `rre150z0` 10-minute precipitation), cached 10 min in Firestore so all instances share it, with a short timeout; it stores the measured values, and the thresholds are applied at the tap, so a changed threshold counts at once. A failure or a measurement older than an hour means no weather, and the tap never waits for it beyond the timeout.
- Audit triggers `auditGreetingRules`, `auditGreetingIllustrations` (admin edits show up in the Audit-Log).
- `cancelVisit` method on the `billingCall` dispatcher — see *Review corrections* R1/R6 for caller resolution and refusals; in one transaction sets `status: "cancelled"`, `cancelledAt`, `cancelledBy` (the real user's uid string, as `schema.jsonc` and the admin visit page expect); must **not** set `closedAt`, `status: "closed"` or `statsFlushedAt`.
- `firestore.rules`: no client write to `status` (unchanged); make sure a cancelled checkout stays readable by its owner (CHK-42 row 2 → `/`), and that `isKioskVisitCheckout` doesn't break on `cancelled`.

**Checkout app (`web/apps/checkout/src/`)**
- New `components/checkout/kiosk-greeting.tsx` (+ route under `_wizard`, e.g. `/welcome`), using `use-auto-start-countdown.ts` / `auto-action-button.tsx` with a `seconds` prop; one component per layout, sharing wall, tint and footer; the start reuses the check-in's start path (`routes/_wizard/checkin.tsx`).
- `components/checkout/tag-visit-redirect.tsx` + `wizard-context.tsx`: landing per CHK-60 / KIO-34 (badge, no open checkout → greeting; open today → check-in; earlier day → Check Out). Remove the countdown from `step-checkin.tsx` / `checkin.tsx` (KIO-10 retired).
- `checkout-progress.tsx`: new labels, clickable steps per CHK-59 (buttons with `aria-current`, disabled where not allowed); `_wizard.tsx` passes the navigation guards.
- `step-checkin.tsx`: `Besuch stornieren` with its confirmation dialog, disabled with a tooltip once something is recorded (CHK-57/58), via `rpcCallable(functions, "billingCall", "cancelVisit")` inside `useAsyncMutation`; kiosk reset + toast (KIO-40).
- `routes/_authenticated/account/usage.tsx`: nothing to do — it already lists only `closed`/`awaiting_payment` (ACC-12 holds; test it).
- Rename visible "Check In"/"Kosten" copy where it names the steps.

**Admin app:** `visits/$checkoutId.tsx` already renders `status: "cancelled"`; add `cancelledBy` person + time if missing (ADM-21).
- New route `routes/_authenticated/greetings.tsx` (+ tabs `index` Grüsse, `illustrations`, `preview`), nav item «Grüsse». Reads `greeting_rules`/`greeting_illustrations` with the typed refs (`greetingRulesCollection`, `greetingIllustrationsCollection` in `firestore-helpers.ts`, `GreetingRuleDoc`/`GreetingIllustrationDoc` in `firestore-entities.ts`); all writes through the `catalogCall` methods inside `useAsyncMutation`, because the check of conditions, slots and placeholders (ADM-23) is more than Firestore rules can do. The kiosk's layout components move to `web/modules/` so the preview renders exactly what the kiosk shows. The preview runs the shared `pickGreeting` client-side on the loaded docs.
- Illustrations are always shown as `<img src="data:image/svg+xml,…">` (admin and kiosk), never inlined into the DOM, so an SVG that slipped past validation still can't run script; its own `<style>` animates inside the image.

**Firestore rules:** `greeting_rules/{id}` and `greeting_illustrations/{id}` admin read, no client write (the callables validate and write, stamping `updatedAt`/`modifiedBy` (the audit trigger's actor field)). Kiosk sessions read neither. Both collections go into `AUDITED_COLLECTIONS` + `index.ts` exports and into the subject-data map as "none", like `catalog`.

**Initial content:** `scripts/seed-greetings.ts --env <env> [--dry-run]` imports the catalog as rules (one per distinct `when`, plus the first-badge screen: 45 rules with 72 texts; "Kurs heute" left out until #895) and the 28 illustrations, plus the round-3 ones once drawn, compiled from the motif blocks of `scripts/seed-data/greetings/motive.html` into self-contained SVGs (palette inlined, the illustration's own CSS slice in `<style>`). Idempotent: skips docs that exist, never overwrites an admin edit. Also wired into `seed-emulator.ts` for dev and e2e. The catalog JSON and the motif source move to `scripts/seed-data/greetings/` (they're the seed, not a live source). Nothing goes to the operations repo.


### Behaviour rules
The product spec was retired on 2026-12-21 (PR 894: no `docs/spec/`, no `spec-expert`, no `Spec:` line). These rules stay as this plan's acceptance criteria; nothing is written to a spec. The ids are labels within this plan. An id the plan cites but doesn't define is the old spec's, last readable with `git show 00154414:docs/spec/<file>.md`.

**Today, unchanged:**
- **ADM-20** On the page of an open visit an admin can delete it, together with its items; a closed visit is cancelled or corrected instead (BIL-21).
- Open question: deleting an open visit (ADM-20) leaves no trace, and a reminder link to it then tells its owner that it belongs to another account (CHK-42, #802). Should the admin delete become a cancellation too, like the person's (CHK-57)?

**Change:**
- Glossary: **Check-in** (*Besuch*), **Material**, **Check Out**, **Bezahlen** — the four steps of the checkout app: who is there, what was used or bought, the summary, paying. New terms **Greeting screen** (the kiosk screen that greets a person by first name before the check-in) and **Step indicator** (the row above the checkout steps that names them and marks the current one). "Kosten" → "Material" in KIO-3, KIO-6, KIO-18, CHK-45, CHK-48, CHK-50, CHK-54, section headings and open questions (meaning unchanged).
- Glossary (new): **Greeting rule** — conditions, a rank, a layout, a picture and one or more texts, written by an admin for the greeting screen. **Condition** — one of the kinds built into the app, such as a time of day, a date or the weather. **Layout** — a template built into the app with named slots for a rule's texts and picture.
- Retired: **KIO-1**, **KIO-10**, **CHK-2** — #872.
- **CHK-60** A person who opens the app with an open checkout — on an own device, or by a badge tap or a code sign-in at the kiosk — lands according to the day the checkout is from — #463, #872:

  | The open checkout is from | Lands on |
  |---|---|
  | today | the check-in (at the kiosk KIO-18 for a purchase-only checkout) |
  | an earlier day | Check Out |

- **KIO-34** At the kiosk, a person without an open checkout lands as follows, and one with an open checkout as on opening the app (CHK-60) — #732, #872:

  | Who | Lands on |
  |---|---|
  | a badge tap | the greeting screen (KIO-35) |
  | a badge tap when the welcome onboarding runs first (ACC-2) | the check-in, after the onboarding |
  | a code sign-in | the check-in |

- **KIO-35** The greeting screen shows the person their greeting (KIO-39) and offers "Abbrechen", which resets the kiosk with nothing started (KIO-8), "Zu meinem Besuch", which leads to the check-in, and "Besuch starten" (KIO-9), which starts the visit with the persons and usage types the check-in would be filled in with (CHK-6, CHK-51); it shows no person, usage type or price. — #872
- **KIO-36** On the greeting screen "Besuch starten" fills up and then presses itself, the filling button being the only hint; how long it takes depends on the earlier days they were in the workshop — each day before today on which they are a person on a checkout of their own account, on any usage type, a purchase-only checkout included, a cancelled one and an automatic renewal invoice not, counting each day once — #732, #872:

  | Person | Countdown | Also told |
  |---|---|---|
  | fewer than 5 such days | 8 s | in one line how a visit starts and ends at the kiosk |
  | 5 or more | 5 s | — |
  | the first-badge screen (KIO-37) | none | see KIO-37 |

- **KIO-37** The first time a badge reaches the greeting screen of a person with no earlier day in the workshop (KIO-36), and again on its taps in the 10 minutes after while no visit was started since — earlier badges of the person and taps at a machine terminal not counted —, the screen runs no countdown and offers only "Nur ausprobiert", which resets the kiosk with nothing started (KIO-8), and "Besuch jetzt starten", which acts as "Besuch starten" (KIO-9), whatever its greeting rule says; without a matching rule a built-in text explains how a visit starts, runs and ends. — #872
- **KIO-38** The condition "new membership" (KIO-39) matches only the first greeting screen after a membership of the person became active — bought, joined by invitation or created by an admin (MEM-32), never a renewal —, which runs its countdown as usual (KIO-36); when that screen is a badge's first (KIO-37), it matches the next one instead. — #872
- **KIO-39** The greeting screen shows the person one greeting, in the layout and with the picture of its rule: of the active greeting rules (ADM-22) whose conditions all match the person at that moment, one text of those with the highest rank, the pick depending only on the person and the day. The seed ranks: first badge, new membership, new badge, milestone, world day, weather, then everything else. — #872

- **KIO-40** A cancellation at the kiosk (CHK-57) resets it at once (KIO-8), and the start screen says that the visit was cancelled and costs nothing. — #872
- **KIO-41** A greeting addresses the person by first name only; when no active rule matches (KIO-39), the greeting screen greets them by first name with a greeting built into the app. — #872
- **CHK-57** While nothing is recorded on an identified person's open visit — no item and no machine time (CHK-44) —, "Besuch stornieren" on the check-in cancels it after a confirmation, on any device and however long ago it was opened; the checkout is kept, marked cancelled, gets no bill and costs nothing. — #872
- **CHK-58** Once something is recorded on the visit, the server refuses its cancellation (CHK-57), and "Besuch stornieren" can't be pressed and says why and to turn to the team on site. — #872
- **CHK-59** Until the commit (CHK-22), a step in the step indicator can be tapped as the steps' own buttons allow — #872:

  | From | Tapped | Does |
  |---|---|---|
  | any step | an earlier step | goes there with everything kept; from Bezahlen like "Zurück" (CHK-21), at the Wallee terminal only as KIO-22 allows |
  | the check-in | Material or Check Out | what continuing does (CHK-3, CHK-7), the entries checked first |
  | Material | Check Out | what "Zum Checkout" does, not while an entry is invalid |
  | any step | Bezahlen | nothing — only a payment method opens it (CHK-19) |
  | after the commit, or after the Wallee terminal's approval (KIO-22) | any step | nothing |

- **ACC-12** A visit its person cancelled (CHK-57) is not listed in the Nutzungsverlauf. — #872
- **ADM-21** The admin app shows a visit its person cancelled (CHK-57) as cancelled, with when and by whom. — #872
- Kiosk greetings in the admin app:
  - **ADM-22** In the admin app an admin adds, changes and deletes greeting rules — conditions, rank, layout, picture and one or more texts — and switches each on or off, and edits the newcomers' explanation (KIO-36). — #872
  - **ADM-23** A greeting text may use only the first name and the number of the day as placeholders; the server refuses to save a rule with another one, or with a condition or layout it doesn't know. — #872
  - **ADM-24** A stored rule with a condition or layout the running build doesn't know is marked in the admin app and never shown at the kiosk (KIO-39). — #872
  - **ADM-25** An admin uploads, replaces and deletes the illustrations that greetings show; the server accepts animated SVG images and refuses any other format and any file with a script or a reference to anything outside the file. — #872
  - **ADM-26** For a person and a moment the admin picks, the admin app shows which greeting the kiosk would show them then (KIO-39, KIO-41). — #872
  - **ADM-27** An admin sets the thresholds from which rain, snow, heat and frost count for a greeting. — #872
- Existing behaviour that changes:
  - **KIO-5** A person with a started visit (CHK-9) has "Material erfassen" and no "Besuch starten" on the kiosk check-in.
  - **KIO-17** A stopped countdown does not start again for that badge tap.
  - **KIO-21** While every person on the kiosk check-in is on *Begleitung / nur Materialbezug*, "Besuch starten" can't be pressed and "Material erfassen" is the emphasised button instead; as soon as one person is on another usage type, "Besuch starten" is back as before. (The greeting screen only appears without an open checkout, where the prefill is never Begleitung.)
  - **KIO-6** row 3 → `"Besuch starten" is still filling on the greeting screen (KIO-36), or a start is under way`; row 5 → `an identified person is on the greeting screen with no countdown running (KIO-11, KIO-37), or on the check-in with no visit started`; row 6 "Kosten" → "Material" and "(KIO-1)" → "(CHK-60)".
  - **KIO-7** row 1 → `the greeting screen, the check-in and the steps after it, with an identified person | 5 min`.
  - **KIO-8** "…the new person's check-in" → "…where the new badge's tap lands (KIO-34)"; row "Besuch starten" → `"Besuch starten" or "Besuch jetzt starten" | no`; new rows `"Abbrechen" (KIO-35) or "Nur ausprobiert" (KIO-37) | no` and `a cancellation (KIO-40) | its confirmation only (CHK-57)`.
  - **KIO-14** "…continues on their next badge tap or code sign-in (CHK-60)."
  - **KIO-3**, **KIO-18**, **CHK-45**, **CHK-48**, **CHK-54**: "Kosten" → "Material". **CHK-50**: "…greeted on the step they land on (CHK-60)…". **CHK-42** row 2 → "the app, as when opening it (CHK-60)". **ACC-11** → "…continues as on opening the app (CHK-60)." **BIL-49** row cites "(CHK-60, KIO-34, KIO-14)".
  - Open question: a badge tap that first runs the welcome onboarding (ACC-2) lands on the check-in, not the greeting screen (KIO-34). Should the greeting follow once the profile is complete?

### Review corrections (independent review, 2026-12-14)
These override the sections above where they disagree.
- **R1 — cancel caller.** `callerUserRef` refuses a non-elevated kiosk session (`membership/shared.ts:158`). Resolve the caller like the close callable (`close_checkout_and_get_payment.ts:105`, `assertCheckoutPrincipal` `:1060`) and refuse `userId == null` (guests) explicitly.
- **R2 — parametrised illustrations.** Only the milestone picture still depends on a value (`{n}`, large on the cup); anniversary, advent and streak are gone. Stored SVGs stay static files; at render time the server substitutes the placeholders, XML-escaped, inside `<text>` nodes only. malen still uses SMIL (`<animate>`, `<animateMotion>`) and is rewritten in CSS (SMIL stays refused); its JS reduced-motion switch goes. The editor preview does the same substitution.
- **R3 — rollout of the flags.** `tokens.firstGreetedAt` and `users.celebratedMembershipId` exist nowhere yet, so after the deploy every member would get the membership celebration and every regular the new-badge greeting. Deploy step `before-functions`: set `celebratedMembershipId` from the current active membership and stamp `firstGreetedAt` on every existing token (dry run, idempotent, counts only).
- **R4 — flags are consumed only when the screen is shown.** `verify_tag.ts` builds the payload for every tap. Compute the greeting and consume `firstGreetedAt` / `celebratedMembershipId` only when the tap will land on the greeting screen (no open checkout — `userId, status` index exists — and `profileComplete`); write `firstGreetedAt` inside the SDM-counter transaction (`verify_tag.ts:216`) so exactly one tap counts as the first. **Changed 2026-12-22:** the badge keeps its first greeting for 10 minutes after `firstGreetedAt`, as long as the person started no visit since (the badge's own purchase came before and doesn't count). The first answer can get lost (a badge read twice, a failed call), and the next tap must not start a visit by itself; showing the explanation twice is fine. `buildKioskUserPayload` (six callers) gets the greeting from a separate `buildKioskGreeting(realUserId, tokenId, …)` called only from `verify_tag.ts`.
- **R5 — read cost.** A per-instance 5-min cache of ~100 docs (SVGs up to 100 KB) would reload on most sparse taps. Instead the callables bump `config/greetingsVersion`; a tap reads that one doc and reloads texts + illustrations only when it changed. The presence query (`checkouts where userId ==`, no new index) reads all of the person's own checkouts (~100–400 for a regular): accepted under the ops-budget posture, revisit if the dashboard says so. Day keys via `businessDayKey` (`shared/src/business-day.ts:79`, 03:00 boundary).
- **R6 — race with machine time.** `handle_upload_usage.ts:321-356` finds the open checkout and writes the item outside a transaction. Fix: the upload re-checks `status == "open"` in a transaction (a cancelled checkout → a new one, CHK-44); `cancelVisit` also refuses while the person seems to have a machine session running: a completed badge authentication of the last 60 minutes that no usage record refers to and no session of theirs ended after (the tap that ends a session can authenticate anew). A session it misses costs nothing, since its upload opens a new checkout.
- **Day numbers and the trim.** Days are counted from the stored checkouts, so the 3-year trim lowers a regular's day number, and after three years away a person counts as new. Accepted.
- **R7 — retention.** The 3-year trim selects cancelled visits by `closedAt` (`privacy/trim.ts:157`); a self-cancelled visit has none. Add a pass on `status == "cancelled"` + `created < cutoff` (index exists) and note it in `subject_data_map.ts`. Erase, re-emit and export already handle it.
- **R8 — files the plan missed.** `web/modules/lib/token-auth.ts:240` (copy `greeting`, `countdownSeconds` into `TokenUser`); `routes/index.tsx:162` (RootDispatcher, own-device landing CHK-60); extract the start / second-badge hand-off from `_wizard/checkin.tsx:129-250` + `kiosk-session-guard.ts` into a hook shared with the greeting route (KIO-6 row 3); `bridge-nfc-router.tsx:348` one-shot jump to `/welcome` without re-verifying the tap; `wizard-gate.ts` for the stepper guards; reset the kiosk on the cancel callable's answer (a doc listener on the cancelled visit gets `permission-denied`, `isKioskVisitCheckout`).
- **R9 — SVG validator and compiler.** Add an XML parser as a direct functions dependency. The `url()`/`href` checks cover `<style>`, `style=` and presentation attributes (`fill`, `clip-path`, `mask` → `url(#…)` only). Each compiled SVG carries the shared CSS (`scripts/seed-data/greetings/motive.html`: the shared block, without the reduced-motion block) and makerspace's generated keyframes (`printerCss`). Web fonts can't load in `<img>`: text in illustrations uses a system serif stack.
- **R10 — tests.** Freeze animations in screenshots (static e2e fixture SVG or a freeze flag like `__OWW_FREEZE_AUTO_START__`; the admin config compares exactly). Rework the countdown tests: `checkin.test.tsx`, `step-checkin-kiosk-footer.test.tsx`, `checkout-nfc-tag.spec.ts`, `welcome-onboarding.spec.ts`, `kiosk-same-day-fee.spec.ts`. Fix stale refs: `kiosk_session.ts:77` (KIO-10), `kiosk-same-day-fee.spec.ts:77` (KIO-1).
- **As built (2026-12-22):** the pick is stable over a day only while the same rules match (another hour or other weather can change it; accepted). So that consecutive visits still differ, each person's texts are split into two halves for odd and even days instead of one walk; with the seed that leaves no repeats. the station stays a constant in `functions/src/greetings/weather.ts`; only the thresholds are in the database. "Today's highest temperature" is that of the business day (03:00). On a first badge's screen (KIO-37) only rules with the condition «Erstes Badge» take part, else the built-in explanation shows: an everyday rule without conditions would match otherwise.
- **Already true:** ADM-21 (admin visit page shows `cancelledAt`/`cancelledBy`, `visits/$checkoutId.tsx:186`), ACC-12; CHK-37's waiver stays right through its status filter (`same-day-fee.ts:46`).
- **Copy follows the seed:** «Schön, dass du jetzt Mitglied bisch.» and «Nur ausprobiert» (as in `greetings.json`); KIO-37 / KIO-8 follow.
- **An empty purchase-only open checkout (CHK-9) can be cancelled** like any visit with nothing recorded.

### Delivery: four PRs, each shippable
1. **Cancel + Besuch step:** `cancelVisit` (R1, R6), trim pass (R7), CHK-60 landing incl. `routes/index.tsx`, stepper labels and clicks.
2. **Greeting screen, built-in text only:** greeting route + start hook (R8), countdown lengths, presence context, the first-badge screen (R4), flags backfill step (R3). The kiosk greets with the built-in texts (KIO-37, KIO-41).
3. **Greeting rules from the database:** conditions, layouts, `pickGreeting`, collections and rules, SVG validator + compiler (R2, R9), weather, version-doc cache (R5), seed script + deploy step. The kiosk shows the curated content.
4. **Admin editor «Grüsse»:** rules, pictures (upload), preview, as in the agreed mockup (`prototype/editor.src.html`). The Claude skill and MCP server (#896) follow after it.

Each PR names the behaviour rules it implements and carries its own `Deploy:` line.

### Regression testing
- Shared unit: every condition against boundary contexts (Zurich time, year end, leap day), `pickGreeting` (rank precedence, daily stability, no repeat on consecutive days, unknown condition or layout ignored, inactive ignored, both fallbacks), placeholders + length check, the seed's 45 rules and 72 texts all validate, nth-weekday dates, weather absent or stale.
- Functions: SVG validation (each refused construct, every seed SVG passes), callables admin-only, cache refresh, payload carries filled slots + SVG; a first badge never gets a countdown, whatever the rule says; weather from a recorded station file (each threshold just below and at its value, missing values, stale file, no answer).
- Rules integration: greetings admin-only and shape-checked, illustrations not client-writable, kiosk badge session reads neither.
- Admin unit/e2e + screenshots: rule list, condition builder, each layout's fields, length/placeholder flags, unknown-condition mark, upload refusal message, preview, settings.
- Functions unit/integration: greeting context (presence-day counting: own account only, purchase-only and Begleitung count, cancelled not, one per day; first-badge flag per token; membership celebration once, not on renewal, waits behind first badge); `cancelVisit` (refuses guest, non-owner, items, linked machine usage, open terminal attempt, non-open; sets `cancelledAt`, never `closedAt`/`statsFlushedAt`; stats export skips it; same-day waiver ignores it; reminder skips it).
- Rules integration: cancelled checkout readable by owner, still not client-writable; `kiosk-session-rules.integration.test.ts` for the new reads; cross-user matrix unchanged.
- Web unit: landing matrix (CHK-60/KIO-34), countdown 5 vs 8 s, stop on click and on key press, no hint text, first-badge buttons, stepper click guards (CHK-59), the cancel dialog, the disabled cancel button and its tooltip.
- E2E + screenshots (desktop + mobile): greeting in each of the three layouts, regular and newbie, Besuch running (empty + recorded), the cancel dialog, the disabled cancel button, stepper labels. Baselines that change: every checkout/check-in screenshot showing the stepper (`checkin-*`, `checkout-*`, `visit-*`, `checkin-kiosk-countdown` retired) — regenerate via the `update_snapshots` dispatch.

### Risks / open questions
- **Open, for Mike or Mario:**
  1. Glas and Stein: bead at the burner and grinding wheel are the picks in the catalog, not confirmed.
  2. World Craft Day: 10 June or 15 October. Seeded switched off until then.
  3. The five motifs proposed for time of day and season (section 1).
  4. The wording of the disabled «Besuch stornieren» tooltip.
  5. Mario's dialect read, now also for the world-day and weather lines (possible later in the editor).
- **Decided with Mike on 2026-12-21:** «Besuch gestartet» stays today's toast (the flow prototype still shows it under the badge field); pennants are a layout; "Kurs heute" is its own issue, #895; teal buttons stay as they are in the app today, white text included (the prototypes show dark text); weather comes from MeteoSwiss with thresholds in the database; Claude for pictures and texts comes as a skill with an MCP server, #896, not in the admin app.
- **Picture details left:** with a very long name, a rising heart of the membership picture crosses the title; the printed pawn is hard to recognise.
- **Not tested on the kiosk PC:** smoothness of the growing wall, pale tints on the real display.
- Deploy steps: `docs/deploy/…-greeting-flags-backfill.md` (`before-functions`, R3) and `docs/deploy/…-seed-greetings.md` (`after-functions`; don't let it hold up hosting: the new functions use up the greeting flags while the old kiosk page ignores the greeting, so deploy while the workshop is closed): run `seed-greetings.ts` with a dry run per environment. Without the seed the kiosk greets with the fallback only, so nothing breaks. No index or collection-group change.
- Decided with Mike (2026-12-14):
  - the first-badge screen only for a person with no earlier day; otherwise the new-badge greeting (KIO-37);
  - "day" is the workshop day (03:00 to 03:00 Europe/Zurich) for days in the workshop, the daily pick and the date conditions — the catalog's midnight boundary changes accordingly;
  - a membership celebration is used up on that screen even when no membership rule is active (KIO-38 as worded);
  - deleting a picture that rules use is refused; a rule may have no picture.
- Follow-ups to file: visit-duration statistics.
- An admin can make a greeting unreadable on the public kiosk screen (long text, odd SVG); the length check, preview and SVG validation are the guard, not a review step.
