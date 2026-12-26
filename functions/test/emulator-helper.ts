import {
  initializeTestEnvironment,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import {
  FieldValue,
  getFirestore as getAdminFirestore,
  Timestamp,
  type DocumentReference,
  type Firestore,
} from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import type { FeatureFlag } from "@oww/shared";

let testEnv: RulesTestEnvironment;

/**
 * Initialize the Firebase emulator test environment
 */
export async function setupEmulator(): Promise<RulesTestEnvironment> {
  // Read ports from env (set by firebase emulators:exec) or default to dev ports
  const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080";
  const [fsHost, fsPortStr] = firestoreHost.split(":");
  const fsPort = parseInt(fsPortStr ?? "8080");

  // Match the projectId configured in firebase.e2e.json's
  // singleProjectMode so that Auth-emulator-issued ID tokens have the
  // expected `aud` claim (`oww-maco`) and `verifyIdToken` accepts them.
  const projectId = "oww-maco";

  testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      host: fsHost,
      port: fsPort,
    },
  });

  // Point the Admin SDK at the Storage emulator before the app initializes.
  // emulators:exec sets this when the storage emulator runs; the fallback
  // derives it from the port-block broker's env (or the dev default) so a
  // bare `mocha` run against already-running emulators also works.
  if (!process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
    const storagePort = process.env.EMULATOR_STORAGE_PORT ?? "9199";
    process.env.FIREBASE_STORAGE_EMULATOR_HOST = `127.0.0.1:${storagePort}`;
  }

  // Initialize Firebase Admin SDK to connect to emulator. The bucket name
  // only has to be *a* name for the Storage emulator (it creates buckets on
  // first write); production resolves it from FIREBASE_CONFIG instead.
  if (!getApps().length) {
    initializeApp({
      projectId,
      storageBucket: `${projectId}.firebasestorage.app`,
    });
  }

  // Ensure env vars are set for admin SDK
  process.env.FIRESTORE_EMULATOR_HOST = firestoreHost;
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
  }

  return testEnv;
}

/** The default bucket on the Storage emulator. */
export function getBucket() {
  return getStorage().bucket();
}

/**
 * Delete every object in the default bucket — the storage counterpart of
 * `clearFirestore()` for test isolation.
 */
export async function clearStorage(): Promise<void> {
  await getBucket().deleteFiles({ force: true });
}

/**
 * Clear all Firestore data between tests
 */
export async function clearFirestore(): Promise<void> {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
}

/**
 * Cleanup and shutdown emulator
 */
export async function teardownEmulator(): Promise<void> {
  if (testEnv) {
    await testEnv.cleanup();
  }
}

/**
 * Convert string references to DocumentReferences
 * Special handling for permissions array - converts permission IDs to references
 */
function convertReferencesToDocRefs(obj: any, db: Firestore, key?: string): any {
  if (typeof obj === 'string' && obj.startsWith('/')) {
    // It's a reference path like "/users/abc123" - convert to DocumentReference
    return db.doc(obj);
  } else if (Array.isArray(obj)) {
    // A user's permissions, given as ids or paths: stored as the grant map
    // (#843), each a legacy grant like the migration writes.
    if (key === 'permissions') {
      const grants: Record<string, unknown> = {};
      for (const item of obj) {
        const ref =
          typeof item === 'string'
            ? db.doc(item.startsWith('/') ? item : `/permission/${item}`)
            : (item as DocumentReference);
        grants[ref.id] = { permission: ref, grantedAt: null, grantedBy: null, source: 'legacy' };
      }
      return grants;
    }
    // Recursively process array elements
    return obj.map(item => convertReferencesToDocRefs(item, db));
  } else if (obj && typeof obj === 'object' && !(obj instanceof Timestamp)) {
    // Recursively process object properties (but skip Timestamps)
    const converted: any = {};
    for (const [k, value] of Object.entries(obj)) {
      converted[k] = convertReferencesToDocRefs(value, db, k);
    }
    return converted;
  }
  return obj;
}

/**
 * Seed test data into Firestore
 * Automatically converts string references like "/users/abc" to DocumentReferences
 */
