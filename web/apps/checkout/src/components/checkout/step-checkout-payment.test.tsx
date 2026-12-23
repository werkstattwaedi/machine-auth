// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Choosing the payment on the Check Out page (issue #750): the buttons in
 * the footer (#833), a CHF 0 visit's single action, step 4 in place and "Zurück"
 * back to an editable step 3 that kept the donation.
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, cleanup, fireEvent } from "@testing-library/react"
import { useState } from "react"
import { StepCheckout, SpendeCard } from "./step-checkout"
import type { CheckoutPerson } from "./use-checkout-state"
import type { CheckoutItemLocal } from "@/components/usage/inline-rows"
import type { PricingConfig } from "@modules/lib/workshop-config"
import type { UsageType } from "@modules/lib/pricing"
import type { PaymentMethod } from "@oww/shared"
import type { PaymentChoice } from "./payment-methods"
import type { TerminalPaymentState } from "./use-terminal-payment"

afterEach(cleanup)

function config(adultFee: number): PricingConfig {
  return {
    entryFees: {
      erwachsen: { regular: adultFee },
      kind: { regular: 0 },
      firma: { regular: 0 },
    },
    workshops: {} as PricingConfig["workshops"],
    slaLayerPrice: { none: 0.01, member: 0.008 },
    labels: { units: {}, discounts: { none: "Normal", member: "Mitglied" } },
  }
}

const persons: CheckoutPerson[] = [
  {
    id: "p1",
    firstName: "Max",
    lastName: "Muster",
    email: "max@example.com",
    userType: "erwachsen",
    termsAccepted: true,
    isPreFilled: false,
    usageType: "regular",
  },
]

function Harness({
  fee = 15,
  methods = ["rechnung", "raisenow"],
  onCommit = async () => {},
  onBack = () => {},
  onChoice = () => {},
  onStartOnline,
  startingOnline,
  onlineReady,
  initialTip = 0,
  shownEmail,
}: {
  onStartOnline?: () => void
  startingOnline?: boolean
  onlineReady?: boolean
  initialTip?: number
  shownEmail?: (email: string) => string
  fee?: number
  methods?: PaymentMethod[]
  onCommit?: (choice: PaymentChoice) => Promise<void>
  onBack?: () => void
  onChoice?: (choice: PaymentChoice | null) => void
}) {
  const [tip, setTip] = useState(initialTip)
  const [choice, setChoice] = useState<PaymentChoice | null>(null)
  return (
    <StepCheckout
      persons={persons}
      visitUsageType="regular"
      tip={tip}
      setTip={setTip}
      paymentMethods={methods}
      paymentChoice={choice}
      onPaymentChoiceChange={(c) => {
        onChoice(c)
        setChoice(c)
      }}
      onCommit={onCommit}
      onBack={onBack}
      onStartOnline={onStartOnline}
      startingOnline={startingOnline}
      onlineReady={onlineReady}
      submitting={false}
      submitError={null}
      items={[] as CheckoutItemLocal[]}
      config={config(fee)}
      shownEmail={shownEmail}
    />
  )
}

function folded(testId: string): boolean {
  return !!screen.getByTestId(testId).closest("[aria-hidden='true']")
}

