---
phase: after-deploy
---

# Online payment is now behind a feature flag (ADR-0058)

"Online bezahlen" is offered only to people for whom the flag `walleeWeb` is
on, and the flag starts off. An environment whose operations config lists
`wallee_web` in `web.paymentMethodsWeb` stops offering it with this deploy
until somebody switches it on.

**What:** in the admin app of `<project-id>`:

- to offer it to everyone: Versionen → Feature-Flags → "Für alle";
- to try it with some accounts: Personen → the person → Profil →
  Feature-Flags → "Ein".

Ask which of the two is wanted. Don't decide it yourself: on production it
means real payments.

**How to check it worked:** the page Feature-Flags shows the switch and the
people with their own value, and such an account is offered "Online bezahlen"
at the end of a visit.

Look at the people the page lists, too. Right after this deploy there should
be none: only this admin app sets the value. Have the admin confirm that each
one listed was switched on by an admin (the person's audit log names who); set
any other back to "Wie alle".

**Already done?** `config/flags` exists, or an admin confirms having switched
it on for the people listed.

**Without it:** nobody can start an online payment. Payments already started
still settle, and every other method is unaffected. Nothing to do where
`web.paymentMethodsWeb` doesn't list `wallee_web`.

**Staging vs prod:** staging keeps production's value for everyone, so that a
smoke run shows what production does. While production is off, switch it on
for the smoke test accounts only. Compare with:

```bash
npx tsx scripts/compare-feature-flags.ts
```
