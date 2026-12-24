// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Every operation Claude can propose (ADR-0057). */

import { hasOwn } from "../query/fields";
import { BADGES_AREA, BADGE_OPERATIONS } from "./badges";
import { INVENTORY_AREA, INVENTORY_OPERATIONS } from "./catalog";
import { BILLS_AREA, BILL_OPERATIONS } from "./bills";
import { GREETINGS_AREA, GREETING_OPERATIONS } from "./greetings";
import { MEMBERSHIPS_AREA, MEMBERSHIP_OPERATIONS } from "./memberships";
import type { Area, AreaName, Operation } from "./operation";
import { PERMISSIONS_AREA, PERMISSION_OPERATIONS } from "./permissions";
import { VISITS_AREA, VISIT_OPERATIONS } from "./visits";

export const AREAS: Readonly<Record<AreaName, Area>> = {
  greetings: GREETINGS_AREA,
  memberships: MEMBERSHIPS_AREA,
  permissions: PERMISSIONS_AREA,
  badges: BADGES_AREA,
  inventory: INVENTORY_AREA,
  visits: VISITS_AREA,
  bills: BILLS_AREA,
};

export const OPERATIONS: Readonly<Record<string, Operation>> = Object.fromEntries(
  [
    ...GREETING_OPERATIONS,
    ...MEMBERSHIP_OPERATIONS,
    ...PERMISSION_OPERATIONS,
    ...BADGE_OPERATIONS,
    ...INVENTORY_OPERATIONS,
    ...VISIT_OPERATIONS,
    ...BILL_OPERATIONS,
  ].map((op) => [op.name, op])
);

export const isOperation = (name: string): boolean => hasOwn(OPERATIONS, name);
