// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * @fileoverview The greeting of a kiosk badge tap (#872, KIO-34 … KIO-41).
 *
 * A tap goes: context (greeting_context.ts) → situation → content
 * (`chooseGreetingContent`) → filled `KioskGreeting`. The countdown follows
 * the situation alone, never the content, so no text can bring back a visit
 * that starts by itself on a badge's first tap.
 *
 * Nothing here may fail the tap: whatever goes wrong ends in a warning and
 * the built-in greeting.
 */

import type { DocumentReference, Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {
  BUILT_IN_FIRST_BADGE,
  BUILT_IN_GREETING,
  DEFAULT_GREETING_SETTINGS,
  DEFAULT_GREETING_TINT,
  fillGreeting,
  type GreetingLayoutId,
  type GreetingSituation,
  type GreetingText,
  type KioskGreeting,
} from "@oww/shared";
import type { UserEntity } from "../types/firestore_entities";
import {
  loadOwnVisits,
  summarizeVisits,
  type GreetingContext,
  type OwnVisit,
} from "./greeting_context";

/** With fewer earlier days than this a person gets more time and the how-to. */
const NEWCOMER_DAYS = 5;

/**
 * How long a badge keeps its first greeting. The answer to the first tap may
 * never reach the screen (a wobbling badge is read twice, a call fails), and
 * the tap after it must not start a visit by itself. Seeing the explanation
 * twice is harmless.
 */
const FIRST_GREETING_MS = 10 * 60 * 1000;

/** What the greeting says and looks like, placeholders not filled in yet. */
export interface GreetingContent {
  layout: GreetingLayoutId;
  text: GreetingText;
  illustrationSvg: string | null;
  tint: string;
  /** The newcomers' line; shown to newcomers only. */
  howto: string;
}

/**
 * The person's visits, or null when they couldn't be read. Never rejects, so
 * it can be started early and awaited wherever it is needed.
 */
export async function loadVisitsForGreeting(
  userRef: DocumentReference
): Promise<OwnVisit[] | null> {
  try {
    return await loadOwnVisits(userRef);
  } catch (err) {
    warn("visits not readable", userRef.id, err);
    return null;
  }
}

/**
 * Whether the tap lands on the greeting screen (KIO-34): the profile is
 * complete (else the welcome onboarding runs) and no visit is open. A visit
 * awaiting its terminal payment is not the open visit any more (#812).
 * With unreadable visits the answer is yes; the kiosk's own look at the open
 * visit still decides where it goes.
 */
export function landsOnGreeting(
  profileComplete: boolean,
  visits: readonly OwnVisit[] | null
): boolean {
  return profileComplete && !visits?.some((v) => v.status === "open");
}

/**
 * Take the person's not yet celebrated membership (KIO-38): true for exactly
 * one tap per membership. A transaction of its own, apart from the tap's
 * counter transaction, so that trouble on the users doc can't refuse a tap.
 */
async function claimMembershipCelebration(
  userRef: DocumentReference,
  user: UserEntity
): Promise<boolean> {
  const pending = pendingCelebration(user);
  if (pending === null) return false;
  try {
    return await userRef.firestore.runTransaction(async (tx) => {
      const fresh = (await tx.get(userRef)).data() as UserEntity | undefined;
      if (!fresh || pendingCelebration(fresh) !== pending) return false;
      tx.update(userRef, { celebratedMembershipId: pending });
      return true;
    });
  } catch (err) {
    warn("membership celebration not claimed", userRef.id, err);
    return false;
  }
}

function pendingCelebration(user: UserEntity): string | null {
  const id = user.activeMembership?.id ?? null;
  return id !== null && id !== user.celebratedMembershipId ? id : null;
}

/** The greeting without any curated content (KIO-37, KIO-41). */
export function builtInContent(
  situation: GreetingSituation | undefined
): GreetingContent {
  const first = situation === "firstBadge";
  return {
    layout: first ? "steps" : "standard",
    text: first ? BUILT_IN_FIRST_BADGE : BUILT_IN_GREETING,
    illustrationSvg: null,
    tint: DEFAULT_GREETING_TINT,
    howto: DEFAULT_GREETING_SETTINGS.howto,
  };
}

/** Which greeting `ctx` gets. A rejection falls back to the built-in one. */
async function chooseGreetingContent(
  ctx: GreetingContext
): Promise<GreetingContent> {
  return builtInContent(ctx.situation);
}

/** Fill the placeholders and add what follows the situation, not the content. */
export function fillContent(
  ctx: Pick<
    GreetingContext,
    "firstName" | "dayNumber" | "presenceDays" | "situation"
  >,
  content: GreetingContent
): KioskGreeting {
  const values = { name: ctx.firstName, n: ctx.dayNumber };
  const fill = (text: string) => fillGreeting(text, values);
  const first = ctx.situation === "firstBadge";
  const newcomer = ctx.presenceDays < NEWCOMER_DAYS;
  return {
    layout: content.layout,
    title: fill(content.text.title),
    line: fill(content.text.line),
    tiles:
      content.text.tiles?.map((t) => ({
        heading: fill(t.heading),
        text: fill(t.text),
      })) ?? null,
    illustrationSvg: content.illustrationSvg,
    tint: content.tint,
    // The first-badge screen explains the same in its tiles.
    howto: newcomer && !first ? content.howto : null,
    countdownSeconds: first ? null : newcomer ? 8 : 5,
  };
}

export interface KioskGreetingInput {
  userRef: DocumentReference;
  user: UserEntity;
  /** The person holds a membership that really lists them (#745). */
  activeMembership: boolean;
  /** From `loadVisitsForGreeting`. */
  visits: readonly OwnVisit[] | null;
  /** The badge's `firstGreetedAt` before this tap; null = never greeted. */
  firstGreetedAt: Timestamp | null;
  now: Date;
}

/**
 * Whether this still is the badge's first greeting: never greeted, or greeted
 * a moment ago with no visit started since. The purchase of the badge itself,
 * minutes before its first tap, is no such visit.
 */
export function isFirstGreeting(
  firstGreetedAt: Timestamp | null,
  visits: readonly OwnVisit[] | null,
  now: Date
): boolean {
  if (firstGreetedAt === null) return true;
  const greeted = firstGreetedAt.toMillis();
  if (now.getTime() - greeted > FIRST_GREETING_MS) return false;
  return !visits?.some(
    (v) =>
      v.status !== "cancelled" && v.created && v.created.getTime() >= greeted
  );
}

/**
 * The greeting for a tap that lands on the greeting screen
 * (`landsOnGreeting`). Uses up a pending membership celebration. Never
 * rejects.
 */
export async function buildKioskGreeting(
  input: KioskGreetingInput
): Promise<KioskGreeting> {
  const { userRef, user, visits, now } = input;
  // Unreadable visits count as none: too much time and explanation is
  // harmless, a countdown on somebody's very first tap is not.
  const summary = summarizeVisits(visits ?? [], now);

  const newBadge = isFirstGreeting(input.firstGreetedAt, visits, now);
  let situation: GreetingSituation | undefined;
  if (newBadge && summary.presenceDays === 0) {
    // A pending celebration waits for the next greeting (KIO-38).
    situation = "firstBadge";
  } else if (
    visits !== null &&
    input.activeMembership &&
    (await claimMembershipCelebration(userRef, user))
  ) {
    situation = "membership";
  } else if (newBadge) {
    situation = "newBadge";
  }

  const ctx: GreetingContext = {
    userId: userRef.id,
    firstName: user.firstName ?? "",
    now,
    ...summary,
    situation,
  };
  // Without the visits the day number is a guess: no text may build on it.
  if (visits === null) return fillContent(ctx, builtInContent(situation));
  try {
    return fillContent(ctx, await chooseGreetingContent(ctx));
  } catch (err) {
    warn("no content, using the built-in greeting", userRef.id, err);
    return fillContent(ctx, builtInContent(situation));
  }
}

function warn(what: string, userId: string, err: unknown): void {
  logger.warn(`Kiosk greeting: ${what}`, {
    userId,
    error: err instanceof Error ? err.message : String(err),
  });
}