describe("StepCheckout — payment choice (#750, #833)", () => {
  it("offers a footer button per offered method, nothing preselected, no way to skip ahead", () => {
    render(<Harness />)
    expect(screen.getByTestId("payment-option-rechnung")).toBeTruthy()
    expect(screen.getByTestId("payment-option-raisenow")).toBeTruthy()
    expect(screen.queryByTestId("payment-frame")).toBeNull()
    expect(screen.queryByRole("button", { name: /Weiter/ })).toBeNull()
  })

  it("names the payer's address the way the session may see it (ACC-10)", () => {
    render(<Harness shownEmail={(e) => `masked(${e})`} />)
    fireEvent.click(screen.getByTestId("payment-option-rechnung"))
    expect(screen.getByTestId("payment-frame").textContent).toContain(
      "masked(max@example.com)",
    )
    expect(screen.getByTestId("payment-frame").textContent).not.toContain(
      " max@example.com",
    )
  })

  it("choosing a method shows step 4 in place; its button commits that method", () => {
    const onCommit = vi.fn(async () => {})
    render(<Harness onCommit={onCommit} />)

    fireEvent.click(screen.getByTestId("payment-option-rechnung"))

    // The footer's pay buttons give way to the box's commit button (#833).
    expect(screen.queryByTestId("payment-option-rechnung")).toBeNull()
    expect(screen.getByTestId("payment-frame")).toBeTruthy()
    expect(onCommit).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Auf Rechnung bezahlen" }))
    expect(onCommit).toHaveBeenCalledWith("rechnung")
  })

  it("TWINT commits from its pay button, not from choosing it in the footer", () => {
    const onCommit = vi.fn(async () => {})
    render(<Harness onCommit={onCommit} />)

    fireEvent.click(screen.getByTestId("payment-option-raisenow"))
    expect(onCommit).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: /Mit TWINT bezahlen/ }))
    expect(onCommit).toHaveBeenCalledWith("raisenow")
  })

  it("paying online leaves from step 3, with no step 4 and no close (ADR-0056)", () => {
    const onStartOnline = vi.fn()
    const onChoice = vi.fn()
    const onCommit = vi.fn(async () => {})
    render(
      <Harness
        methods={["rechnung", "wallee_web"]}
        onStartOnline={onStartOnline}
        onChoice={onChoice}
        onCommit={onCommit}
      />,
    )
    fireEvent.click(screen.getByTestId("payment-option-wallee_web"))
    expect(onStartOnline).toHaveBeenCalledOnce()
    expect(onChoice).not.toHaveBeenCalled()
    expect(onCommit).not.toHaveBeenCalled()
  })

  it("on the way to Wallee's page nothing else can be chosen", () => {
    render(<Harness methods={["rechnung", "wallee_web"]} startingOnline />)
    for (const name of ["rechnung", "wallee_web"]) {
      expect(screen.getByTestId<HTMLButtonElement>(`payment-option-${name}`).disabled).toBe(true)
    }
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Zurück" }).disabled).toBe(true)
  })

  it("paying online waits for the visit to load, the others don't", () => {
    render(<Harness methods={["rechnung", "wallee_web"]} onlineReady={false} />)
    const disabled = (id: string) =>
      screen.getByTestId<HTMLButtonElement>(`payment-option-${id}`).disabled
    expect(disabled("wallee_web")).toBe(true)
    expect(disabled("rechnung")).toBe(false)
  })

  it("starts from the donation a failed payment brought back", () => {
    render(<Harness initialTip={5} />)
    expect(screen.getByLabelText<HTMLInputElement>("Trinkgeld/Spende").value).toContain("5")
    expect(screen.getByTestId("checkout-total").textContent).toContain("20.00")
  })

  it("Zurück on step 4 returns to an editable step 3 that kept the donation", () => {
    const onBack = vi.fn()
    render(<Harness onBack={onBack} />)

    const spende = screen.getByLabelText("Trinkgeld/Spende") as HTMLInputElement
    fireEvent.focus(spende)
    fireEvent.change(spende, { target: { value: "5" } })
    fireEvent.blur(spende)

    fireEvent.click(screen.getByTestId("payment-option-rechnung"))
    fireEvent.click(screen.getByRole("button", { name: /Zurück/ }))

    expect(onBack).not.toHaveBeenCalled()
    expect(folded("payment-option-rechnung")).toBe(false)
    expect((screen.getByLabelText("Trinkgeld/Spende") as HTMLInputElement).value).toBe("5.00")

    // On step 3, Zurück leaves for the visit page.
    fireEvent.click(screen.getByRole("button", { name: /Zurück/ }))
    expect(onBack).toHaveBeenCalledOnce()
  })

  it("a CHF 0 visit offers the single free action, which commits at once (BIL-8)", () => {
    const onCommit = vi.fn(async () => {})
    render(<Harness fee={0} onCommit={onCommit} />)

    expect(screen.queryByTestId("payment-option-rechnung")).toBeNull()
    fireEvent.click(screen.getByTestId("payment-option-free"))
    expect(onCommit).toHaveBeenCalledWith("free")
  })

  it("a donation on a CHF 0 visit brings the payment buttons back", () => {
    render(<Harness fee={0} />)
    expect(screen.getByTestId("payment-option-free")).toBeTruthy()

    fireEvent.change(screen.getByLabelText("Trinkgeld/Spende"), { target: { value: "3" } })

    expect(screen.queryByTestId("payment-option-free")).toBeNull()
    expect(screen.getByTestId("payment-option-rechnung")).toBeTruthy()
  })
})

