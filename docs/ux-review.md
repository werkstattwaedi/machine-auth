# What we want from a screen

The UX, copy, and document quality bar that `visual-reviewer`, `/verify-dossiers`, `/workqueue` Phase 4c, and `/smoke-staging` judge every captured screen, rendered multi-page PDF, and transactional email card against alongside [`docs/domains/*.md`](domains/README.md) ([ADR-0059](adr/0059-unified-visual-verification.md)). Read this file before designing or changing UI screens too.

The reviewer looks at the recorded screens, PDFs, and emails as the person using them first, against any touched domain charter (`docs/domains/<domain>.md`) second, and against this list third.

This file grows from human review comments on walkthroughs and release dossiers. A rule belongs here when it would come up again across screens and can be checked visually without reading code; state briefly why, and drop rules that no longer fit.

## What blocks

Only a defect that the change brought in (`isNew: true`; when there is no `before/` baseline, everything is treated as new unless already tracked as an open issue). A problem that was already present in `before/` is a remark, however bad: it gets its own issue or fix PR rather than blocking an unrelated change.

- The person cannot finish their task, or cannot tell whether they are finished.
- A domain charter Hard Invariant (`*-INV-*`) or document/mail policy matrix rule in `docs/domains/*.md` is violated.
- The screen contradicts itself, or contradicts what the person just did.
- A control is offered as active when it cannot help in this state.
- Money, amounts, line-item math, PDF pages (e.g. Swiss QR slip presence/absence, terminal cardholder receipt), or email fields (`EMAIL_CONTRACT`) are wrong, or settlement is claimed before it is true.
- A rule below is clearly broken.

Everything else is a remark. Subjective taste never blocks.

## Screens

- **Help belongs in a tooltip on the control it explains**, for example why a button is disabled. Not in loose explanatory text next to it (capture `hover` + `still` on disabled controls when recording so the tooltip is visible!). The exception is short-lived onboarding help for newcomers that disappears again.
- **Don't describe how the interface works.** No «Tippen hält an» and no «Countdown angehalten»: the control itself has to show its state.
- **An action that isn't available is a disabled button.** Not hidden without explanation, and not a link or button that looks alive.
- **The kiosk is a computer with mouse and keyboard**, no touchscreen: say click or press a key, never «tippen».
- **Same thing, same word.** A state or document type (`Rechnung`, `Sammelrechnung`, `Beleg`, `Quittung`) has one name across the confirmation screen, the account list, the PDF, and the email.

## German texts

The board set the tone (informal «du» throughout):

- The association is **der OWW** («für den OWW»), never «die OWW».
- **Werkstück** for a finished piece, **Material beziehen** rather than «kaufen».
- Never mention or threaten spot checks: discounts are self-declared.
- Grammatical case has to be right in short button and heading labels too: «Neuen Besuch starten».
