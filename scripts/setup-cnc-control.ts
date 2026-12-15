// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT
//
// Write the Shelly power control block (ADR-0054) onto the CNC machine doc:
// the 1PM Gen4 switches and meters the computer + gantry, the EM Mini Gen4
// meters the always-on spindle feed. Thresholds come from an on-site
// `bazel run //maco_gateway:probe_power` run — pass what you measured.
//
// Uses .update({control}) — merge-safe, touches only the control field.
// Without --commit it is a dry run that prints the doc's current control,
// the new one, and the terminal that controls this machine.
//
//   FIREBASE_PROJECT_ID=oww-maco npx tsx scripts/setup-cnc-control.ts \
//     --spindle-host cnc-spindle.maco.internal [--spindle-component em1:0] \
//     [--spindle-w 50] [--gantry-w 65] [--commit]
//
// Then push it to the terminal: npm run sync-config -- <maco id> --prod
// (scripts/sync-device-config.ts validates the hosts/components again).

import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { parseArgs } from "node:util";

const CNC_MACHINE_ID = "RinNN3ulmVFrwNGSfzE3";

const { values: args } = parseArgs({
  options: {
    "machine-id": { type: "string", default: CNC_MACHINE_ID },
    "gantry-host": { type: "string", default: "cnc-control.maco.internal" },
    "spindle-host": { type: "string" },
    "spindle-component": { type: "string", default: "em1:0" },
    // Measured 2026-12-15: spindle feed ~6 W at rest, 146–286 W cutting
    // (no dips), back to 6 W within a second of stopping.
    "spindle-w": { type: "string", default: "50" },
    "spindle-rise": { type: "string", default: "1" },
    "spindle-fall": { type: "string", default: "3" },
    // Computer + gantry: 54–58 W idle (steppers holding), 60–66 W slow
    // cutting feeds, 70–115 W jogging/rapids in bursts of 2–5 s — so react on
    // the first reading above (rise 0); a false "active" only resets the timer.
    "gantry-w": { type: "string", default: "65" },
    "gantry-rise": { type: "string", default: "0" },
    "gantry-fall": { type: "string", default: "5" },
    // 0 = defaults (gateway polls the Shellies every 2 s, the terminal
    // renews every 3 s). One value sets both, so keep it unset: with rise 0
    // and fall 5 a 2 s burst is still seen by both.
    "poll-sec": { type: "string", default: "0" },
    // 30 min idle, warned 5 min before, beeping every minute (homing is lost
    // when the power goes); Stopp needs OK held 3 s.
    "idle-sec": { type: "string", default: "1800" },
    "warning-sec": { type: "string", default: "300" },
    "repeat-sec": { type: "string", default: "60" },
    "end-hold-sec": { type: "string", default: "3" },
    commit: { type: "boolean", default: false },
  },
});

function num(name: keyof typeof args): number {
  const v = Number(args[name]);
  if (!Number.isFinite(v) || v < 0) throw new Error(`--${name}: not a number`);
  return v;
}

if (!args["spindle-host"]) {
  throw new Error("--spindle-host is required (the EM Mini Gen4's hostname)");
}

const gantry = { host: args["gantry-host"]!, component: "switch:0" };
const CONTROL = {
  type: "gateway_sensing",
  kind: "shelly_power",
  idleTimeoutSec: num("idle-sec"),
  idleWarningSec: num("warning-sec"),
  idleWarningRepeatSec: num("repeat-sec"),
  endHoldSec: num("end-hold-sec"),
  ...(num("poll-sec") > 0 ? { pollIntervalSec: num("poll-sec") } : {}),
  actuator: gantry,
  signals: [
    {
      host: args["spindle-host"],
      component: args["spindle-component"]!,
      role: "billable",
      thresholdW: num("spindle-w"),
      riseSec: num("spindle-rise"),
      fallSec: num("spindle-fall"),
    },
    {
      ...gantry,
      role: "activity",
      thresholdW: num("gantry-w"),
      riseSec: num("gantry-rise"),
      fallSec: num("gantry-fall"),
    },
  ],
};

async function main() {
  const projectId = process.env.FIREBASE_PROJECT_ID ?? "oww-maco";
  initializeApp({ credential: applicationDefault(), projectId });
  const db = getFirestore();

  const ref = db.collection("machine").doc(args["machine-id"]!);
  const snap = await ref.get();
  if (!snap.exists) throw new Error(`machine/${ref.id} not found in ${projectId}`);

  const data = snap.data() as {
    name?: string;
    control?: unknown;
    maco?: { id: string };
  };
  console.log(`${projectId}: machine/${ref.id} (${data.name})`);
  console.log(`  control BEFORE = ${JSON.stringify(data.control ?? {})}`);
  console.log(`  control AFTER  = ${JSON.stringify(CONTROL, null, 2)}`);
  // sync-device-config finds a terminal's machines by machine.maco.
  console.log(
    `  terminal: ${data.maco ? `maco/${data.maco.id} — sync-config takes that id` : "none — set machine.maco before sync-config"}`);

  if (!args.commit) {
    console.log("\nDRY RUN — re-run with --commit to write.");
    return;
  }
  await ref.update({ control: CONTROL });
  console.log("\nWritten. Next: npm run sync-config -- <maco id> --prod");
}

main().then(() => process.exit(0)).catch((e) => {
  console.error(e);
  process.exit(1);
});
