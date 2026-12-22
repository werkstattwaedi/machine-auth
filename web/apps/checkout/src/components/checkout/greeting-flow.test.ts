// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { KioskGreeting } from "@oww/shared"
import {
  advanceFlow,
  initialFlow,
  type GreetingFlow,
  type GreetingFlowInput,
} from "./greeting-flow"

const greeting: KioskGreeting = {
  layout: "standard",
  title: "Hoi",
  line: "",
  tiles: null,
  illustrationSvg: null,
  tint: "#f6edd8",
  howto: null,
  countdownSeconds: 5,
}
const firstBadge = { ...greeting, countdownSeconds: null }

const input = (over: Partial<GreetingFlowInput> = {}): GreetingFlowInput => ({
  enabled: true,
  tap: "p1",
  verifying: false,
  identified: false,
  verified: false,
  checkoutLoading: false,
  openCheckout: null,
  greeting: null,
  startedBy: null,
  ...over,
})
const run = (flow: GreetingFlow, ...steps: Partial<GreetingFlowInput>[]) =>
  steps.reduce((f, step) => advanceFlow(f, input(step)), flow)

const greeted = { identified: true, verified: true, greeting }
const verified = (over: Partial<GreetingFlowInput>) =>
  run(initialFlow(null), { verifying: true }, over)

describe("where a badge tap leads", () => {
  it.each<[string, Partial<GreetingFlowInput>, GreetingFlow["phase"]]>([
    ["no open checkout", greeted, "greeting"],
    ["the open-checkout query unanswered", { ...greeted, checkoutLoading: true }, "loading"],
    ["today's checkout open, whatever the greeting", { ...greeted, openCheckout: "/checkin" }, "card"],
    ["an earlier day's checkout open", { ...greeted, openCheckout: "/checkout" }, "idle"],
    ["no greeting, or an incomplete profile", { ...greeted, greeting: null }, "idle"],
    ["an unknown badge or a failed check", {}, "idle"],
    ["a failed check over an older session with a greeting", { ...greeted, verified: false }, "idle"],
  ])("%s", (_name, over, phase) => {
    expect(verified(over).phase).toBe(phase)
  })

  it("stays put without a tap, and away from the check-in", () => {
    expect(run(initialFlow(null), greeted).phase).toBe("idle")
    expect(run(initialFlow(null), { verifying: true, enabled: false }).phase).toBe("idle")
    expect(run(verified(greeted), { ...greeted, enabled: false }).phase).toBe("idle")
  })

  it("runs a countdown only when the greeting has one", () => {
    expect(verified(greeted).countdownRunning).toBe(true)
    expect(verified({ ...greeted, greeting: firstBadge }).countdownRunning).toBe(false)
  })

  it("comes without its countdown when somebody pressed something meanwhile", () => {
    const loading = run(initialFlow(null), { verifying: true })
    const flow = run({ ...loading, touched: true }, greeted)
    expect(flow).toMatchObject({ phase: "greeting", countdownRunning: false })
  })

  it("settles: the same input changes nothing", () => {
    const flow = verified(greeted)
    expect(run(flow, greeted)).toBe(flow)
  })
})

describe("on the greeting", () => {
  it("a checkout opened by something else takes the person to it", () => {
    expect(run(verified(greeted), { ...greeted, openCheckout: "/checkin" }).phase).toBe("visit")
  })
  it("their own start doesn't", () => {
    const starting = { ...verified(greeted), startTried: true }
    expect(run(starting, { ...greeted, openCheckout: "/checkin" }).phase).toBe("greeting")
  })
  it("ends when another tap comes into the address", () => {
    expect(run(verified(greeted), { ...greeted, tap: "p0" }).phase).toBe("idle")
  })
  it("ends with the session", () => {
    expect(run(verified(greeted), {}).phase).toBe("idle")
  })
})

describe("a second badge", () => {
  const fresh = initialFlow("badge")
  it("keeps the wall up until its check has begun and answered", () => {
    expect(run(fresh, {}).phase).toBe("switching")
    expect(run(fresh, {}, { verifying: true }).phase).toBe("switching")
    const flow = run(fresh, {}, { verifying: true }, { ...greeted, tap: "p2", startedBy: "Ada" })
    expect(flow).toMatchObject({ phase: "greeting", tap: "p2", startedBy: "Ada" })
  })
  it("lands on their own visit, or back on the start screen", () => {
    const checked = run(fresh, { verifying: true })
    expect(run(checked, { ...greeted, openCheckout: "/checkin" }).phase).toBe("card")
    expect(run(checked, {}).phase).toBe("leaving")
    expect(run(checked, { ...greeted, verified: false }).phase).toBe("leaving")
  })
  it("tapped while the wall goes back into the field, is greeted too", () => {
    const back = initialFlow("start")
    expect(run(back, {})).toBe(back)
    expect(run(back, { verifying: true }, greeted).phase).toBe("greeting")
  })
  it("leaves the old page waiting for the reload", () => {
    const handedOff: GreetingFlow = { ...verified(greeted), phase: "switching" }
    expect(run(handedOff, { ...greeted, openCheckout: "/checkin" })).toBe(handedOff)
  })
})
