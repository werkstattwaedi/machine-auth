# What we want from a screen

The rules and the taste the walkthrough reviewer judges by ([ADR-0059](adr/0059-visual-walkthroughs.md)). The reviewer looks at the recorded screens as the person using them first, and at this list second.

This file grows from comments on walkthroughs. A rule belongs here when it would come up again and can be checked by looking at a screen; say in a word why, and drop a rule that no longer fits.

## What blocks

Only something the change brought in (without a version before, all of it). A problem that was there before is a remark, however bad: it gets its own fix.

- The person can't finish, or can't tell whether they are finished.
- The screen contradicts itself, or contradicts what the person just did.
- A control is offered that can't help in this state.
- Money, amounts or documents are wrong, or something is claimed before it is true.
- A rule below is clearly broken.

Everything else is a remark. Taste never blocks.

## Screens

- **Help belongs in a tooltip on the control it explains**, for example why a button is disabled. Not in loose text next to it. The exception is short-lived help for newcomers that disappears again.
- **Don't describe how the interface works.** No «Tippen hält an» and no «Countdown angehalten»: the control itself has to show it.
- **An action that isn't available is a disabled button.** Not hidden, and not a link that looks alive.
- **The kiosk is a computer with mouse and keyboard**, no touchscreen: click or press a key, never «tippen».
- **Same thing, same word.** A state has one name in the confirmation, the list and the document.

## German texts

The board set the tone:

- The association is **der OWW** («für den OWW»), never «die OWW».
- **Werkstück** for a finished piece, **Material beziehen** rather than «kaufen».
- Never mention or threaten spot checks: discounts are self-declared.
- The case has to be right in short labels too: «Neuen Besuch starten».
