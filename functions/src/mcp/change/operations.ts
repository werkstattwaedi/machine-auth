// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Every operation Claude can propose (ADR-0057). */

import { hasOwn } from "../query/fields";
import { GREETINGS_AREA, GREETING_OPERATIONS } from "./greetings";
import type { Area, AreaName, Operation } from "./operation";

export const AREAS: Readonly<Record<AreaName, Area>> = {
  greetings: GREETINGS_AREA,
};

export const OPERATIONS: Readonly<Record<string, Operation>> = Object.fromEntries(
  [...GREETING_OPERATIONS].map((op) => [op.name, op])
);

export const isOperation = (name: string): boolean => hasOwn(OPERATIONS, name);
