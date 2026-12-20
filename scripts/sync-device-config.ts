#!/usr/bin/env npx tsx
// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Generate DeviceConfig from Firebase and upload to Particle Ledger.
 *
 * This script:
 *   1. Reads maco (terminal) data from Firebase Firestore
 *   2. Finds all machines controlled by this maco
 *   3. Generates a DeviceConfig protobuf (matching proto/particle/device_config.proto)
 *   4. Base64-encodes it and uploads to Particle Cloud ledger
 *
 * The device reads this as a CBOR string property keyed "device_config.proto.b64".
 *
 * Usage:
 *   npm run sync-config -- <particle-device-id> [--prod]
 *
 * Prerequisites:
 *   - Copy .env.template to .env and fill in your credentials
 *   - Run: npm install (in scripts/)
 *   - Run: cd functions && npm run build (compiles proto TS to JS)
 */

import { config as loadEnv } from "dotenv";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { DocumentReference } from "firebase-admin/firestore";
// Import from compiled JS output (tsx can't resolve named ESM exports from
// .ts files in the functions/ CJS package). Requires: cd functions && npm run build
import {
  DeviceConfig,
  HwRevision,
  PowerSignalRole,
} from "../functions/lib/src/proto/particle/device_config.js";

// Load .env from scripts/ directory (works regardless of cwd).
// dotenv uses first-match-wins, so the file we list FIRST overrides the second.
// In --prod we want scripts/.env (operations-generated) to win; otherwise
// scripts/.env.local (operator's local-dev edits) wins.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROD_MODE = process.argv.slice(2).includes("--prod");
loadEnv({
  path: PROD_MODE
    ? [path.join(__dirname, ".env"), path.join(__dirname, ".env.local")]
    : [path.join(__dirname, ".env.local"), path.join(__dirname, ".env")],
});

// -- Firebase data fetching --

interface MacoData {
  name: string;
  hwRevision?: number;
}

// Machine control config, mirrors the `MachineControl` proto oneof and the
// `MachineEntity.control` Firestore shape (functions firestore_entities.ts).
interface ShellyEndpointDoc {
  host: string; // may carry a port, e.g. "cnc-gantry.internal:80"
  component: string; // "switch:0", "pm1:0", "em1:0"
}

interface PowerSignalDoc extends ShellyEndpointDoc {
  role: "billable" | "activity";
  thresholdW: number;
  riseSec?: number;
  fallSec?: number;
}

// Settings every gateway-sensed machine shares; firmware-side.
interface GatewaySensingCommon {
  type: "gateway_sensing";
  pollIntervalSec?: number;
  idleTimeoutSec?: number;
  idleWarningSec?: number;
  // Beep during the idle warning, every N s (ADR-0054). Unset = silent.
  idleWarningRepeatSec?: number;
  // Stopp needs OK held N s, refused while billable (ADR-0054).
  endHoldSec?: number;
}

type MachineControlDoc =
  | { type?: "relay" }
  | (GatewaySensingCommon & {
      // Which gateway backend probes the device (selects the SensingSpec arm).
      kind: "xtool_laser";
      host: string;
      port?: number;
    })
  | (GatewaySensingCommon & {
      kind: "shelly_power";
      // Unset = meter only; the relay switches as usual.
      actuator?: ShellyEndpointDoc;
      signals: PowerSignalDoc[];
    });

interface MachineData {
  name: string;
  requiredPermission?: DocumentReference[];
  control?: MachineControlDoc;
}