describe("StepCheckout — the commit's hand-off", () => {
  it("keeps the amount being paid while the close empties the cart", () => {
    const base = {
      persons,
      visitUsageType: "regular" as UsageType,
      tip: 0,
      setTip: () => {},
      paymentMethods: ["rechnung"] as PaymentMethod[],
      paymentChoice: "rechnung" as PaymentChoice,
      onPaymentChoiceChange: () => {},
      onBack: () => {},
      submitError: null,
      items: [] as CheckoutItemLocal[],
    }
    const { rerender } = render(
      <StepCheckout {...base} config={config(15)} onCommit={async () => {}} submitting={false} />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Auf Rechnung bezahlen" }))
    // The close is in flight and the closed checkout's fees are gone.
    rerender(<StepCheckout {...base} config={config(0)} onCommit={async () => {}} submitting />)
    expect(screen.getByTestId("payment-frame").textContent).toContain("15.00")
  })
})

describe("SpendeCard — collapsed on a phone", () => {
  function renderCard(spende: number) {
    return render(
      <SpendeCard
        spende={spende}
        onSpendeChange={() => {}}
        roundUpEnabled={false}
        roundUpBase={15}
        roundUpOptions={[]}
        roundUpTarget={null}
        roundUpDelta={0}
        onRoundUpToggle={() => {}}
        onRoundUpTarget={() => {}}
        startCollapsed
      />,
    )
  }

  it("starts as one line and opens on tap", () => {
    renderCard(0)
    expect(screen.queryByLabelText("Trinkgeld/Spende")).toBeNull()
    fireEvent.click(screen.getByRole("button", { expanded: false }))
    expect(screen.getByLabelText("Trinkgeld/Spende")).toBeTruthy()
  })

  it("shows the amount once one is set", () => {
    renderCard(5)
    expect(screen.getByRole("button", { expanded: false }).textContent).toContain("5.00")
  })
})

describe("StepCheckout — payment terminal (ADR-0051)", () => {
  function TerminalHarness({
    terminal,
    onStart = () => {},
    onAbort = async () => {},
  }: {
    terminal: TerminalPaymentState | null
    onStart?: () => void
    onAbort?: () => Promise<void>
  }) {
    const [choice, setChoice] = useState<PaymentChoice | null>(null)
    return (
      <StepCheckout
        persons={persons}
        visitUsageType="regular"
        tip={0}
        setTip={() => {}}
        paymentMethods={["wallee_terminal", "rechnung"]}
        paymentChoice={choice}
        onPaymentChoiceChange={setChoice}
        onCommit={async () => {}}
        onBack={() => {}}
        terminal={terminal}
        onStartTerminal={onStart}
        onAbortTerminal={onAbort}
        submitting={false}
        submitError={null}
        items={[] as CheckoutItemLocal[]}
        config={config(15)}
      />
    )
  }

  const at = (phase: TerminalPaymentState["phase"]): TerminalPaymentState => ({
    phase,
    checkoutId: "co1",
    amount: 15,
    payerEmail: "max@example.com",
    errorText: phase === "error" ? "Das Terminal ist gerade nicht erreichbar." : null,
  })

  it("choosing the terminal arms it; there is no commit button", () => {
    const onStart = vi.fn()
    render(<TerminalHarness terminal={at("waiting")} onStart={onStart} />)
    fireEvent.click(screen.getByTestId("payment-option-wallee_terminal"))
    expect(onStart).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("terminal-waiting")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Am Terminal bezahlen" })).toBeNull()
  })

  it("a waiting terminal offers Abbrechen, which stops it and returns to step 3", async () => {
    const onAbort = vi.fn(async () => {})
    render(<TerminalHarness terminal={at("waiting")} onAbort={onAbort} />)
    fireEvent.click(screen.getByTestId("payment-option-wallee_terminal"))
    expect(screen.queryByRole("button", { name: /Zurück/ })).toBeNull()

    fireEvent.click(screen.getByTestId("terminal-cancel"))
    await vi.waitFor(() => expect(onAbort).toHaveBeenCalled())
    await vi.waitFor(() => expect(folded("payment-option-wallee_terminal")).toBe(false))
  })

  it("nothing leaves step 4 once a card was read", () => {
    render(<TerminalHarness terminal={at("processing")} />)
    fireEvent.click(screen.getByTestId("payment-option-wallee_terminal"))
    expect(screen.getByTestId("terminal-processing")).toBeTruthy()
    expect(screen.queryByTestId("terminal-cancel")).toBeNull()
    expect(screen.queryByRole("button", { name: /Zurück/ })).toBeNull()
  })

  it("after a decline: retry, or back to step 3", () => {
    const onStart = vi.fn()
    render(<TerminalHarness terminal={at("declined")} onStart={onStart} />)
    fireEvent.click(screen.getByTestId("payment-option-wallee_terminal"))
    expect(screen.getByTestId("terminal-declined")).toBeTruthy()
    fireEvent.click(screen.getByTestId("terminal-retry"))
    expect(onStart).toHaveBeenCalledTimes(2)
    expect(screen.getByRole("button", { name: /Zurück/ })).toBeTruthy()
  })

  it("a lost connection warns before paying again", () => {
    render(<TerminalHarness terminal={at("unknown")} />)
    fireEvent.click(screen.getByTestId("payment-option-wallee_terminal"))
    expect(screen.getByTestId("terminal-unknown")).toBeTruthy()
    expect(screen.getByText(/Zeigt das Terminal «bezahlt»/)).toBeTruthy()
  })

  it("the frame shows the attempt's amount, not the live total", () => {
    render(<TerminalHarness terminal={{ ...at("waiting"), amount: 42.5 }} />)
    fireEvent.click(screen.getByTestId("payment-option-wallee_terminal"))
    expect(screen.getByTestId("payment-frame").textContent).toContain("42.50")
  })
})
