# Port blocks (parallel test isolation)

For automated test runs the Firebase emulator suite needs unique ports per
concurrent run. The default emulator config in [`firebase.e2e.json`](../firebase.e2e.json)
uses one fixed port set (firestore=8180, auth=9199, functions=5101); two
test runs colliding on those ports cause the second to fail with
`Could not start … port taken`. This is especially common in WSL2, where
ports bound by Windows or another distro can transparently appear in use.

`scripts/port-block.ts` is a tiny broker that picks the first free
**block** of CI ports, generates an offset Firebase config for that
block, sets the emulator port env vars, and exec's the wrapped command.
The lock socket is held for the lifetime of the broker process — when
the child exits, the kernel releases the socket. Crash-safe; no stale
lock files.

The broker also runs `npx tsx scripts/generate-env.ts` on first-level
invocations, before acquiring a block — *if* the operations repo
(`../machine-auth-operations/config.jsonc`, or
`$OPERATIONS_CONFIG_DIR/config.jsonc`) is present. A stale `.env`
(e.g. a new param added to the operations config that hasn't
propagated to `functions/.env.local`) makes Firebase prompt
interactively for the missing value during emulator startup, and the
test hangs forever — the auto-regen prevents that for local dev.

On CI runners that don't clone the operations repo, the broker logs
`[port-block] No operations config at … — falling back to checked-in
.env.test fixtures` and copies the committed `.env.test` files
(`functions/.env.test`, `web/apps/{checkout,admin,mcp}/.env.test`) into the
runtime paths the emulator and Vite expect (`functions/.env.local`,
`web/apps/{checkout,admin,mcp}/.env.development`). Any pre-existing file at
the destination is moved to a `.port-block-backup` sibling and
restored when the broker exits, so this is safe to invoke on a
developer machine that happens to lack the operations repo. Nested
broker invocations skip the regen entirely — the parent already
handled it.

Independent of the operations-repo check, every first-level invocation
also materializes a test `functions/.secret.local` (backed up and
restored the same way). Unlike the env fixtures this is *not* a
CI-only fallback: the functions emulator resolves any `defineSecret`
missing from `.secret.local` against Cloud Secret Manager, so an
authenticated developer machine — precisely the machine that *does*
have the operations repo — would otherwise run tag-crypto e2e tests
against production keys while CI (unauthenticated, `.env.test`
fallback) stays green. The pinned names live in
`FUNCTION_SECRET_NAMES` in `scripts/port-block-secrets.ts`.

## Updating test fixtures

The `.env.test` files contain only dummy / public values (test crypto
keys, `re_test_fake_*` Resend keys, placeholder gateway
keys, fake-API Firebase emulator config). They are committed to git so
CI runners can boot the emulator suite + Playwright without the
operations repo. When the operations config gains a new param, two
things must happen:

