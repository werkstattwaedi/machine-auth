# Machine Authentication System - AI Context Documentation

**Note:** This document provides AI-specific development context (patterns, commands, gotchas). For architectural decisions and requirements, see [`docs/`](docs/README.md).

Domain-specific invariants, testing, and operations rules live in companion rule files (loaded on demand in Antigravity via `.agents/rules/` and always imported in Claude Code via `@` in `CLAUDE.md`):
- [`.agents/rules/billing-and-commerce.md`](.agents/rules/billing-and-commerce.md) — catalog import, price-list QR, payment methods, billing & corrections, Wallee terminal, transactional mail
- [`.agents/rules/auth-privacy-and-ops.md`](.agents/rules/auth-privacy-and-ops.md) — member identity, login rate limits, kiosk step-up, usage groups, permission grants, edoobox courses, data protection/statistics, deploy record & deploy steps, client version gate, staging test hooks
- [`.agents/rules/testing-and-dependencies.md`](.agents/rules/testing-and-dependencies.md) — pre-commit & CI test suites, port-block broker, Playwright screenshots, staging smoke run, Firestore emulator gotchas, dependency maintenance exceptions

## Project Overview

This is a comprehensive IoT machine authentication system featuring secure NFC-based access control, usage tracking, and cloud synchronization. The system uses NTAG424 DNA NFC tags for secure mutual authentication.

### System Components

