# How #872 is being built

Stack (each PR based on the one before):

1. `feat/872-1-cancel-visit` → main
2. `feat/872-2-greeting-screen`
3. `feat/872-3-greeting-rules`
4. `feat/872-4-greeting-editor`

`plan-872.md` says what to build; its *Review corrections* override its earlier
sections, and its *Behaviour rules* are the acceptance criteria.

**The contract** between the parts is `shared/src/greetings.ts` (types, layouts,
built-in texts) plus this table. Change it only together with everyone using it.

| What | Contract |
|---|---|
| `verifyTagCheckout` answer | gains `greeting: KioskGreeting \| null`, present only when the tap lands on the greeting screen |
| `billingCall` `cancelVisit` | `{ checkoutId }` → `{ cancelled: true }`; refusals `failed-precondition` with `details.reason`: `not-open`, `has-costs`, `machine-running`, `payment-pending`, `online-payment-pending` |
| `catalogCall` `saveGreetingRule` | `{ id?: string, rule: GreetingRule }` → `{ id }` |
| `catalogCall` `deleteGreetingRule` | `{ id }` → `{ id }` |
| `catalogCall` `saveGreetingIllustration` | `{ id?: string, name: string, svg?: string, tint?: string }` (no `svg` = rename) → `{ id }`; refusals `invalid-argument` with a German message that names the reason |
| `catalogCall` `deleteGreetingIllustration` | `{ id }` → `{ id }`; in use → `failed-precondition`, `details.rules: string[]` (names) |
| `catalogCall` `saveGreetingSettings` | `GreetingSettings` → `{ ok: true }` |
| `greeting_rules/{id}` | `GreetingRule` + `modifiedBy`, `modifiedAt` |
| `greeting_illustrations/{id}` | `GreetingIllustration` + `modifiedBy`, `modifiedAt` |
| `config/greetings` | `GreetingSettings` |
| `config/greetingsVersion` | `{ version: number }`, incremented by every write above |
| `config/greetingWeather` | `WeatherMeasurement` + `fetchedAt`, `attemptedAt`, function-written; measurement fields null until a first fetch succeeded |
| `tokens/{id}.firstGreetedAt` | Timestamp, function-written |
| `users/{id}.celebratedMembershipId` | string, function-written |

Dates and hours are Europe/Zurich; a "day" is the business day (03:00).
