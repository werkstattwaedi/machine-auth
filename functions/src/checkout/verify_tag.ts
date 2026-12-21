/**
 * @fileoverview Tag verification endpoint for checkout flow
 *
 * Verifies NTAG424 DNA SDM messages and returns user/token information
 * for unauthenticated checkout via NFC tag tap.
 */

import {
  getFirestore,
  Timestamp,
  type DocumentReference,
} from "firebase-admin/firestore";
import type { KioskGreeting } from "@oww/shared";
import * as logger from "firebase-functions/logger";
import { CallableRequest, HttpsError } from "firebase-functions/v2/https";
import { decryptPICCData, verifyCMAC, PICCData } from "../ntag/sdm_crypto";
import { diversifyKey } from "../ntag/key_diversification";
import {
  terminalKey,
  diversificationMasterKey,
  diversificationSystemName,
} from "../config/tag-secrets";
import {
  assertKioskBearer,
  buildKioskUserPayload,
  mintKioskSessionToken,
  type KioskUserPayload,
} from "./kiosk_session";
import {
  buildKioskGreeting,
  landsOnGreeting,
  loadVisitsForGreeting,
} from "./kiosk_greeting";
import { loadGreetingMaterial } from "../greetings/choose_greeting";
import { mintBadgeVoucher } from "../badge/voucher";
import type { TokenEntity, UserEntity } from "../types/firestore_entities";

/**
 * Configuration passed from middleware
 */
export interface Config {
  terminalKey: string;
  masterKey: string;
  systemName: string;
}

/**
 * Request body for tag verification
 */
export interface VerifyTagRequest {
  picc: string;  // Hex-encoded encrypted PICC data
  cmac: string;  // Hex-encoded CMAC signature
}

/**
 * Registered tag: token and user information. The user fields come from
 * {@link KioskUserPayload} (`activeMembership` collapsed to a boolean —
 * issue #358; drives member pricing for tag-tap checkout).
 */
export interface VerifyTagRegisteredResponse extends KioskUserPayload {
  registered: true;
  tokenId: string;
  uid: string;  // Hex-encoded UID for debugging
  customToken: string;  // Firebase custom token for client-side auth
  /** What the greeting screen shows; null when the tap lands elsewhere. */
  greeting: KioskGreeting | null;
}

/**
 * Authentic-but-unregistered tag (a pre-personalized badge from the kiosk
 * stack, no `tokens/{id}` doc yet). No session is minted; the signed
 * voucher is the client's proof-of-tap for the self-service badge purchase
 * (`addBadgeToCheckout`).
 */
export interface VerifyTagUnregisteredResponse {
  registered: false;
  tokenId: string;
  badgeVoucher: string;
}

export type VerifyTagResponse =
  | VerifyTagRegisteredResponse
  | VerifyTagUnregisteredResponse;

/**
 * A tap the server rejects because of what the client sent — malformed or
 * forged SDM data, a replayed counter, a deactivated badge. Any kiosk (or a
 * double-submitting one after a cold start) can produce these, so wrappers
 * log them at warn: ERROR pages ops. Everything else stays an error.
 */
export class TagRejectedError extends Error {}

/**
 * Result of decrypting + authenticating a tapped tag.
 */
export interface VerifiedTag {
  tokenId: string;  // = UID hex; the canonical tokens/{id} document id
  uid: string;      // hex-encoded UID (same value, named for clarity)
  piccData: PICCData;
}

/**
 * Decrypts the PICC ciphertext and verifies the SDM CMAC — the trusted core
 * shared by the kiosk checkout endpoint and the admin `resolveTag` callable.
 *
 * Crucially this does NOT require a `tokens/{id}` doc to exist: the SDM MAC key
 * is diversified from `masterKey + UID`, so CMAC verification proves the tag is
 * a genuine OWW tag even before it is registered to a user. Callers decide what
 * to do with an unregistered-but-authentic tag.
 *
 * @throws Error if picc/cmac are missing, decryption fails, or the CMAC is invalid.
 */
