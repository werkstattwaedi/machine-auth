# Configuration Guide

Complete guide to configuring all components of the machine authentication system for a new environment.

## Operations Repo Pattern

All deployment-specific configuration lives in a separate **operations repo**, not in this repository. A TypeScript generator (`scripts/generate-env.ts`) reads JSON config from the operations repo and generates all `.env` files. See [ADR-0018](adr/0018-json-config-env-generation.md) for the design rationale.

**Setup:**

1. Create your operations repo from the [template](https://github.com/werkstattwaedi/machine-auth-operations-template)
2. Clone it as a sibling named `machine-auth-operations`:
   ```
   workspace/
   ├── machine-auth/                    # this repo
   └── machine-auth-operations/         # your operations repo
       ├── config.jsonc                 # production values
       └── config.local.jsonc           # local dev overrides
   ```
3. Copy template files (drop `.template` suffix), fill in your values
4. Run `npm run generate-env` to generate all `.env` files (also runs automatically via `./dev.sh`)

**What goes where:**

| Location | Contains |
|----------|----------|
| Operations repo `config.jsonc` | Production parameters (Firebase project, web deployment config) |
| Operations repo `config.local.jsonc` | Local dev overrides (emulator URLs, test secrets) |
| Firebase Functions Secrets | Production secrets (`firebase functions:secrets:set`) |
| GCP Secret Manager | Gateway ASCON key |

**Generated files** (all gitignored):

| File | Source | Purpose |
|------|--------|---------|
| `functions/.env.local` | local (merged) | Emulator: params + test secrets |
| `functions/.env.<projectId>` | production | Deploy: params only (secrets via Secret Manager) |
| `web/apps/checkout/.env.development` | local (merged) | Checkout Vite dev server |
| `web/apps/checkout/.env.production` | production | Checkout Vite production build |
| `web/apps/admin/.env.development` | local (merged) | Admin Vite dev server |
| `web/apps/admin/.env.production` | production | Admin Vite production build |
| `web/apps/mcp/.env.development` | local (merged) | MCP app Vite dev server (ADR-0055) |
| `web/apps/mcp/.env.production` | production | MCP app Vite production build |
| `maco_gateway/.env.local` | local (merged) | Local gateway config |
| `scripts/.env` | production | Utility scripts |
| `.firebaserc` | production | Firebase project ID |

See the [template repo README](https://github.com/werkstattwaedi/machine-auth-operations-template) for the complete list of config keys.

> **Emulator secrets gotcha:** `TERMINAL_KEY`, `DIVERSIFICATION_MASTER_KEY`
> etc. are `defineSecret` params. When gcloud credentials are present, the
> Functions **emulator fetches the real Secret Manager values** and ignores
> the test values in `functions/.env.local` — the e2e NFC fixtures
> (encrypted with the test keys) then fail to decrypt with
> "Unexpected PICC tag byte". Fix: keep a `functions/.secret.local`
> (gitignored) mirroring the test-secret block of `.env.local`; the emulator
> prefers it over Secret Manager. CI runners have no gcloud credentials and
> are unaffected.

---

## Table of Contents

- [Linux Serial Device Setup](#linux-serial-device-setup)
- [Firebase Project Setup](#firebase-project-setup)
- [Firebase Functions Configuration](#firebase-functions-configuration)
- [Web App Configuration](#web-app-configuration)
- [Checkout Kiosk Configuration](#checkout-kiosk-configuration)
- [MaCo Gateway Configuration](#maco-gateway-configuration)
- [Factory Provisioning](#factory-provisioning)
- [Particle Cloud Setup](#particle-cloud-setup)
- [Firestore Security Rules](#firestore-security-rules)
- [Environment Checklist](#environment-checklist)

---

## Linux Serial Device Setup

For reliable console connections on Linux, install a udev rule that creates stable device symlinks.

**Problem:** Particle devices appear as `/dev/ttyACM0`, `/dev/ttyACM1`, etc., and the number changes based on plug-in order.

**Solution:** A udev rule creates `/dev/particle_XXXX` where XXXX is the last 4 hex digits of the device serial number.

### Installation

Create `/etc/udev/rules.d/99-particle.rules`:

```
# Particle devices - create symlink with last 4 digits of serial
# e.g., serial 0a10aced202194944a042f04 -> /dev/particle_2f04
SUBSYSTEM=="tty", ATTRS{idVendor}=="2b04", PROGRAM="/bin/sh -c 'echo $attr{serial} | tail -c 5'", SYMLINK+="particle_%c", MODE="0666"
```

Then reload udev rules:

```bash
sudo udevadm control --reload-rules
sudo udevadm trigger
```

### Finding Your Device Serial

With device plugged in:

```bash
udevadm info -a /dev/ttyACM0 | grep serial
# Look for: ATTRS{serial}=="0a10aced202194944a042f04"
# Last 4 digits: 2f04 -> /dev/particle_2f04
```

### Verification

After setting up the rule and plugging in your device:

```bash
ls -la /dev/particle_*
# Should show: /dev/particle_2f04 -> ttyACM0
```

The `./pw console` command automatically detects `/dev/particle_*` devices.

---

## Firebase Project Setup

### 1. Create Firebase Project

1. Go to [Firebase Console](https://console.firebase.google.com/)
2. Click **"Add project"**
3. Enter project name
4. Enable Google Analytics (optional)
5. Create project

### 2. Enable Required Services

In Firebase Console:

1. **Authentication**
   - Go to Authentication > Sign-in method
   - Enable **Google** provider
   - Enable **Email/Password** provider (login uses our own Resend-based 6-digit
     code + magic link flow, but Firebase stores the user in the Email/Password
     provider when `auth.createUser({ email })` runs server-side)
   - Add authorized domain for production (e.g., `your-domain.com`)

2. **Firestore Database**
   - Go to Firestore Database
   - Create database in **production mode**
   - Choose a location (e.g., `us-central`)

3. **Hosting**
   - Go to Hosting
   - Click "Get started" and follow wizard

4. **Functions**
   - Will be automatically enabled when you deploy

### 3. Get Firebase Configuration

1. Go to Project Settings (gear icon) > General
2. Scroll to "Your apps" section
3. Click "Add app" > Web (</>) icon
4. Register app with nickname: `admin`
5. Copy the Firebase configuration values into your operations repo `config.jsonc` under `firebase.*`

### 4. Service Account (for scripts and CI/CD)

1. Go to Project Settings > Service Accounts
2. Click **"Generate new private key"**
3. Download JSON file
4. Store securely - **NEVER commit to git**

---

## Firebase Functions Configuration

Firebase Functions use **secrets** (sensitive values stored in Secret Manager) and **parameters** (non-sensitive config in env files).

### Required Secrets

Set using Firebase CLI:

```bash
firebase login
firebase use <your-project-id>

# Set secrets (will prompt for values)
firebase functions:secrets:set DIVERSIFICATION_MASTER_KEY
firebase functions:secrets:set GATEWAY_API_KEY
firebase functions:secrets:set TERMINAL_KEY
```

**Secret Descriptions:**

| Secret | Description | How to Generate |
|--------|-------------|-----------------|
| `DIVERSIFICATION_MASTER_KEY` | 32-character hex key for tag personalization | `openssl rand -hex 16` |
| `GATEWAY_API_KEY` | API key for MaCo gateway authentication | `openssl rand -hex 32` |
| `TERMINAL_KEY` | Key for SDM encryption/decryption on terminals | `openssl rand -hex 16` |
| `WALLEE_AUTH_KEY` | Wallee application user's authentication key (ADR-0051, ADR-0056) for the configured space | Wallee portal → Account → Application users; a placeholder until a Wallee payment is enabled |

### Required Parameters

Parameters are set in your operations repo `config.jsonc` under `functions.*` and generated into `functions/.env.<projectId>` by `npm run generate-env`.

| Parameter | Description |
|-----------|-------------|
| `DIVERSIFICATION_SYSTEM_NAME` | System name for key diversification (e.g. `OwwMachineAuth`) |
| `KIOSK_ELEVATION_TTL_MS` | Kiosk step-up elevation lifetime in ms (ADR-0041); `functions.kioskElevationTtlMs` in the operations config, empty/absent = 15 min |
| `MCP_ORIGIN` | Address of the MCP server for Claude and its web app (ADR-0055), `https://…` without path; `web.mcpOrigin` in the operations config, empty/absent = switched off |
| `MCP_ACCOUNT_DOMAINS` | Comma-separated mail domains whose accounts may use the MCP server, matched exactly; `web.mcpAccountDomains` in the operations config, empty/absent = every account with the rights |
| `WALLEE_SPACE_ID` / `WALLEE_USER_ID` | Wallee space and application user, for the payment terminal (ADR-0051) and online payment (ADR-0056); `wallee.spaceId` / `wallee.userId`. Environments may share a space. Empty switches both off |
| `WALLEE_TERMINAL_ID` | The terminal's Wallee **backend** id (`Transaction.terminal.id`), not the EP2 terminal id it reports over LTI; `wallee.terminalId`. Empty switches off the terminal only |
| `WALLEE_REFERENCE_PREFIX` | `P` (prod) or `S` (staging): this environment's letter in payment references, so each ignores the other's payments in a shared space; `wallee.referencePrefix`. `P` creates online payments with real money only, `S` with simulated money only. Empty switches Wallee off |

### Verify Configuration

```bash
# List all secrets
firebase functions:secrets:access
```

---

## Web App Configuration

The web apps (checkout, admin and mcp) use `VITE_*` environment variables generated from the operations repo `config.jsonc` into per-app `.env.development` (dev) and `.env.production` (prod) files by `npm run generate-env`.

### Deployment Variables

Beyond Firebase config, the following deployment-specific variables are used:

| Variable | Description | Example |
|----------|-------------|---------|
| `VITE_CHECKOUT_DOMAIN` | Checkout subdomain | `checkout.example.com` |
| `VITE_ADMIN_DOMAIN` | Host of the admin app (`web.adminDomain`). MCP app only: where to link a Google sign-in | `admin.example.com` |
| `VITE_FUNCTIONS_REGION` | Cloud Functions region | `europe-west6` |
| `VITE_LOCALE` | Locale for formatting | `de-CH` |
| `VITE_CURRENCY` | Currency code | `CHF` |
| `VITE_ORGANIZATION_NAME` | Organization name | `My Workshop` |
| `VITE_SMS_LOGIN_ENABLED` | SMS login codes rollout flag (ADR-0031); requires the phone provider enabled on the Firebase project | `true` |
| `VITE_MARKER_LAUNCHER_VISIBLE` | Shows Marker.io's floating "Problem melden" launcher (`web.markerLauncherVisible`). Empty/absent = hidden; the capture is still reachable via the account menu / admin sidebar and Ctrl+Shift+PrintScreen. Set on staging only | `true` |
| `VITE_ENV_LABEL` | Prefix for the browser tab title (`web.envLabel`; the kiosk window/tray title reads the same key). Empty in production | `[staging]` |
| `VITE_PAYMENT_METHODS_KIOSK` / `VITE_PAYMENT_METHODS_WEB` | Payment methods offered per client type, comma-separated ids (`web.paymentMethodsKiosk` / `web.paymentMethodsWeb`, ADR-0044). The functions get the same keys as `PAYMENT_METHODS_*`. Empty = `rechnung,monthly,raisenow`; unknown ids, and `wallee_web` at the kiosk, fail `generate-env`. The list only enables methods: the checkout shows at most an invoice and a pay-now button, in that order (BIL-51, #833). Exception: `raisenow` and `wallee_web` are both shown while both are listed; take `raisenow` out once TWINT works at Wallee (ADR-0056). `wallee_web` also needs its feature flag, switched in the admin app (ADR-0058) | `rechnung,monthly` |


Payment configuration (IBAN, recipient, RaiseNow PayLink) is server-side only — see `PAYMENT_*` and `RAISENOW_PAYLINK_SOLUTION_ID` vars in `functions/.env.*`. The one exception is the per-client method list above, which both sides need: the web apps get it as `VITE_PAYMENT_METHODS_*`, the functions as `PAYMENT_METHODS_*`.

**Important:** The production API key should be **restricted** in Google Cloud Console:
- Application restrictions: HTTP referrers (set to your domain)
- API restrictions: Limit to Firebase APIs only

See [`docs/deployment-checklist.md`](deployment-checklist.md) for full deployment steps.

---

## Checkout Kiosk Configuration

The Electron kiosk (`checkout-kiosk/`) bakes its settings into the binary at build time: `scripts/inject-build-config.mjs` writes `src/build-config.generated.ts` from the operations config (`--prod` / `--env <name>`) or from env vars (dev). Explicit env vars always win.

| Variable | Operations config | Description | Default |
|----------|-------------------|-------------|---------|
| `BRIDGE_KIOSK_URL` | `web.checkoutDomain` | Checkout URL the kiosk loads | `https://localhost:5173/?kiosk` |
| `BRIDGE_BEARER_KEY` | Secret Manager `KIOSK_BEARER_KEY` (per environment) | Kiosk bearer for the kiosk-only callables | empty (dev) |
| `BRIDGE_ENV_LABEL` | `web.envLabel` | Window/tray title prefix | empty |
| `TERMINAL_HOST` | `kiosk.terminal.host` | Wallee A35 payment terminal (LTI, ADR-0051) on the LAN. **Empty = no terminal**: the kiosk doesn't advertise the `payment-terminal` bridge feature and the checkout offers no terminal payment | empty |
| `TERMINAL_PORT` | `kiosk.terminal.port` | LTI TCP port (number or string) | `50000` |
| `TERMINAL_POS_ID` | `kiosk.terminal.posId` | `posId` sent with every LTI request; the terminal accepts any value, it only identifies the till in the terminal's logs | `KIOSK-01` |

For local development without the A35, run the simulator and point the kiosk at it:

```bash
npx tsx checkout-kiosk/scripts/lti-sim.ts --scenario approve   # or decline, abort-before-card, hang, drop, …
TERMINAL_HOST=127.0.0.1 npm run start:kiosk -w checkout-kiosk
```

LTI has no authentication: anyone on the LAN can reach port 50000. Restrict it to the kiosk (VLAN or firewall rule) where possible.

---

## MaCo Gateway Configuration

The MaCo gateway uses a secret stored in **Google Cloud Secret Manager** (separate from Firebase Functions secrets).

### Secrets

| GCP Secret | Description | How to Generate |
|------------|-------------|-----------------|
| `GATEWAY_ASCON_MASTER_KEY` | ASCON encryption key between terminal and gateway | `openssl rand -hex 16` |
| `GATEWAY_FIRESTORE_SA` | Service-account JSON key for the label print worker (Firestore listener). Only needed when a printer host is configured. | See "Label printing" below |

This is distinct from the Firebase Functions secrets:
- `GATEWAY_ASCON_MASTER_KEY` — shared secret for ASCON-encrypted communication between the terminal firmware and the gateway
- `DIVERSIFICATION_MASTER_KEY` — master key for NTAG 424 key diversification (Firebase Functions secret)
- `TERMINAL_KEY` — key for SDM encryption/decryption on terminals (Firebase Functions secret)

### Set the Secret

```bash
gcloud config set project <your-project-id>

# Create the secret
echo -n "YOUR_HEX_KEY" | gcloud secrets create GATEWAY_ASCON_MASTER_KEY --data-file=-

# Or update an existing secret
echo -n "YOUR_HEX_KEY" | gcloud secrets versions add GATEWAY_ASCON_MASTER_KEY --data-file=-
```

### Label printing (Firestore print worker)

The admin web app enqueues label print jobs to the `printJobs` Firestore
collection; the gateway picks them up via a Firestore listener and drives the
Brother label printer. This needs two things, **only when a printer is
configured**:

1. **Printer host** in the operations config — `gateway.printerHost`
   (falls back to the legacy `electron.printerHost`), e.g.
   `labeler.internal:9100`. When unset, `deploy-gateway.ts` skips the print
   worker entirely.
2. **A service-account key** with Firestore access, stored in Secret Manager
   as `GATEWAY_FIRESTORE_SA`. The deploy writes it to the Pi as
   `service-account.json` and points `GOOGLE_APPLICATION_CREDENTIALS` at it.

```bash
# One-time: create a dedicated service account with Firestore (datastore)
# access. Firestore has no per-collection IAM, so this grants full-DB
# read/write — use a dedicated, revocable account.
gcloud iam service-accounts create maco-gateway-printer \
  --display-name="MaCo Gateway print worker"
gcloud projects add-iam-policy-binding <your-project-id> \
  --member="serviceAccount:maco-gateway-printer@<your-project-id>.iam.gserviceaccount.com" \
  --role="roles/datastore.user"

# Mint a key and store the JSON in Secret Manager.
gcloud iam service-accounts keys create /tmp/maco-gateway-printer.json \
  --iam-account=maco-gateway-printer@<your-project-id>.iam.gserviceaccount.com
gcloud secrets create GATEWAY_FIRESTORE_SA --data-file=/tmp/maco-gateway-printer.json
rm /tmp/maco-gateway-printer.json   # the key now lives only in Secret Manager
```

### Heartbeat and device status (ADR-0045)

The gateway posts its own status and that of every terminal it hears from
to the `api` function's `/device-status` route every 5 minutes, around the
clock, and at once when a terminal drops out, comes back or reboots. That
heartbeat also keeps the `api` function warm (it replaced the opening-hours
warm ping of [ADR-0037](adr/0037-keep-warm-pings.md); `gateway.warmSchedule`
is no longer read). The gateway reports under `GATEWAY_ID` (operations
config `gateway.id`, optional — default: the Pi's host name). Status lands
in `maco/{deviceId}/status/current` and `gateways/{id}/status/current`; see
[ADR-0045](adr/0045-deploy-record.md) for the write budget and the alerts.

### Local Development

For local development, the gateway reads `MASTER_KEY` from `maco_gateway/.env.local` (generated by `npm run generate-env` from `config.local.jsonc`).

---

## Factory Provisioning

The factory console (`./pw factory-console`) provisions devices with two secrets. These are loaded automatically based on the mode:

### Secret Mapping

| Factory env var | Local source | GCP Secret Manager |
|----------------|-------------|-------------------|
| `FACTORY_GATEWAY_SECRET` | `.env.local` → `MASTER_KEY` | `GATEWAY_ASCON_MASTER_KEY` |
| `FACTORY_NTAG_KEY` | `.env.local` → `TERMINAL_KEY` | `TERMINAL_KEY` |

### Local Dev (default)

```bash
./pw factory-console
```

Reads secrets from generated `maco_gateway/.env.local`.

### Production

```bash
./pw factory-console --prod
```

Fetches secrets from Google Cloud Secret Manager. Requires `gcloud` CLI installed and authenticated with access to the project.

---

## Particle Cloud Setup

The system integrates with Particle IoT for device management.

### 1. Create Particle Product

1. Go to [Particle Console](https://console.particle.io/)
2. Create a new **Product**
3. Note the **Product ID** or **Product Slug** (needed for configuration)

### 2. Configure Webhook

The gateway sends requests to Firebase Functions. Configure the Particle webhook:

```json
{
  "event": "terminalRequest",
  "url": "https://<region>-<project-id>.cloudfunctions.net/api",
  "requestType": "POST",
  "noDefaults": true,
  "rejectUnauthorized": true,
  "headers": {
    "Authorization": "Bearer <YOUR_GATEWAY_API_KEY>"
  },
  "responseTemplate": "{{PARTICLE_PUBLISHED_AT}}"
}
```

**Deploy webhook:**

```bash
particle webhook create <path-to-webhook.json>
```

### 3. Add Devices to Product

1. Flash firmware to Photon 2 device
2. Claim device to your Particle account
3. Add device to your product

### 4. Register Terminals

Terminal registration is manual: create a `maco/{deviceId}` doc in Firestore
(fields `name`, `hwRevision`) with the Particle device ID as the doc ID. The
former admin-API import from Particle Cloud was retired together with the
`PARTICLE_TOKEN` secret.

---

## Firestore Security Rules

**Location:** `firestore/firestore.rules`

Security rules use Firebase Auth **custom claims** for role-based access. The `syncCustomClaims` Cloud Function trigger syncs the `roles[]` field from user documents to Auth custom claims, so rules can check `request.auth.token.admin == true`.

**Deploy rules:**

```bash
firebase deploy --only firestore:rules
```

**After deploying:** Existing admin users need their custom claims set. Re-save their user doc to trigger `syncCustomClaims`, or set claims manually via Firebase Admin SDK.

---

## Environment Checklist

Use this checklist when setting up a new environment:

### Operations Repo

- [ ] Operations repo created from [template](https://github.com/werkstattwaedi/machine-auth-operations-template)
- [ ] Cloned as sibling: `machine-auth-operations/`
- [ ] `config.jsonc` configured (copy from template, fill in production values)
- [ ] `config.local.jsonc` configured (copy from template, review dev defaults)
- [ ] `npm run generate-env` runs successfully

### Firebase

- [ ] Firebase project created
- [ ] Authentication enabled (Google + Email/Password providers)
- [ ] Mail templates published from the operations repo (`npm run email:publish -- --env prod`, see its `email/README.md`); `functions.resendTemplateEnv` set in `config.jsonc` (ADR-0046)
- [ ] Firestore database created
- [ ] Hosting enabled
- [ ] Service account key downloaded (for scripts/CI)

### Firebase Functions

- [ ] All secrets set via `firebase functions:secrets:set`
- [ ] Functions deployed: `npm run deploy:functions`

### Web App

- [ ] Production API key restricted in Google Cloud Console
- [ ] Both web apps built and deployed: `firebase deploy --only hosting:checkout,hosting:admin`
- [ ] First admin user created with `roles: ['admin']`
- [ ] Custom claims set for admin user (via `syncCustomClaims` trigger)

### MaCo Gateway

- [ ] `GATEWAY_ASCON_MASTER_KEY` set in Google Cloud Secret Manager

### Particle Cloud

- [ ] Product created
- [ ] Webhook created and deployed
- [ ] Test device added to product
- [ ] Terminals registered as `maco/{deviceId}` docs in Firestore

### Security

- [ ] Firestore security rules deployed (custom claims-based)
- [ ] Service account keys stored securely (not in git)
- [ ] Firebase secrets set (not in `.env` files)
- [ ] Production API key restricted

---

## Troubleshooting

### "Secret not found" error

Ensure secrets are set:
```bash
firebase functions:secrets:access
```

### "Missing Firebase configuration"

Check that the operations repo is cloned as a sibling and env files are generated:
```bash
npm run generate-env  # Should list all generated files
cat .firebaserc       # Should show your project config
```

### "Permission denied" in Firestore

Check Firestore security rules. In development, you can temporarily use test mode rules (but **never in production**).

### Scripts can't access Firebase

Verify authentication:
```bash
# Using service account
export GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json

# Or using gcloud
gcloud auth application-default login
```

### Admin UI can't connect to functions

Check CORS configuration in `functions/src/admin-api.ts` - should have `cors: true`.

For emulators, ensure you're using the correct URL (127.0.0.1, not localhost).

---

## Related Documentation

- [Operations Template](https://github.com/werkstattwaedi/machine-auth-operations-template) - Setup guide for new deployments
- [Deployment Checklist](deployment-checklist.md)
- [Compilation Guide](compile.md)
- [CLAUDE.md](../CLAUDE.md) - Development patterns and architecture