| Component | Location | Description |
|-----------|----------|-------------|
| **MACO Firmware** | `maco_firmware/` | Pigweed-based firmware (Bazel build) |
| **Functions** | `functions/` | Firebase Cloud Functions (TypeScript) |
| **Web (Checkout)** | `web/apps/checkout/` | Public checkout app (React + Vite + shadcn/ui) |
| **Web (Admin)** | `web/apps/admin/` | Admin dashboard (React + Vite + shadcn/ui) |
| **Web (Shared)** | `web/modules/` | Shared Firebase, hooks, UI components |
| **Shared TS** | `shared/` | `@oww/shared` — SDK-agnostic types/helpers consumed by web, functions, and the Electron kiosk. See [ADR-0027](docs/adr/0027-shared-typescript-package.md). |
| **Checkout Kiosk** | `checkout-kiosk/` | Electron hardware bridge (NFC today; printer next per #313/#314) |
| **Gateway** | `maco_gateway/` | Python pw_rpc proxy (ASCON + Firebase) |

**Component-specific documentation:**
- [`maco_firmware/CLAUDE.md`](maco_firmware/CLAUDE.md) (symlinked as `maco_firmware/AGENTS.md`) - Pigweed patterns, building, architecture
- [`web/modules/CLAUDE.md`](web/modules/CLAUDE.md) (symlinked as `web/modules/AGENTS.md`) - Shared web module patterns
- [`third_party/particle/CLAUDE.md`](third_party/particle/CLAUDE.md) - Particle Pigweed backends

### Build Commands (MACO Firmware)

**For AI assistants - always use `./pw`:**

```bash
./pw build host       # Build simulator (no IDE change)
./pw build p2         # Build P2 firmware (no IDE change)
./pw flash            # Flash to device
./pw build asan       # Address Sanitizer
./pw factory-flash    # Flash factory test firmware
./pw factory-console  # Factory test TUI (interactive checklist)
```

**For human developers:**
- `bazel build ...` → Updates IDE compile_commands to match target
- `./pw ...` → No IDE changes (use for flash, sanitizers)

See [`docs/adr/0009-local-build-flash-tooling.md`](docs/adr/0009-local-build-flash-tooling.md) for details.

### Worktrees

`git worktree add` leaves all submodules uninitialized (0 bytes), so web/functions/kiosk worktrees are lightweight by default. Bootstrap a fresh worktree with `scripts/wt-init.sh`:

```bash
scripts/wt-init.sh             # JS/TS workspaces + generate-env (no submodules)
scripts/wt-init.sh --firmware  # Firmware/gateway build submodules via --reference (skips 3.5 GB particle docs)
scripts/wt-init.sh --all       # Both JS/TS workspaces and firmware submodules
```

Scripts resolve `machine-auth-operations` automatically via `OPERATIONS_CONFIG_DIR`, direct sibling, or main-checkout sibling (`git rev-parse --git-common-dir`), so worktrees at any nesting depth work without extra env config.

### Documentation Structure

- **`docs/`**: Structured project documentation
  - `docs/spec/`: Product spec — what the product does, as one-sentence rules with permanent ids (`MEM-3`). See below.
  - `docs/config.md`: Complete configuration guide for new environments
  - `docs/compile.md`: Firmware build instructions
  - `docs/adr/`: Architecture Decision Records
  - `docs/requirements/`: Product requirements and specifications
  - `docs/ideas/`: Exploration, brainstorming, future work

**When to update docs:**
- Update `docs/spec/` in the same PR whenever user-visible behaviour changes (rule added, changed or retired), and fill the PR's `Spec:` line
- Create an ADR when making significant architectural decisions
- Update `docs/ideas/backlog.md` when discovering future work
- Update component `CLAUDE.md` / `AGENTS.md` files (or `.agents/rules/`) for development patterns
- Don't over-document - focus on "why" for non-obvious decisions

**Product spec** (ADR-0047, `docs/spec/README.md`): rules are one sentence, behaviour not wording, ending in their source (`— ADR-0042, #730`); ids are never renumbered or reused (retired ids go under `## Retired`). **Spec first:** when a change touches an area the spec doesn't cover yet, the branch's first commit writes down what the code does there today (`docs/spec/` only, no code; a bug is not a rule) — then the change follows and reads as a diff to the spec. The plan's *Spec* section has both parts (*As is*, *Change*). **All spec judgement goes to the `spec-expert` agent** (`.claude/agents/spec-expert.md` / `.agents/agents/spec-expert.md`, Opus at high effort in Claude Code; the PR workflow runs Fable): deriving rules from code, wording a change's rules, assessing behaviour, the check, audits — don't do it inline. Every PR description has exactly one `Spec:` line — `Spec: MEM-3 (added), BIL-7 (changed)` (ranges: `CHK-1..12 (added)`; a rule written down and then changed in one PR appears under both) or `Spec: none — <reason>` — enforced by `.github/workflows/spec-line.yml` (`scripts/check-spec-line.ts`). Run `/spec-check` (or the `spec-check` skill) before pushing a behaviour change; the Spec check workflow runs the same procedure (`.claude/spec-check.md`) when a PR opens or is pushed to and on a `/spec-check` comment, and is advisory (same-repo branches only — fork heads are never checked out with secrets). Don't lock product rules in with tests that string-match UI copy — the rule goes into the spec; tests cover logic and layout.

### How It Works

1. User presents NTAG424 tag to NFC reader on machine terminal
2. Terminal authenticates tag using mutual authentication (3-pass AES-128)
3. Backend verifies user permissions and creates/returns session
4. Machine activates relay to enable equipment
5. Usage data tracked locally and synced to cloud
6. Sessions closed via UI, self-checkout (NFC tag tap on phone via SDM), timeout, or new tag

## Cloud Integration

### Firebase Operations Budget

Firestore Spark (free) plan: **50K reads / 20K writes / 20K deletes per day** ([pricing](https://firebase.google.com/docs/firestore/pricing)). Blaze overage is ~$0.06 per 100K extra reads, so an occasional spike costs cents, not dollars.

Posture: rely on the Firebase usage dashboard. If a single day breaches the quota, investigate the offending path and fix that one query — do not pre-emptively add caching layers.

Design decisions that already help keep ops down:
1. Terminal-side permission checking after session established
2. Local session caching
3. Batch usage uploads
4. Future: Session broadcasting between devices

For onSnapshot accounting see [issue #147](https://github.com/werkstattwaedi/machine-auth/issues/147) — concurrent identical listeners share a single watch stream; the dominant cost is sequential remounts paying the initial fetch.

### Firebase Functions

All code in `functions/`

```bash
cd functions/
npm run build          # Build
npm run serve          # Local emulator
npm run test           # All tests
npm run deploy         # Deploy (wraps firebase deploy + bundles @oww/shared)
```

Deploy uses `scripts/deploy/deploy-functions.ts` to pack `@oww/shared` and rewrite
`functions/package.json` to a `file:` ref before invoking
`firebase deploy --only functions`. See [ADR-0027](docs/adr/0027-shared-typescript-package.md).

**Clean rebuild if stale:**
```bash
rm -rf lib/ && npm run build
```

`lib/` and `shared/dist` survive branch switches, and the pre-commit hook runs *every* compiled unit test under `lib/` — after checking out a branch with fewer sources, `rm -rf functions/lib shared/dist` first, or the hook fails on a test whose source no longer exists.

### Firestore Schema

See `firestore/schema.jsonc` for complete structure.

**Key Collections:**
- `users/{userId}`: User profiles (doc ID == Firebase Auth UID; see `auth/create-user.ts`, `auth/set-custom-claims.ts` — holds for managed members too)
- `tokens/{tokenId}`: NFC tag registrations (top-level, tokenId = tag UID)
- `authentications/{authId}`: Tag authentication state (3-pass mutual auth)
- `usage/{usageId}`: Machine usage records
- `checkouts/{checkoutId}`: Payment/checkout records
- `machine/{machineId}`: Machine definitions
- `maco/{deviceId}`: Terminal device registrations
- `permission/{permissionId}`: Permission definitions

**CRITICAL: Always use DocumentReferences, not string paths**

```typescript
// Correct
await sessionRef.set({ userId: userDoc.ref });

// Wrong
await sessionRef.set({ userId: `/users/${userId}` });
```

**TTL retention contracts** (Firestore TTL policies in `firestore/firestore.indexes.json`):
- `loginCodes.expiresAt`: created + 5 min — auto-deletes consumed/expired magic-link codes.
- `authentications.ttlAt`: created + 5 min for in-progress auth; cleared (set to `null`) on successful completion. Completed records are retained until the yearly 3-year retention trim (ADR-0038), not indefinitely.

### Canonical Firestore access (web apps)

All web reads and writes go through the typed builders in
`web/modules/lib/firestore-helpers.ts`. The hooks (`useDocument`,
`useCollection`) and the mutation API (`useFirestoreMutation`) accept
typed `DocumentReference<T>` / `CollectionReference<T>` only — string
paths are not accepted. Doc shapes live in
`web/modules/lib/firestore-entities.ts`. See
[`docs/adr/0023-canonical-firestore-access.md`](docs/adr/0023-canonical-firestore-access.md).

```tsx
import { useDb } from "@modules/lib/firebase-context"
import { userRef, machinesCollection } from "@modules/lib/firestore-helpers"
import { useDocument, useCollection } from "@modules/lib/firestore"
import { useFirestoreMutation } from "@modules/hooks/use-firestore-mutation"

function MyPage({ userId }: { userId: string }) {
  const db = useDb()
  const { data: user } = useDocument(userRef(db, userId))
  const { data: machines } = useCollection(machinesCollection(db))
  const { update } = useFirestoreMutation()

  // Writes that point at another doc use the typed helpers too:
  return <Button onClick={() => update(userRef(db, userId), { foo: "bar" })} />
}
```

Do not redefine `*Doc` types inline — import them from
`@modules/lib/firestore-entities`.

## Local Development

One-command startup:

```bash
./dev.sh    # Installs deps, builds, starts emulators + both web apps
```

Or manually:

```bash
npm run dev              # Emulators + checkout + admin dev servers
npm run dev:checkout     # Checkout dev server only
npm run dev:admin        # Admin dev server only
npm run dev:gateway      # Gateway (separate terminal)
npm run seed             # Seed emulator with test data
```

**Services:**
- Emulator UI: http://localhost:4000
- Functions: http://localhost:5001
- Checkout app: https://localhost:5173
- Admin app: https://localhost:5174
- Hosting: http://localhost:5050
- Gateway: localhost:5000

## Web Application

npm workspace with two React SPAs and shared modules (Vite + TanStack Router + shadcn/ui + Tailwind):

- `web/apps/checkout/` — Public checkout, user self-service (`@oww/checkout`)
- `web/apps/admin/` — Admin dashboard (`@oww/admin`)
- `web/modules/` — Shared Firebase, hooks, UI components (`@oww/modules`)

```bash
cd web
npm install               # Installs all workspace deps
npm run build             # Builds all workspaces
npm run dev:checkout      # https://localhost:5173
npm run dev:admin         # https://localhost:5174
```

**Key Patterns:**
- Client-side Firestore (no custom backend)
- Account claiming (pre-create users, link on sign-in)
- Three access modes: public (token/NFC), authenticated (email sign-in), admin
- Role-based access (`admin`, `vereinsmitglied`)
- German UI throughout
- Firebase Auth custom claims for Firestore security rules

**Stale `@oww/shared` in the Vite dev server:** after adding an export to `shared/` (and rebuilding it), the e2e / `npm run dev` servers can still serve the previous pre-bundle from `web/apps/*/node_modules/.vite` — the page then fails with `<newExport> is not a function` while `npm run build` passes. Delete those `.vite` directories (or start Vite with `--force`) before running e2e locally.

**Async mutations:** All async writes go through `useAsyncMutation` (or
`useFirestoreMutation` for typed Firestore writes — it delegates).
The hook owns the toast; callers MUST NOT add their own `toast.error`
after `await mutate(...)`. On failure the hook re-throws, so callers
short-circuit and MUST NOT advance UI state. Failures fire telemetry
to `logClientError`. See [ADR-0025](docs/adr/0025-async-mutation-error-handling.md).

**Calling Cloud Functions:** Web callables are grouped into four domain
dispatchers (`authCall`, `membershipCall`, `billingCall`, `catalogCall`) to
share warm instances and cut cold starts (#277). Call them through
`rpcCallable(functions, group, method)` from `@modules/lib/rpc` — it mirrors
`httpsCallable` (you still `await fn(payload)` and read `.data`). Do NOT call
`httpsCallable` directly for these; the individual function names no longer
deploy. The method string must match a key in that dispatcher's `HANDLERS` map
(`functions/src/*/dispatcher.ts`). The one exception is `logClientError`, which
stays a standalone `httpsCallable`. All functions run in `europe-west6`
(`getFunctions(app, "europe-west6")`). See
[ADR-0028](docs/adr/0028-grouped-callable-dispatchers.md).

**Deploy:**
```bash
firebase deploy --only hosting           # Both sites
firebase deploy --only hosting:checkout  # Checkout only
firebase deploy --only hosting:admin     # Admin only
```

See [`docs/deployment-checklist.md`](docs/deployment-checklist.md) for production deployment steps.

## Implementation Guidelines

**When encountering blockers:**

If an issue requires a significant workaround (global state hacks, skipping functionality, architectural compromises), **stop and discuss it** instead of implementing the workaround. Explain:
1. What you're trying to do
2. What's blocking you
3. What workaround you'd consider and its downsides

This allows deciding together whether to accept the workaround, find a better solution, adjust the design, or defer the feature.

**GitHub native PR stacks:**
- Inspect stacks with `gh api repos/werkstattwaedi/machine-auth/stacks/<n>` (`gh pr view` / `gh issue view` cannot resolve stack numbers).
- Merge stacked PRs bottom-up via `gh api -X PUT repos/werkstattwaedi/machine-auth/pulls/<n>/merge-async -f merge_method=merge -f merge_action=direct_merge` (`gh pr merge` is refused on stacked PRs), waiting for each PR to merge and the next PR to retarget/rebase before merging it.
- Stacked PRs not targeting `main` do not auto-trigger the Tests workflow — dispatch manually with `gh workflow run test.yml --ref <branch> -f update_snapshots=false`.

## Codestyle

**Copyright Header (all new files):**

```cpp
// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT
```

- Google C++ style guide
- `snake_case` file naming
- Comments describe **why**, not what changed
- Avoid generic "Manager" suffixes