export function decryptAndVerifyTag(
  request: VerifyTagRequest,
  config: Config
): VerifiedTag {
  const { picc, cmac } = request;
  const { terminalKey, masterKey, systemName } = config;

  // Validate inputs
  if (!picc || typeof picc !== "string") {
    throw new TagRejectedError("Missing or invalid 'picc' parameter");
  }
  // Shape-checked here so a malformed CMAC is rejected as client input; the
  // verification catch below is then left with key/config faults only.
  if (!cmac || typeof cmac !== "string" || !/^[0-9a-fA-F]{16}$/.test(cmac)) {
    throw new TagRejectedError("Missing or invalid 'cmac' parameter");
  }

  // Decrypt PICC data to get UID and counter
  let piccData;
  try {
    piccData = decryptPICCData(picc, terminalKey);
  } catch (error: any) {
    logger.warn("Failed to decrypt PICC data", { error: error.message });
    throw new TagRejectedError(`PICC decryption failed: ${error.message}`);
  }

  const uidHex = piccData.uid.toString("hex");

  // Derive SDM MAC key (diversified Key 3) and verify CMAC. Independent of any
  // token doc, so this authenticates unregistered tags too.
  let isValid;
  try {
    const sdmMacKey = diversifyKey(masterKey, systemName, piccData.uid, "sdm_mac");
    isValid = verifyCMAC(cmac, piccData, picc, sdmMacKey);
  } catch (error: any) {
    logger.error("CMAC verification failed", { error: error.message });
    throw new Error(`CMAC verification failed: ${error.message}`);
  }

  if (!isValid) {
    logger.warn("CMAC signature mismatch", { tokenId: uidHex });
    throw new TagRejectedError("Invalid CMAC signature");
  }

  return { tokenId: uidHex, uid: uidHex, piccData };
}

/**
 * Verifies tag-based checkout request
 *
 * Flow:
 * 1. Decrypt PICC + verify CMAC (shared core) → UID + counter
 * 2. Look up token in Firestore by UID (must exist, not deactivated)
 * 3. Enforce SDM counter monotonicity (replay defense)
 * 4. Mint a synthetic-UID custom token + return user information, with the
 *    greeting when the tap lands on the greeting screen (#872)
 *
 * @param request - Request containing encrypted PICC and CMAC
 * @param config - Configuration with keys
 * @returns Token and user IDs if verification succeeds
 * @throws Error if verification fails
 */
export async function handleVerifyTagCheckout(
  request: VerifyTagRequest,
  config: Config
): Promise<VerifyTagResponse> {
  // Step 1: Decrypt + authenticate the tag (shared core).
  const { tokenId, uid: uidHex, piccData } = decryptAndVerifyTag(request, config);

  // The 3-byte counter is little-endian on the wire (per NTAG SDM spec).
  const incomingCounter =
    piccData.counter[0] |
    (piccData.counter[1] << 8) |
    (piccData.counter[2] << 16);

  // Step 2: Look up token in Firestore by UID
  const db = getFirestore();
  const tokenRef = db.collection("tokens").doc(tokenId);
  const tokenDoc = await tokenRef.get();

  if (!tokenDoc.exists) {
    // Authentic (CMAC verified) but unregistered: a pre-personalized badge
    // from the self-service stack. No session, no counter transaction
    // (there is no doc to store the counter on — a replay can only re-open
    // a purchase offer, and association goes through the signed voucher).
    // The voucher's counter is stamped into the token doc at association,
    // which closes the pre-registration-replay window.
    logger.info("Unregistered badge tapped", { tokenId });
    return {
      registered: false,
      tokenId,
      badgeVoucher: mintBadgeVoucher(
        { tokenId, sdmCounter: incomingCounter },
        config.masterKey
      ),
    };
  }

  const tokenData = tokenDoc.data()!;

  // Check if token is deactivated
  if (tokenData.deactivated) {
    logger.warn("Token is deactivated", { tokenId });
    throw new TagRejectedError("Token is deactivated");
  }

  // Get user reference
  const userRef = tokenData.userId as DocumentReference | undefined;
  if (!userRef) {
    logger.error("Token has no userId", { tokenId });
    throw new Error("Token has no associated user");
  }

  const realUserId = userRef.id;
  const now = new Date();

  // Refuse an obvious replay before reading the person's history for it; the
  // transaction below is what decides.
  const lastSeen = lastCounterOf(tokenData);
  if (incomingCounter <= lastSeen) {
    rejectReplay(tokenId, realUserId, incomingCounter, lastSeen);
  }

  // Everything the answer needs, read while the counter transaction runs: the
  // person stands at the kiosk waiting for it.
  const profile = userRef.get().then(async (doc) => {
    const user = doc.data() as UserEntity | undefined;
    return { user, payload: await buildKioskUserPayload(realUserId, user) };
  }).catch((err: unknown) => {
    // Without its code: a transaction retries an "unavailable", but awaiting
    // the same failed read again can only keep the person waiting.
    throw new Error(
      `Profile not readable: ${err instanceof Error ? err.message : String(err)}`
    );
  });
  // Awaited below; a transaction that throws first must not leave the
  // rejection unhandled.
  profile.catch(() => undefined);
  const ownVisits = loadVisitsForGreeting(userRef);
  // Started for every tap, before it is known whether this one greets: two
  // small reads, against a wait at the end.
  const material = loadGreetingMaterial(now);

  // Step 3: Verify SDM read counter is monotonically increasing (replay defense).
  // We read+write atomically so two concurrent requests with the same counter
  // can't both succeed. The badge's first greeting is noted in the same write;
  // `isFirstGreeting` decides how long it lasts (KIO-37).
  const firstGreetedAt = await db.runTransaction(async (tx) => {
    const token = (await tx.get(tokenRef)).data() as TokenEntity | undefined;
    const lastCounter = lastCounterOf(token);
    if (incomingCounter <= lastCounter) {
      rejectReplay(tokenId, realUserId, incomingCounter, lastCounter);
    }
    const [{ payload }, visits] = await Promise.all([profile, ownVisits]);
    const greetedAt = token?.firstGreetedAt ?? null;
    // Only noted when the greeting screen surely shows:
    // with unreadable visits the badge gets its real first screen next time.
    const greets =
      visits !== null && landsOnGreeting(payload.profileComplete, visits);
    tx.update(tokenRef, {
      lastSdmCounter: incomingCounter,
      ...(greetedAt === null && greets
        ? { firstGreetedAt: Timestamp.fromDate(now) }
        : {}),
    });
    return greetedAt;
  });

  const [{ user, payload }, visits] = await Promise.all([profile, ownVisits]);

  // Step 4: Mint the synthetic-uid kiosk session (see kiosk_session.ts for
  // why the uid must NOT be the real user's), and build the greeting.
  // Never elevated: the badge alone must not reach the member area; the
  // step-up (kiosk_elevation.ts) adds the claim after an OTP (ADR-0041).
  const [{ customToken }, greeting] = await Promise.all([
    mintKioskSessionToken(realUserId, "tag"),
    user && landsOnGreeting(payload.profileComplete, visits)
      ? buildKioskGreeting({
          userRef,
          user,
          activeMembership: payload.activeMembership,
          visits,
          material,
          firstGreetedAt,
          now,
        })
      : null,
  ]);

  // Step 5: Return token and user information.
  // `userId` in the response is the REAL user, so the client can pre-fill
  // the form. The synthetic session UID is opaque to the client.
  return {
    registered: true,
    tokenId,
    uid: uidHex,
    customToken,
    ...payload,
    greeting,
  };
}