async function getFirestoreData(deviceId: string) {
  const { cert, getApps, initializeApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");

  if (!getApps().length) {
    const projectId = process.env.FIREBASE_PROJECT_ID;
    if (!projectId) {
      throw new Error("FIREBASE_PROJECT_ID not set in .env file");
    }

    const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
    console.log(
      `Project: ${projectId}, Emulator: ${emulatorHost ?? "(production)"}`
    );

    const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (emulatorHost) {
      // Emulator doesn't need credentials
      initializeApp({ projectId });
    } else if (serviceAccountPath && fs.existsSync(serviceAccountPath)) {
      console.log(`Using service account: ${serviceAccountPath}`);
      const serviceAccount = JSON.parse(
        fs.readFileSync(serviceAccountPath, "utf8")
      );
      initializeApp({
        credential: cert(serviceAccount),
        projectId,
      });
    } else {
      console.log("Using Application Default Credentials");
      initializeApp({ projectId });
    }
  }

  const db = getFirestore();

  console.log(`Reading maco/${deviceId}...`);
  const macoDoc = await db.collection("maco").doc(deviceId).get();
  if (!macoDoc.exists) {
    throw new Error(`Maco device ${deviceId} not found in Firestore`);
  }

  const macoData = macoDoc.data() as MacoData;
  console.log(`Found maco: ${macoData.name}`);

  console.log(`Querying machines controlled by maco/${deviceId}...`);
  const machinesSnapshot = await db
    .collection("machine")
    .where("maco", "==", macoDoc.ref)
    .get();

  const machines = machinesSnapshot.docs.map((doc) => ({
    id: doc.id,
    data: doc.data() as MachineData,
  }));
  console.log(`Found ${machines.length} machine(s)`);

  return { maco: macoData, machines };
}

// -- Config generation --

// Map the Firestore `control` doc to the proto MachineControl oneof.
// Zero-values are left for the firmware to resolve to its documented defaults.
function buildControl(control: MachineControlDoc | undefined) {
  if (control?.type === "gateway_sensing") {
    return {
      control: {
        $case: "gatewaySensing" as const,
        gatewaySensing: {
          idleTimeoutSec: control.idleTimeoutSec ?? 0,
          idleWarningSec: control.idleWarningSec ?? 0,
          idleWarningRepeatSec: control.idleWarningRepeatSec ?? 0,
          endHoldSec: control.endHoldSec ?? 0,
          spec: buildSensingSpec(control),
        },
      },
    };
  }
  return { control: { $case: "relay" as const, relay: {} } };
}

// Map the Firestore `kind` + params to the SensingSpec proto oneof arm.
function buildSensingSpec(
  control: Exclude<MachineControlDoc, { type?: "relay" }>,
) {
  switch (control.kind) {
    case "xtool_laser":
      return {
        backend: {
          $case: "xtoolLaser" as const,
          xtoolLaser: {
            host: control.host ?? "",
            port: control.port ?? 0,
            pollIntervalSec: control.pollIntervalSec ?? 0,
          },
        },
      };
    case "shelly_power": {
      if (!Array.isArray(control.signals) || control.signals.length === 0) {
        throw new Error("shelly_power needs at least one signal");
      }
      if (control.signals.length > 4) {
        throw new Error("shelly_power takes at most 4 signals (nanopb max_count)");
      }
      // The terminal decodes the whole DeviceConfig into fixed nanopb buffers;
      // one oversized string makes that decode fail on the device.
      if (control.actuator) {
        checkShellyEndpoint("actuator", control.actuator);
        if (!control.actuator.component.startsWith("switch:")) {
          throw new Error(`actuator component must be a switch:N, not ${control.actuator.component}`);
        }
      }
      control.signals.forEach((s, i) => checkShellyEndpoint(`signals[${i}]`, s));
      return {
        backend: {
          $case: "shellyPower" as const,
          shellyPower: {
            actuator: control.actuator
              ? { host: control.actuator.host, component: control.actuator.component }
              : undefined,
            signals: control.signals.map((s) => ({
              source: { host: s.host, component: s.component },
              role: powerSignalRole(s.role),
              thresholdW: s.thresholdW,
              riseSec: s.riseSec ?? 0,
              fallSec: s.fallSec ?? 0,
            })),
            pollIntervalSec: control.pollIntervalSec ?? 0,
            // The terminal fills this from its idle timeout at lease time.
            orphanOffAfterSec: 0,
          },
        },
      };
    }
    default:
      throw new Error(`unknown sensing kind: ${(control as { kind: string }).kind}`);
  }
}

// nanopb sizes from proto/particle/device_config.options, minus the terminator.
const SHELLY_HOST_MAX = 63;
const SHELLY_COMPONENT_MAX = 15;

function checkShellyEndpoint(what: string, e: ShellyEndpointDoc) {
  if (!e.host || e.host.length > SHELLY_HOST_MAX) {
    throw new Error(`${what}.host must be 1..${SHELLY_HOST_MAX} chars: ${JSON.stringify(e.host)}`);
  }
  if (!/^[a-z0-9_]+:\d+$/.test(e.component ?? "") || e.component.length > SHELLY_COMPONENT_MAX) {
    throw new Error(`${what}.component must look like "switch:0" / "pm1:0": ${JSON.stringify(e.component)}`);
  }
}

function powerSignalRole(role: string): PowerSignalRole {
  switch (role) {
    case "billable":
      return PowerSignalRole.POWER_SIGNAL_ROLE_BILLABLE;
    case "activity":
      return PowerSignalRole.POWER_SIGNAL_ROLE_ACTIVITY;
    default:
      throw new Error(`unknown power signal role: ${role}`);
  }
}

function createDeviceConfig(
  macoData: MacoData,
  machines: Array<{ id: string; data: MachineData }>,
  gatewayHost: string,
  gatewayPort: number
): Uint8Array {
  const config = DeviceConfig.fromPartial({
    hwRevision: macoData.hwRevision ?? HwRevision.HW_REVISION_PROTOTYPE,
    machines: machines.map((machine) => ({
      id: { value: machine.id },
      label: machine.data.name,
      requiredPermissions: (machine.data.requiredPermission ?? []).map(
        (ref) => ({ value: ref.id })
      ),
      control: buildControl(machine.data.control),
    })),
    gatewayHost,
    gatewayPort,
  });

  return DeviceConfig.encode(config).finish();
}

// -- Particle Cloud upload --

async function writeToParticleLedger(
  deviceId: string,
  ledgerName: string,
  protoB64: string
): Promise<void> {
  // Reuse the logged-in `particle login` session (auth file under ~/.particle).
  const homeDir = process.env.HOME ?? process.env.USERPROFILE;
  const particleAuthPath = homeDir
    ? path.join(homeDir, ".particle", "particle.config.json")
    : "";
  let particleToken = "";
  if (particleAuthPath && fs.existsSync(particleAuthPath)) {
    const cfg = JSON.parse(fs.readFileSync(particleAuthPath, "utf8"));
    particleToken = cfg.access_token ?? "";
  }
  if (!particleToken) {
    throw new Error(
      "No Particle access token found. Run `particle login` first."
    );
  }

  const productId = process.env.PARTICLE_PRODUCT_ID;
  if (!productId) {
    throw new Error(
      "PARTICLE_PRODUCT_ID not set. Configure it in operations config.jsonc " +
        "(functions.particleProductId) and re-run `npm run generate-env`."
    );
  }

  const Particle = (await import("particle-api-js")).default;
  const particle = new Particle();

  console.log(`Writing to ledger '${ledgerName}' on device ${deviceId}...`);
  const result = await particle.setLedgerInstance({
    product: productId,
    ledgerName,
    scopeValue: deviceId,
    instance: { data: { "device_config.proto.b64": protoB64 } },
    auth: particleToken,
  });

  console.log("Ledger updated successfully");
  console.log("Response:", JSON.stringify(result.body, null, 2));
}

// -- Main --

async function main() {
  const args = process.argv.slice(2);
  const positionalArgs: string[] = [];
  let showHelp = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--prod") continue;
    if (args[i] === "--help" || args[i] === "-h") {
      showHelp = true;
      break;
    } else {
      positionalArgs.push(args[i]);
    }
  }

  // Gateway host/port the device should connect to. Operations config is the
  // single source of truth — generate-env.ts populates these in scripts/.env.
  const gatewayHost = process.env.GATEWAY_DEVICE_HOST;
  const gatewayPort = process.env.GATEWAY_DEVICE_PORT
    ? parseInt(process.env.GATEWAY_DEVICE_PORT, 10)
    : NaN;
  if (!gatewayHost || !Number.isFinite(gatewayPort)) {
    console.error(
      "GATEWAY_DEVICE_HOST/PORT not set. Run `npm run generate-env` first " +
        "(values come from operations config.jsonc gateway.deviceHost/devicePort)."
    );
    process.exit(1);
  }

  if (showHelp || positionalArgs.length === 0) {
    console.log(`
Usage: npm run sync-config -- <particle-device-id> [--prod]

Options:
  --prod   Read from production Firestore (default: local emulator)

Gateway target (from operations config):
  ${gatewayHost}:${gatewayPort}

Prerequisites:
  Run: particle login
  Run: cd scripts && npm install
  Run: cd functions && npm run build
`);
    process.exit(0);
  }

  if (!PROD_MODE) {
    process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
    // Emulator project must match what `.firebaserc` starts the emulator as.
    // Override any stale placeholder (e.g. "local-firebase") that might be
    // in the operator's scripts/.env.local from the template.
    process.env.FIREBASE_PROJECT_ID = "oww-maco";
    console.log("Using local emulator (pass --prod for production)\n");
  } else {
    // Clear any stray emulator host that may have leaked from .env.local.
    delete process.env.FIRESTORE_EMULATOR_HOST;
    console.log("Using production Firestore\n");
  }

  const deviceId = positionalArgs[0];
  console.log(`=== Sync DeviceConfig for device ${deviceId} ===\n`);

  // 1. Fetch from Firebase
  const { maco, machines } = await getFirestoreData(deviceId);

  // 2. Create DeviceConfig protobuf
  console.log(`Gateway: ${gatewayHost}:${gatewayPort}`);
  const protoBytes = createDeviceConfig(maco, machines, gatewayHost, gatewayPort);
  const protoB64 = Buffer.from(protoBytes).toString("base64");
  console.log(
    `\nSerialized: ${protoBytes.length} bytes proto, ${protoB64.length} chars base64`
  );

  // 3. Upload to Particle Cloud
  await writeToParticleLedger(deviceId, "terminal-config", protoB64);

  console.log("\nDone! Config synced to Particle Cloud.");
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exit(1);
});
