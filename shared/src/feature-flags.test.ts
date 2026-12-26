// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  FEATURE_FLAGS,
  FEATURE_FLAG_IDS,
  differingFlags,
  featureFlagValuesOf,
  isFeatureEnabled,
  isFeatureFlag,
} from "./feature-flags"

const FLAG = FEATURE_FLAG_IDS[0]

// With no flags left the registry stays; its behaviour has nothing to run on.
describe.skipIf(!FLAG)("isFeatureEnabled", () => {
  it("is off until someone switches it on", () => {
    expect(isFeatureEnabled(FLAG, undefined, undefined)).toBe(false)
    expect(isFeatureEnabled(FLAG, {}, null)).toBe(false)
  })

  it("follows everyone's value, unless the person has their own", () => {
    expect(isFeatureEnabled(FLAG, { [FLAG]: true }, {})).toBe(true)
    expect(isFeatureEnabled(FLAG, { [FLAG]: true }, { [FLAG]: false })).toBe(false)
    expect(isFeatureEnabled(FLAG, { [FLAG]: false }, { [FLAG]: true })).toBe(true)
  })

  it("takes nothing but booleans for a value", () => {
    expect(isFeatureEnabled(FLAG, { [FLAG]: "true" }, { [FLAG]: 1 })).toBe(false)
    expect(isFeatureEnabled(FLAG, { [FLAG]: true }, { [FLAG]: null })).toBe(true)
  })

  it("finds what differs between environments; unset is off", () => {
    expect(differingFlags({ [FLAG]: true }, {})).toEqual([FLAG])
    expect(differingFlags({ [FLAG]: false }, undefined)).toEqual([])
  })
})

describe("feature flag registry", () => {
  it("drops stored flags the code no longer knows", () => {
    expect(featureFlagValuesOf({ goneForGood: true })).toEqual({})
    expect(isFeatureFlag("toString")).toBe(false)
    expect(isFeatureFlag("goneForGood")).toBe(false)
  })

  // Fails on purpose once a date has passed: switch the feature on for
  // everyone and remove the flag, or decide on a new date.
  it.each(Object.entries(FEATURE_FLAGS))("%s is not overdue for removal", (_id, info) => {
    expect(info.removeBy).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(info.removeBy >= new Date().toISOString().slice(0, 10)).toBe(true)
  })
})