/**
 * Sentinel -1: a token that has never been tapped accepts any counter
 * (including 0). After the first tap, subsequent counters must strictly
 * increase. Real NTAG counters start at 0 and only go up.
 */
function lastCounterOf(token: Partial<TokenEntity> | undefined): number {
  return token?.lastSdmCounter ?? -1;
}

function rejectReplay(
  tokenId: string,
  userId: string,
  incomingCounter: number,
  lastCounter: number
): never {
  logger.warn("SDM counter replay rejected", {
    tokenId,
    userId,
    incomingCounter,
    lastCounter,
  });
  throw new TagRejectedError("SDM replay detected: counter not advancing");
}

/**
 * Callable wrapper for the kiosk tag-tap checkout. Routed via the `authCall`
 * dispatcher so it shares CORS handling with every other web callable (no raw
 * Express endpoint, no hand-rolled preflight). The `bearer` is a soft
 * revocation/audit gate carried in the payload (the kiosk Electron bridge
 * supplies it); the real security is the SDM tag crypto + the synthetic-UID
 * custom token. Skipped in the emulator so E2E needs no secret in seed data.
 */
export const verifyTagCheckoutHandler = async (
  request: CallableRequest<VerifyTagRequest & { bearer?: string }>
): Promise<VerifyTagResponse> => {
  const { picc, cmac, bearer } = request.data ?? ({} as VerifyTagRequest);

  assertKioskBearer(bearer, "verifyTagCheckout");

  try {
    return await handleVerifyTagCheckout(
      { picc, cmac },
      {
        terminalKey: terminalKey.value(),
        masterKey: diversificationMasterKey.value(),
        systemName: diversificationSystemName.value(),
      }
    );
  } catch (error: any) {
    const log = error instanceof TagRejectedError ? logger.warn : logger.error;
    log("Tag verification failed", { error: error?.message });
    throw new HttpsError(
      "invalid-argument",
      error?.message || "Tag verification failed"
    );
  }
};
