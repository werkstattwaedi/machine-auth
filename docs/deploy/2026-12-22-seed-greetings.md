---
phase: after-functions
---

# Seed the kiosk greetings (#872)

The kiosk greets every badge tap with a text and a picture. Both live in
Firestore (`greeting_rules`, `greeting_illustrations`, the settings in
`config/greetings`) and are edited in the admin app under «Grüsse». This step
writes the initial content: 45 rules with 72 texts, and 28 pictures.

Needs ADC (`gcloud auth application-default login`), run from the released
`main` checkout.

**What:**

1. Dry run, then the seed:

   ```bash
   npx tsx scripts/seed-greetings.ts --env <staging|prod> --dry-run
   npx tsx scripts/seed-greetings.ts --env <staging|prod>
   ```

   The first line names the project: check that it is `<project-id>`. On an
   environment without greetings the dry run ends with "To create: 74,
   already there: 0" (45 rules, 28 pictures, the settings).

2. Record it:

   ```bash
   npx tsx scripts/deploy/deploy-record.ts event --env <env> --note "kiosk greetings seeded (#872)"
   ```

The script only creates what is missing and never changes a doc that exists,
so an admin's edits are safe. But a rule or picture that an admin has deleted
is missing too, and would come back: once the step is done, don't run it again.

**Then go straight on to hosting.** Until it is out, the kiosk still runs the
old check-in with its countdown, but the functions already count each badge's
first greeting screen and each new membership's celebration as shown: whoever
taps in between misses theirs.

**How to check it worked:** a second dry run says "To create: 0, already
there: 74", and `config/greetingsVersion` exists with `version` at least 1.
Then tap a badge at the kiosk with no visit open: the greeting comes with a
picture. (Hosting deploys after this step; before that the kiosk still shows
the old check-in.)

**Already done?** The dry run finds the greetings already there. A few
"would create" lines on an environment that has been seeded are docs an admin
deleted: leave them.

**Without it:** the kiosk greets everyone with the built-in text «Hoi …!»
and no picture. Nothing else breaks, so it can be done later.

**Staging vs prod:** the same on both. The rule «Welttag des Handwerks» is
seeded switched off until its date is confirmed.
