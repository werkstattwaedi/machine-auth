# Scripts

CLI tools for device provisioning and configuration. User/token management has moved to the web UI.

## Scripts

| Script | Purpose | Requires |
|--------|---------|----------|
| `setup-device.ts` | Provision a Particle P2 device (product, Wi-Fi) | USB-connected device |
| `sync-device-config.ts` | Sync machine config from Firebase → Particle ledger | Firebase + Particle creds |
| `seed-emulator.ts` | Populate Firebase emulator with test data | Running emulators |
| `seed-greetings.ts` | Write the initial kiosk greetings and pictures; creates only what is missing | ADC |
| `compile-greeting-illustrations.ts` | Compile `seed-data/greetings/motive.html` into the committed greeting pictures | — |
| `compare-feature-flags.ts` | Compare the feature flags for everyone on staging with production, read-only (ADR-0058) | ADC |
| `deploy/` | The deploy tooling — every deploy path, preflight, release, deploy record; [its README](deploy/README.md) lists what every deploy does, in order | — |
| `predeploy.sh` | Build every deployable artifact by hand, deploy nothing (`npm run predeploy`) — no deploy runs it | firebase, bazelisk, gcloud |
| `check-deploy-line.ts` | CI: the PR's `Deploy:` line names exactly the step files it adds (ADR-0049) | — |
| `verify/` | Unified interactive browser core, offscreen video/still recorder, full-seam emulator harness & offline HTML renderer (`npm run verify`, `npm run verify:page`, ADR-0059) | Emulators, Playwright |
| `wq-media.ts` | Publish `.verify/` walkthroughs and `/design-session` mockups via `gh 2.99+ --attach` (`user-attachments` inline video/stills) or the `workqueue-media` orphan branch fallback (`npm run verify:publish`) | `gh 2.99+` / Workqueue App / `GH_TOKEN` |
| `check-walkthrough.ts` | CI: every PR touching UI, kiosk renderer, PDFs, or `email-contract.ts` carries a `## Walkthrough` or `Walkthrough: none — <why>` (ADR-0059) | — |
| `release-walkthroughs.ts` | List merged UI PR walkthroughs since the last deploy tag (`needsReleaseWalk`) for Step 0 of `/verify-dossiers` (`npm run walkthrough:release`) | `gh` |
| `dossier/invariants.ts` | Run the domains' invariant suites and record the outcome for the release report (`npm run dossier:invariants`) | Emulators |
| `compile-release-dossier.ts` | Compile Step 0 `.dossier/changes/`, domain `journeys.json` + `verdict.json`, `invariants.json`, and `release-walkthroughs.json` into `.dossier/release-dossier.html` + `.dossier/verified-head.json` (`npm run dossier:compile`) | — |

## Setup

Most environment variables are generated automatically from the operations repo config:

```bash
npm run generate-env   # from project root — generates scripts/.env
```

For scripts that need credentials (`sync-device-config.ts`, `setup-device.ts`), create `scripts/.env.local` with your personal tokens:

```bash
cd scripts
cp .env.template .env.local   # Fill in credentials
```

### Environment Variables

`scripts/.env` (auto-generated from operations config):
- `FIREBASE_PROJECT_ID`, `PARTICLE_PRODUCT_ID`, and all `VITE_*` vars

`scripts/.env.local` (manually maintained, gitignored):
- `PARTICLE_TOKEN`: Get with `particle token create`
- `PARTICLE_PRODUCT_NAME`: Product name (for device setup)
- `WIFI_SSID` / `WIFI_PASS`: Wi-Fi credentials (for device setup)
- `GOOGLE_APPLICATION_CREDENTIALS` (optional): Service account key path

### Firebase Authentication

**Option A: Service Account Key**
Download from Firebase Console > Project Settings > Service Accounts. Set path in `.env`.

**Option B: Application Default Credentials (local dev)**
```bash
gcloud auth application-default login
gcloud config set project oww-maco
```

## Usage

```bash
# Provision a new Particle device (USB, listening mode)
npm run setup-device

# Sync device config to Particle Cloud
npm run sync-config -- <device-id>

# Seed emulator (from root, emulators running)
npm run seed
```

## What moved to the web UI

- **User management** (listing, editing) → web admin panel
- **Token management** (adding, deactivating) → web admin panel
