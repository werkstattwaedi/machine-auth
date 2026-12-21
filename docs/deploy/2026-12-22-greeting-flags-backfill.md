---
phase: before-functions
---

# Mark existing badges and memberships as already greeted (#872)

From this release on, a badge tap at the kiosk shows a greeting screen. The
first greeting of a badge and the first one after a new membership are
special, and the functions recognise them by a missing flag:
`tokens.firstGreetedAt` and `users.celebratedMembershipId`. No existing doc
has these flags, so they are set for everything that exists today.

**What:** before the functions deploy, dry run first:

```bash
FIREBASE_PROJECT_ID=<project-id> npx tsx scripts/backfill-greeting-flags.ts --prod --dry-run
FIREBASE_PROJECT_ID=<project-id> npx tsx scripts/backfill-greeting-flags.ts --prod
```

Needs ADC (`gcloud auth application-default login`). The dry run prints how
many badges and members it would mark: on the first run all badges, and all
users with a membership. It prints counts only. Cost: one read per badge and
user, one write per badge and member (each also fires the audit trigger).

Do the whole deploy while the workshop is closed, and go on to hosting right
after the functions: the new functions use up the flags, while the old kiosk
page ignores the greeting. Whoever taps in between misses their first-badge
screen and gets the old countdown. A step between functions and hosting (the
greetings seed) should not hold that up either.

Deploy the functions right after this step, on the same day if possible. Taps in
between do no harm: the functions running until then don't know the flags. A
badge or a membership added in between stays unmarked and gets its special
greeting once, as intended.

**Check:** the real run ends with `Done: marked …` and leaves
`config/greetingFlagsBackfill` with `finishedAt`.

**Already done?** A run or a dry run then prints `Already done on …` and
changes nothing. Don't delete that doc to run it again once the new
functions are live: it would mark badges that nobody has used yet, and their
owners would miss the first-badge screen and get a visit that starts by
itself.

If a run was interrupted, repeat it, but only while the new functions are
not deployed yet.

**Without it:** every regular is greeted once as if the badge were new, and
every member is welcomed once as a new member. Somebody with a badge but no
earlier visit gets the first-badge screen. Nothing else breaks. If the
functions went out without it, leave it: each wrong greeting shows only once.

**Staging vs prod:** the same; staging first.
