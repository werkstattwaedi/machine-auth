// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Changes to badges. */

import { getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { z } from "zod";
import { isBadgeEligibleFree } from "../../badge/shared";
import type { UserEntity } from "../../types/firestore_entities";
import { membershipOf } from "./memberships";
import { operation, recordInput, type Area } from "./operation";
import { refuse, say } from "./phrase";

const setBadge = operation({
  name: "set_badge",
  area: "badges",
  capability: "people.write",
  description: "Blocks a badge, such as a lost one, or unblocks it.",
  label: ({ blocked }) => (blocked ? "Badge sperren" : "Badge entsperren"),
  input: z.strictObject({
    badge: recordInput("the badge (tokens)"),
    blocked: z.boolean(),
  }),
  async plan({ draft, load, now }, { badge, blocked }) {
    const { ref, data } = await load(badge, "tokens");
    const holder = data.userId as DocumentReference;
    const user = await draft.get(holder);
    if (!blocked && !user) throw refuse`Zu diesem Badge gibt es keine Person mehr.`;
    if (!!data.deactivated !== blocked) {
      draft.put(ref, { ...data, deactivated: blocked ? now : null });
    }

    return async () => {
      if (!user) return { effects: [] };
      if (!blocked) return { effects: [say`Wer diesen Badge hat, ist wieder ${holder}.`] };
      const tokens = getFirestore().collection("tokens");
      const active = await draft.find(
        tokens,
        tokens.where("userId", "==", holder),
        (token) => (token.userId as DocumentReference).id === holder.id && !token.deactivated
      );
      if (active.length > 0) {
        return { effects: [say`${holder} hat noch ${active.length} andere aktive Badges.`] };
      }
      const membership = await membershipOf(draft, user, now.toMillis());
      const free = isBadgeEligibleFree(user as unknown as UserEntity, membership !== null);
      return {
        effects: [
          free
            ? say`${holder} hat danach keinen aktiven Badge. Der nächste ist gratis.`
            : say`${holder} hat danach keinen aktiven Badge.`,
        ],
      };
    };
  },
});

export const BADGE_OPERATIONS = [setBadge];

export const BADGES_AREA: Area = {
  description:
    "The badges people hold to machines and the kiosk. Read them with query_data from tokens, " +
    "by userId. A blocked one stops working at once; a session that runs goes on. A new badge " +
    "can't be registered here, that takes the badge itself.",
};
