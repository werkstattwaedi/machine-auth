---
phase: after-deploy
---

# Wallee tells us when a captured online payment is taken back (ADR-0056)

An online payment can be declined after it was captured (`DECLINE`), which
the terminal's webhook registration doesn't cover. Running the registration
script again adds that state to the existing listener.

**What** (needs gcloud credentials for `<project-id>` and
`functions/.env.<project-id>` from `npm run generate-env`):

```bash
npx tsx scripts/wallee-webhook-setup.ts --project <project-id> --dry-run
npx tsx scripts/wallee-webhook-setup.ts --project <project-id>
```

**How to check it worked:** a second dry run finds nothing to change.

**Already done?** The same: the dry run finds nothing to change.

**Without it:** online payments still settle, but one taken back later
raises no alert. Not needed where `wallee.spaceId` is empty.

**Staging vs prod:** the same on both. Whether "Online bezahlen" is offered is
`web.paymentMethodsWeb` in the operations config; the step is harmless while
it isn't. Record it:

```bash
npx tsx scripts/deploy/deploy-record.ts event --env <env> --note "Wallee webhook states for online payments (ADR-0056)"
```
