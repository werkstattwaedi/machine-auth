// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Every operation Claude can propose (ADR-0057). */

import { hasOwn } from "../query/fields";
import { BADGES_AREA, BADGE_OPERATIONS } from "./badges";
import { INVENTORY_AREA, INVENTORY_OPERATIONS } from "./catalog";
import { GREETINGS_AREA, GREETING_OPERATIONS } from "./greetings";
import { MEMBERSHIPS_AREA, MEMBERSHIP_OPERATIONS } from "./memberships";
import type { Area, AreaName, Operation } from "./operation";
import { PERMISSIONS_AREA, PERMISSION_OPERATIONS } from "./permissions";

export const AREAS: Readonly<Record<AreaName, Area>> = {
  greetings: GREETINGS_AREA,
  memberships: MEMBERSHIPS_AREA,
  permissions: PERMISSIONS_AREA,
  badges: BADGES_AREA,
  inventory: INVENTORY_AREA,
};

export const OPERATIONS: Readonly<Record<string, Operation>> = Object.fromEntries(
  [
    ...GREETING_OPERATIONS,
    ...MEMBERSHIP_OPERATIONS,
    ...PERMISSION_OPERATIONS,
    ...BADGE_OPERATIONS,
    ...INVENTORY_OPERATIONS,
  ].map((op) => [op.name, op])
);

export const isOperation = (name: string): boolean => hasOwn(OPERATIONS, name);
