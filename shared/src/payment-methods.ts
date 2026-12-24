// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Payment methods offered at the end of a self-checkout, and the channels a
 * bill can be settled through.
 *
 * Method ids name the *integration*, not the payment brand: TWINT is
 * reachable through the RaiseNow paylink, the Wallee terminal and Wallee's
 * payment page, so a brand id wouldn't say which path the customer took. Method-specific behaviour (receipt vs. invoice, Beleg routing,
 * membership gating) is read from `PAYMENT_METHOD_INFO` — add new methods
 * here rather than as string literals at the call sites.
 */

import type { FeatureFlag } from "./feature-flags"

export const PAYMENT_METHODS = [
  "rechnung",
  "monthly",
  "raisenow",
  "wallee_terminal",
  "wallee_web",
] as const
export type PaymentMethod = (typeof PAYMENT_METHODS)[number]

export interface PaymentMethodInfo {
  /** Customer-facing label (German UI). */
  label: string
  /**
   * The customer pays inside the checkout flow, so the bill document asks
   * for no payment and carries no QR slip: a Beleg when the payment is the
   * customer's own statement (the RaiseNow paylink, ADR-0020, #763), a
   * Quittung when the provider confirms it (`confirmsPayment`).
   */
  paidDuringCheckout: boolean
  /** The bill becomes a Beleg that the monthly run folds into a Sammelrechnung. */
  isAggregated: boolean
  /** Only offered to members with an active membership. */
  requiresMembership: boolean
  /**
   * The payment provider confirms the payment, so the bill is born paid
   * (`paidAt` set) instead of carrying the customer's promise to pay. Such a
   * method never closes a checkout from the client: the provider's
   * confirmation does (ADR-0051, ADR-0056).
   */
  confirmsPayment: boolean
  /**
   * Sends the person to the provider's page in their own browser, so the
   * shared kiosk can never offer it (`parsePaymentMethodList`).
   */
  ownDeviceOnly: boolean
  /**
   * The flag that must be on for a person to be offered the method, on top
   * of the operations config listing it (ADR-0058). It gates starting a
   * payment only, never settling one.
   */
  featureFlag: FeatureFlag | null
}

export const PAYMENT_METHOD_INFO: Readonly<
  Record<PaymentMethod, PaymentMethodInfo>
> = {
  rechnung: {
    label: "QR-Rechnung",
    paidDuringCheckout: false,
    isAggregated: false,
    requiresMembership: false,
    confirmsPayment: false,
    ownDeviceOnly: false,
    featureFlag: null,
  },
  monthly: {
    label: "Sammelrechnung",
    paidDuringCheckout: false,
    isAggregated: true,
    requiresMembership: true,
    confirmsPayment: false,
    ownDeviceOnly: false,
    featureFlag: null,
  },
  raisenow: {
    label: "TWINT",
    paidDuringCheckout: true,
    isAggregated: false,
    requiresMembership: false,
    confirmsPayment: false,
    ownDeviceOnly: false,
    featureFlag: null,
  },
  wallee_terminal: {
    label: "Karte / TWINT",
    paidDuringCheckout: true,
    isAggregated: false,
    requiresMembership: false,
    confirmsPayment: true,
    ownDeviceOnly: false,
    featureFlag: null,
  },
  wallee_web: {
    label: "Online bezahlen",
    paidDuringCheckout: true,
    isAggregated: false,
    requiresMembership: false,
    confirmsPayment: true,
    ownDeviceOnly: true,
    featureFlag: "walleeWeb",
  },
}

export function isPaymentMethod(value: unknown): value is PaymentMethod {
  return (
    typeof value === "string" &&
    (PAYMENT_METHODS as readonly string[]).includes(value)
  )
}

/** True when the customer pays inside the checkout flow (no QR slip). */
export function isPaidDuringCheckout(
  method: PaymentMethod | null | undefined
): boolean {
  return !!method && PAYMENT_METHOD_INFO[method].paidDuringCheckout
}

/**
 * Channels through which a bill's money actually arrived (`bills.paidVia`).
 * `free` is server-only (zero-amount bills); the Wallee ones only the
 * settlement writes, never an admin.
 */
export const PAID_VIA = [
  "raisenow",
  "ebanking",
  "free",
  "wallee_terminal",
  "wallee_web",
] as const
export type PaidVia = (typeof PAID_VIA)[number]

/**
 * Where the checkout runs. The kiosk is the shared workshop terminal
 * (Electron, ADR-0041); `web` is a customer's own phone or laptop.
 * Payment integrations are enabled per client type — the Wallee terminal
 * only exists at the kiosk, Wallee's payment page only on `web`.
 */
export const CLIENT_TYPES = ["kiosk", "web"] as const
export type ClientType = (typeof CLIENT_TYPES)[number]

/** What every client type offered before methods became configurable. */
export const DEFAULT_PAYMENT_METHODS: readonly PaymentMethod[] = [
  "rechnung",
  "monthly",
  "raisenow",
]

/**
 * Parses one client type's operations-config method list (comma-separated
 * ids). Empty means "not configured" and yields the defaults; an unknown
 * id, or one this client type can't use, throws, so a mistake in the config
 * fails the deploy instead of silently hiding a payment method.
 */
export function parsePaymentMethodList(
  csv: string | null | undefined,
  clientType: ClientType
): PaymentMethod[] {
  const ids = (csv ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (ids.length === 0) return [...DEFAULT_PAYMENT_METHODS]
  const methods: PaymentMethod[] = []
  for (const id of ids) {
    if (!isPaymentMethod(id)) {
      throw new Error(`Unknown payment method "${id}" in configured list "${csv}"`)
    }
    if (clientType === "kiosk" && PAYMENT_METHOD_INFO[id].ownDeviceOnly) {
      throw new Error(`Payment method "${id}" can't be offered at the kiosk`)
    }
    if (!methods.includes(id)) methods.push(id)
  }
  return methods
}

export type PaymentMethodConfig = Readonly<Record<ClientType, readonly PaymentMethod[]>>

/**
 * The methods one customer may be offered: the client type's configured
 * list minus the ones the customer is not eligible for or whose feature flag
 * is off for them. The checkout
 * narrows them to its two footer slots (`paymentSlots`, BIL-51); the
 * configured order no longer decides what comes first.
 */
export function enabledPaymentMethods(
  config: PaymentMethodConfig,
  clientType: ClientType,
  {
    isMember,
    hasFeature,
  }: { isMember: boolean; hasFeature: (flag: FeatureFlag) => boolean }
): PaymentMethod[] {
  return config[clientType].filter((m) => {
    const { requiresMembership, featureFlag } = PAYMENT_METHOD_INFO[m]
    return (
      (isMember || !requiresMembership) &&
      (featureFlag === null || hasFeature(featureFlag))
    )
  })
}

/**
 * True when any client type is configured for the method. The server also
 * checks its feature flag for the person (`assertPaymentMethodAllowed`).
 */
export function isPaymentMethodEnabledAnywhere(
  config: PaymentMethodConfig,
  method: PaymentMethod
): boolean {
  return CLIENT_TYPES.some((c) => config[c].includes(method))
}
