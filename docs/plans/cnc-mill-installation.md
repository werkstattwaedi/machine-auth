# CNC mill installation — workshop day (ADR-0054)

Status: **ready to run** once #874 and #875 are on `main`. One-off runbook for
bringing the CNC mill online through the gateway-switched Shellies; written so
a person or an agent can follow it top to bottom. Delete it (or mark it done)
afterwards — the lasting facts live in ADR-0054 and `docs/spec/machine.md`.

## The setup

- **Shelly 1PM Gen4** `cnc-control.maco.internal` — switches and meters the
  computer + gantry feed. Switching it on boots the mill; off loses the homing.
- **Shelly EM Mini Gen4** (hostname to be set on the day) — meters the
  always-on spindle feed. Spindle running = billable use.
- Both: local-API password set (Settings → Authentication, user `admin`), the
  same on both, stored as the `SHELLY_PASSWORD` secret.
- Agreed behaviour: 30 min idle → off, warned 5 min before, beeping every
  minute; Stopp needs OK held 3 s and is refused while the spindle runs.

## Before the day (from home)

1. **Merge** #874 (ADR) and #875 (implementation), then pull `main`.
2. **Secret**: `SHELLY_PASSWORD` in Secret Manager of `oww-maco`
   ([checklist §1](../deployment-checklist.md)). Check:
   `gcloud secrets versions access latest --secret SHELLY_PASSWORD --project oww-maco | wc -c`.
3. **Terminal**: decide which P2 terminal goes on the mill. If it is new, it
   needs `./pw factory-flash` + `./pw factory-console --prod` (operations repo
   `docs/factory-provisioning.md`) and a `maco/<particle-id>` doc.

## On the day, in order

All commands from the `machine-auth` root, on a laptop in the workshop LAN.
`$SHELLY_PASSWORD` comes from `gcloud secrets versions access latest --secret SHELLY_PASSWORD --project oww-maco`.

1. **Wire and name the Shellies.** Give the EM Mini a DHCP hostname (e.g.
   `cnc-spindle.maco.internal`); both reachable:
   `curl -s http://<host>/shelly` shows `"auth_en":true`.
2. **Find the EM Mini's component and measure.**
   `bazel run //maco_gateway:probe_power -- cnc-control.maco.internal:switch:0 <spindle-host>:em1:0`
   — a wrong component prints the ones the device has (`pm1:0` or `em1:0`);
   rerun with that. Switch the 1PM on by hand (Shelly app/web UI), then write
   down the watts for: computer idle, gantry jogging fast, spindle off, spindle
   at low and at working speed. Pick thresholds between the bands
   (measured 2026-12-15 and now the script's defaults: gantry 54–58 W idle,
   70–115 W jogging → 65 W, rise 0, fall 5; spindle 6 W at rest, 146–286 W
   cutting → 50 W, rise 1, fall 3; default polling).
3. **Deploy the gateway** (it must know `shelly_power` before any terminal
   asks for it; the laser keeps working on the new gateway):
   `npx tsx scripts/deploy/deploy-gateway.ts --host maker1@maco-gateway.internal`,
   then `sudo systemctl restart gateway` on the Pi. Check the journal shows no
   errors: `journalctl -u gateway -n 50`.
4. **Flash the terminal** with the production firmware from `main`:
   `./pw prod-flash` (USB).
5. **Write the machine config** — dry run first, then `--commit`:
   `FIREBASE_PROJECT_ID=oww-maco npx tsx scripts/setup-cnc-control.ts --spindle-host <host> --spindle-component <comp> --spindle-w <W> --gantry-w <W>`.
   The dry run shows the current control block and which terminal
   (`machine.maco`) the CNC belongs to — set that in admin if it is "none".
6. **Push config to the terminal**: `npm run sync-config -- <maco id> --prod`,
   then `npx tsx scripts/read-device-ledger.ts <maco id>` shows the
   Shelly spec. The terminal reboots onto it and switches the 1PM **off**
   (fail-safe at boot) — expected.

## Acceptance (with the mill plugged in)

| Do | Expect |
|---|---|
| Tap badge | 1PM on within ~1 s, mill boots, "Bereit" |
| Jog the gantry | idle countdown resets (terminal log: `Machine activity: active`) |
| Spindle on | "In Betrieb"; Stopp → "Maschine läuft" |
| Spindle off, Stopp | "Beenden? OK halten"; short press nothing, 3 s hold ends; 1PM off |
| Checkout | the session bills only spindle time (+ about `fallSec`) |
| Leave idle 25 min | warning with beep, then every minute; jogging postpones it |
| Unplug the EM Mini mid-session | countdown freezes; resumes when it's back |
| Power-cycle the terminal mid-session | session ends, 1PM off at boot (only a crash/watchdog restart resumes, MAC-21) |

To shorten the idle wait while testing, rerun step 5 with
`--idle-sec 180 --warning-sec 60 --repeat-sec 15` and step 6, and the real
values afterwards.

## If something goes wrong

- **1PM doesn't switch**: gateway journal, `SetPower … ok=False reachable=…`.
  `reachable=False` = network/hostname; `ok=False reachable=True` = password.
- **Terminal leaves the mill on after a crash**: the gateway switches it off
  after 30 min idle with no terminal (`sensing_orphan_power_off` in the
  journal) — the backstop, not a fix.
- **Back out**: remove the `control` field from the CNC machine doc (or set
  `{type: "relay"}`), `sync-config` again, and plug the mill straight into the
  wall.
