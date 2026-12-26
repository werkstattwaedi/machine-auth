# ADR-0058: Feature Flags in Firestore

**Status:** Accepted

**Date:** 2026-12-24

**Amends:** [ADR-0044](0044-payment-integrations-per-client-type.md) (its operations config still says which methods an environment is set up for; whether a method is offered can now also depend on a flag), [ADR-0056](0056-wallee-online-payment.md) (`wallee_web` is behind the flag `walleeWeb`)

**Applies to:** `shared/src/feature-flags.ts`, `functions/src/feature_flags/`, `web/modules/hooks/use-feature-flags.ts`, `config/flags`, `users/{uid}.featureFlags`, admin → Versionen → Feature-Flags and Personen → Profil, `scripts/compare-feature-flags.ts`

## Context

A feature was either in a release for everyone or it held the release back:

- The payment methods come from the operations config, baked in at build time. Trying one in production meant offering it to everybody, and switching it took a deploy.
- Staging offered unfinished features that production didn't, so a smoke run there no longer showed how the release would behave in production.

ADR-0044 rejected a switch in Firestore as too much for a setting that rarely changes. The need is now a different one: trying a feature with a few people, and releasing it apart from the deploy.

## Decision

1. **A registry in `@oww/shared`** names every flag, with a description, an owner and a date by which it is removed. A flag is off until someone switches it on.
2. **Two places hold values.** `config/flags` is for everyone, `users/{uid}.featureFlags` for one account. The person's own value wins, on or off. A guest gets everyone's value.
3. **One function answers** (`isFeatureEnabled`), for the web apps (`useFeatureFlags`, live) and the functions (`hasFeature`). A badge session can't read the users doc, so the kiosk's session payload carries the account's own values.
4. **The page only shows, the server refuses.** Whatever must not happen while a flag is off is checked in the callable.
5. **A flag gates starting something, never finishing it.** A payment that was started settles whatever the flag says by then, because the money has already moved. A payment page that nobody paid on is not reopened: that would be starting again.
6. **Only two admin callables write the values** (`setFeatureFlag`, `setUserFeatureFlag`). The rules pin both for every client, admins included, so a switch is checked against the registry and audited. `config/flags` is publicly readable: it holds no uid, neither of who switched it nor of whom it is on for, and a flag's id must not give anything away.
7. **Staging keeps production's values for everyone.** An unfinished feature is switched on for a test account only. The same deploy then shows, with an ordinary account, what production will do, and with the test account the new feature. `scripts/compare-feature-flags.ts` checks this before a smoke run.
8. **Flags are temporary.** A unit test fails once a flag's removal date has passed: remove the flag, or decide on a new date. Permanent settings per environment stay in the operations config.
9. **The first flag is `walleeWeb`.** A payment method names its flag in `PAYMENT_METHOD_INFO`. It is offered when the operations config lists it *and* its flag is on for the person.

What a flag can't separate from a release: migrations, rules, indexes, required secrets and changed data shapes. They take effect for everyone, so they must work with the flag off.

## Consequences

**Pros:**
- A feature can be tried in production by one person, and released or withdrawn within seconds, without a deploy.
- Unfinished work can be merged and deployed without holding back a release.
- A smoke run on staging says something about production again.

**Cons:**
- Each flag means two paths to keep working until it is removed.
- The removal test fails on a date, so it can turn an unrelated PR red.
- A server check costs up to two document reads, an open checkout one listener.
- Someone can see a feature disappear while using it. The server refuses the start then, and the page shows the error.

**Tradeoffs:**
- *Firebase Remote Config:* has a console, live updates and percentage rollouts. But browser and server use separate templates, so a flag would be defined twice; server-side evaluation is still in preview; and switching for one person means listing uids in console conditions.
- *GrowthBook, Flagsmith, Unleash and similar:* they add a service to run, or a company in the path of the checkout. We need neither experiments nor their team workflows.
- *A flag in the operations config:* still needs a deploy and can't differ per person.