1. Add the new key to `TEST_FIXTURE_CONFIG` (or
   `TEST_FIXTURE_OVERRIDES`, if it's a secret) in
   [`scripts/generate-env.ts`](../scripts/generate-env.ts).
2. Regenerate and commit the fixtures:

   ```bash
   npx tsx scripts/generate-env.ts --emit-test-files
   git add functions/.env.test web/apps/*/.env.test
   ```

When functions code gains a new `defineSecret(...)`, its name must
also be added to `FUNCTION_SECRET_NAMES` in
[`scripts/port-block-secrets.ts`](../scripts/port-block-secrets.ts) so
test runs pin it instead of letting the emulator fetch it from Cloud
Secret Manager — `scripts/port-block.test.ts` fails if the list falls
behind the `defineSecret` calls in `functions/src`.

CI fails fast if the committed fixtures don't match what
`--emit-test-files` produces — see the `Verify .env.test fixtures are
fresh` step in [`.github/workflows/test.yml`](../.github/workflows/test.yml).
The dedicated `e2e` workflow job then runs `npm run test:web:e2e` on
every PR (issue #296), so stale screenshot baselines block merge
instead of slipping to `main`.

## Usage

The broker is **mandatory and automatic** for the standard test scripts —
they wrap themselves in `scripts/port-block.ts`. Just run them:

```bash
npm run test:web:integration   # broker fires automatically
npm run test:web:e2e           # broker fires automatically
cd functions && npm run test:integration   # broker fires automatically
```

For other `firebase emulators:exec` invocations (e.g. updating
Playwright snapshots), wrap manually:

```bash
npm run block -- bash -c 'firebase emulators:exec --config "$FIREBASE_E2E_CONFIG" --only firestore,auth,functions "..."'

# Or directly:
npx tsx scripts/port-block.ts -- <command> [args...]
```

The broker is **nesting-safe**: if `PORT_BLOCK` is already set in the
env, it skips acquisition and just exec's the child. So
`npm run block -- npm run test:web:integration` does not double-acquire.

Manual dev (`./dev.sh`, `npm run dev`) is **not** affected — it still
uses the default ports from `firebase.json`. The broker only fronts
emulator-exec test paths.

## Block layout

| Block  | Offset  | Lock port | Firestore | Auth   | Functions |
|--------|---------|-----------|-----------|--------|-----------|
| `dev`  | 0       | n/a       | 8080      | 9099   | 5001      |
| (e2e default) | 0 | n/a       | 8180      | 9199   | 5101      |
| `ci-1` | +10000  | 14040     | 18180     | 19199  | 15101     |
| `ci-2` | +20000  | 24040     | 28180     | 29199  | 25101     |
| `ci-3` | +30000  | 34040     | 38180     | 39199  | 35101     |
| `ci-4` | +40000  | 44040     | 48180     | 49199  | 45101     |
| `ci-5` | +50000  | 54040     | 58180     | 59199  | 55101     |

The Hosting emulator (5150+offset) runs only for the MCP app's e2e suite
(ADR-0055). `scripts/port-block-hosting.ts` takes its config from the `mcp`
target in `firebase.json`, so the tests meet the rewrites and headers that get
deployed, on the app's e2e build (`web/apps/mcp/dist-e2e`).

Each block also pins the emulator hub to 4410+offset and the logging
emulator to 4510+offset. These are deliberately not firebase's defaults
(4400/4500): ci-1's logging port would then be 14500, the default port
of xpra, whose `xpra-server.socket` listens there wherever xpra is
installed and makes every ci-1 run fail with "Logging Emulator, port
taken". The Eventarc (4610), Cloud Tasks (4710) and Firestore websocket
(4810) ports are pinned the same way: two runs starting in the same second
used to take the same defaults, and one of them failed.

Block list is in [`scripts/port-blocks.json`](../scripts/port-blocks.json) —
add more blocks there if you need higher concurrency.

## What the broker exports

When a block is acquired, the wrapped command sees these env vars:

| Var | Example value | Used by |
|---|---|---|
| `PORT_BLOCK` | `ci-1` | Logging, debugging |
| `PORT_OFFSET` | `10000` | Anything that needs the raw offset |
| `FIREBASE_E2E_CONFIG` | `firebase.runtime.ci-1.json` | `scripts/emulator-exec.sh`, `functions/test:integration` |
| `EMULATOR_KILL_PORTS` | `14410,14510,14610,14710,14810,15101,15150,18180,19199,19299` | `scripts/emulator-exec.sh` |
| `EMULATOR_AUTH_PORT` | `19199` | Functions / scripts |
| `EMULATOR_FIRESTORE_PORT` | `18180` | Functions / scripts |
| `EMULATOR_FUNCTIONS_PORT` | `15101` | Functions / scripts |
| `EMULATOR_STORAGE_PORT` | `19299` | Functions / scripts |
| `EMULATOR_HOSTING_PORT` | `15150` | MCP app / functions (ADR-0055) |
| `VITE_EMULATOR_AUTH_PORT` | `19199` | `web/modules/lib/firebase.ts` |
| `VITE_EMULATOR_FIRESTORE_PORT` | `18180` | `web/modules/lib/firebase.ts` |
| `VITE_EMULATOR_FUNCTIONS_PORT` | `15101` | `web/modules/lib/firebase.ts` |
| `VITE_EMULATOR_STORAGE_PORT` | `19299` | `web/modules/lib/firebase.ts` |

The runtime Firebase config (`firebase.runtime.<block>.json`) is removed
when the broker exits.

## Exit codes

| Code | Meaning |
|---|---|
| `<child code>` | Wrapped command exited normally |
| `64` (EX_USAGE) | Missing `--` separator in argv |
| `70` (EX_SOFTWARE) | Internal broker error |
| `75` (EX_TEMPFAIL) | All blocks held — workqueue may retry |
| `78` (EX_CONFIG) | Missing `firebase.e2e.json` or `port-blocks.json` |
| `127` | Failed to spawn child |

The `75` exit is the one to watch for in your workqueue: if every block
is busy, sleep + retry instead of giving up.

## Contract

(b) — services in this distro **only** ever go through the broker for the
isolated test paths. Manual dev keeps the default ports; nothing else
binds the offset port ranges. If you start dev tooling that uses CI port
ranges directly, the broker can no longer guarantee freshness.
