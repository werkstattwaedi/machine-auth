# Kiosk welcome screen (#872): state of the design

Merged on 2026-12-21 from three sessions: the plan, the UI and the artwork. This folder replaces their separate copies; the seed (greetings and pictures) lives in `scripts/seed-data/greetings/`.

| File | What it is |
|---|---|
| `kiosk-welcome/plan-872.md` | The plan for #872: design, approach, behaviour rules, review corrections (R1–R10), four PRs, tests, open questions |
| `scripts/seed-data/greetings/greetings.json` | Greeting catalog v4: the seed for Firestore: 45 rules with 72 texts, 28 pictures |
| `scripts/seed-data/greetings/motive.html` | The pictures (https://claude.ai/artifact/6onMbzwvFjo9Nw9nF5fRko). Source of the motif code; `scripts/compile-greeting-illustrations.ts` turns it into the seeded SVGs next to it |
| `kiosk-welcome/prototype/ablauf.html` | The playable flow from the start screen and back (https://claude.ai/artifact/TzTMCZk5U8jKC2dKnzeyo9) |
| `kiosk-welcome/prototype/editor.html` | The admin editor, clickable mockup (https://claude.ai/artifact/XxJEa6qbRkgoPrXYYG6AYb), agreed 2026-12-21. Built from `editor.src.html` with `build-editor.py <lucide-react icons dir>` |
| `kiosk-welcome/prototype/layout.html` | The layout comparison, Werkbank chosen (https://claude.ai/artifact/P8WNLhG6arSjjZo9YJid4R) |

`ablauf.html` and `layout.html` carry a frozen copy of the motif code. After changing a picture in `motive.html`, run the compiler; the prototypes need no update.

## Decided

- **Greeting screen:** badge tap only, layout «Werkbank», transition «Schnell wachsen» (about 0.3 s), countdown 8 s for newcomers and 5 s otherwise. No hint text; the filling button is the only sign. A click or a key press stops it. Newcomers (fewer than 5 days) get the «So funktioniert's» box.
- **Repeat tap with an open visit:** today's first step with the grey person box, nothing accumulated; the badge field grows into that box.
- **Unknown badge:** no wall, today's «Neuer Badge erkannt» dialog.
- **«Besuch stornieren»:** only while nothing is recorded, otherwise a disabled button with the reason as its tooltip. The server refuses it too.
- **Occasions:** membership, badge, milestone; craft world days; weather. «Kurs heute» waits for #895. Anniversary, comeback, streak and the holidays are dropped.
- **Pictures:** flat, only in Mario's palette. Every day = tool wall. Badge = the white key fob with OWW over a yellow stripe.
- **Greetings:** one framework: every greeting is a rule in Firestore (conditions, rank, layout, picture, texts), edited on the admin page «Grüsse». Code holds only the kinds of conditions, the three layouts, and the buttons and countdown. Claude for pictures and bulk wording is a separate issue (#896).
- **Weather:** MeteoSwiss station Wädenswil, thresholds in the database. **Teal buttons** stay as in the app today.
- **Toast** «Besuch gestartet» stays as today. **No** reduced-motion variants, **no** dotted underline in the stepper.

Open questions are in the plan under *Risks / open questions*.

## Before building

1. Settle the open questions. Before PR 3's seed: draw round 3 (time of day, seasons).
2. Check the behaviour rules reworded on 2026-12-21 (KIO-36, KIO-37, KIO-39, CHK-58, ADM-22..27) against the design; the product spec itself is retired (PR 894).
3. Start from a fresh branch off `origin/main`. Don't push `design/kiosk-welcome-872` or `claude/xenodochial-engelbart-fc9a4d`: their history (16f3c77c) contains the course photos and this repo is public.
