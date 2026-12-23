// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Back from Wallee's page without the session that left (ADR-0056): on a
 * phone, a TWINT app may open the return address in another browser. This one
 * may not know whose payment it is, nor claim that it went through.
 */
export function PaymentElsewhere({ children }: { children?: React.ReactNode }) {
  return (
    <div role="status" data-testid="payment-elsewhere" className="flex flex-col gap-3 max-w-2xl">
      <h2 className="font-heading font-bold text-xl">
        Diese Zahlung hast du in einem anderen Browser gestartet
      </h2>
      <p className="text-sm leading-relaxed">
        Dort siehst du, ob sie geklappt hat.
      </p>
      {children}
    </div>
  )
}