export async function seedTestData(data: {
  permissions?: Record<string, any>;
  tokens?: Record<string, any>;
  users?: Record<string, any>;
  machines?: Record<string, any>;
  authentications?: Record<string, any>;
}): Promise<void> {
  const db = getAdminFirestore();

  // Seed permissions first (other collections may reference them)
  if (data.permissions) {
    for (const [permissionId, permissionData] of Object.entries(data.permissions)) {
      await db.collection("permission").doc(permissionId).set(permissionData);
    }
  }

  // Seed users (convert string references to DocumentReferences)
  if (data.users) {
    for (const [userId, userData] of Object.entries(data.users)) {
      const converted = convertReferencesToDocRefs(userData, db);
      await db.collection("users").doc(userId).set({
        created: Timestamp.now(),
        ...converted,
      });
    }
  }

  // Seed tokens (convert string references to DocumentReferences)
  if (data.tokens) {
    for (const [tokenId, tokenData] of Object.entries(data.tokens)) {
      const converted = convertReferencesToDocRefs(tokenData, db);
      await db.collection("tokens").doc(tokenId).set({
        registered: Timestamp.now(),
        deactivated: null,
        ...converted,
      });
    }
  }

  // Seed machines (convert string references to DocumentReferences)
  if (data.machines) {
    for (const [machineId, machineData] of Object.entries(data.machines)) {
      const converted = convertReferencesToDocRefs(machineData, db);
      await db.collection("machine").doc(machineId).set(converted);
    }
  }

  // Seed authentications (convert string references to DocumentReferences)
  if (data.authentications) {
    for (const [authId, authData] of Object.entries(data.authentications)) {
      const converted = convertReferencesToDocRefs(authData, db);
      await db.collection("authentications").doc(authId).set({
        created: Timestamp.now(),
        ...converted,
      });
    }
  }
}

/**
 * Pins the feature flags (ADR-0058): exactly these are on or off for everyone,
 * or for one account when `uid` is given; `{}` puts them back to the default.
 */
export async function setFeatureFlags(
  values: Partial<Record<FeatureFlag, boolean>>,
  uid?: string
): Promise<void> {
  const db = getFirestore();
  if (uid === undefined) await db.doc("config/flags").set({ values });
  else {
    await db.doc(`users/${uid}`).update({
      featureFlags: Object.keys(values).length > 0 ? values : FieldValue.delete(),
    });
  }
}

/**
 * Get a Firestore instance connected to the emulator
 */
export function getFirestore() {
  return getAdminFirestore();
}

/**
 * Create a BARE Auth record (e-mail only — what an abandoned code request
 * leaves behind) that has been idle for `idleHours`. The bare-record reclaim
 * only deletes records idle beyond any session they could still have
 * (`BARE_RECORD_MIN_IDLE_MS`), and `createUser` always stamps "now" — the
 * Auth emulator honours imported timestamps.
 */
export async function importIdleBareUser(
  uid: string,
  email: string,
  idleHours = 5,
  createdHoursAgo = idleHours
): Promise<void> {
  const hoursAgo = (h: number) =>
    new Date(Date.now() - h * 60 * 60 * 1000).toUTCString();
  const result = await getAuth().importUsers([
    {
      uid,
      email,
      metadata: {
        creationTime: hoursAgo(createdHoursAgo),
        lastSignInTime: hoursAgo(idleHours),
      },
    },
  ]);
  if (result.failureCount > 0) {
    throw new Error(`importIdleBareUser failed: ${result.errors[0].error.message}`);
  }
}

/** Token claims of a session that signed in with Google. */
export const GOOGLE_TOKEN = { firebase: { sign_in_provider: "google.com" } };

/** An Auth record `<uid>@example.com` that is linked to that Google account. */
export async function createGoogleUser(uid: string): Promise<void> {
  const email = `${uid}@example.com`;
  await getAuth().createUser({ uid, email, emailVerified: true });
  await getAuth().updateUser(uid, {
    providerToLink: { providerId: "google.com", uid: `google-${uid}`, email },
  });
}
