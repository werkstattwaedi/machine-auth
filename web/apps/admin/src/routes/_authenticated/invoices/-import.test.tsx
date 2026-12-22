// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

let Page: () => React.JSX.Element
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: { component: () => React.JSX.Element }) => {
    Page = opts.component
    return opts
  },
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}))
let bills: object[] = []
vi.mock("@modules/lib/firestore", () => ({
  useCollection: () => ({ data: bills, loading: false, error: null }),
}))
vi.mock("@modules/lib/firebase-context", () => ({ useDb: () => ({}), useFunctions: () => ({}) }))
vi.mock("@modules/lib/firestore-helpers", () => ({ billsCollection: () => ({}) }))
vi.mock("@modules/lib/lookup", () => ({ useLookup: () => ({ users: new Map() }), resolveRef: () => "" }))
vi.mock("firebase/firestore", async (original) => ({
  ...(await original<typeof import("firebase/firestore")>()),
  orderBy: () => ({}),
  limit: () => ({}),
}))
const toast = { success: vi.fn(), warning: vi.fn(), error: vi.fn() }
vi.mock("sonner", () => ({ toast }))
const server: Record<string, (data: unknown) => unknown> = {}
const calls: string[] = []
vi.mock("@modules/lib/rpc", () => ({
  rpcCallable: (_f: unknown, _g: string, method: string) => async (data: unknown) => {
    calls.push(method)
    return { data: server[method]?.(data) }
  },
}))
await import("./import")

const REFERENCE = "RF29000100042"
const statement = (withPayment: boolean) => `<?xml version="1.0"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><Stmt>
<FrToDt><FrDtTm>2026-06-01T00:00:00</FrDtTm><ToDtTm>2026-06-30T23:59:59</ToDtTm></FrToDt>
<Acct><Id><IBAN>CH9300762011623852957</IBAN></Id></Acct>${
  withPayment
    ? `<Ntry><Amt Ccy="CHF">84.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><NtryDtls><TxDtls><RmtInf><Strd>
<CdtrRefInf><Ref>${REFERENCE}</Ref></CdtrRefInf></Strd></RmtInf></TxDtls></NtryDtls></Ntry>`
    : ""
}</Stmt></BkToCstmrStmt></Document>`

async function upload(withPayment: boolean) {
  const { container } = render(<Page />)
  await userEvent.upload(
    container.querySelector<HTMLInputElement>('input[type="file"]')!,
    new File([statement(withPayment)], "s.xml", { type: "application/xml" }),
  )
}

describe("statement import", () => {
  beforeEach(() => {
    bills = [{ id: "b1", referenceNumber: 100042, amount: 84, paidAt: null, checkouts: [] }]
    calls.length = 0
    Object.values(toast).forEach((t) => t.mockReset())
    server.adminMarkBillsPaid = () => ({ paid: 1, alreadyPaid: [], rejected: [] })
    server.adminRecordStatementImport = () => ({ outcome: "recorded", reconciledUntilMs: 1 })
  })
  afterEach(cleanup)

  it("books the payments, then records the statement", async () => {
    await upload(true)
    await userEvent.click(await screen.findByRole("button", { name: "Zahlungen buchen" }))
    await waitFor(() =>
      expect(calls).toEqual(["adminMarkBillsPaid", "adminRecordStatementImport"]),
    )
  })

  it("shows a bank payment on a bill already paid online as paid twice", async () => {
    bills = [{ ...bills[0], paidAt: new Date(), paidVia: "wallee_web" }]
    await upload(true)
    expect(await screen.findByTestId("paid-twice")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Zahlungen buchen" })).toBeNull()
  })

  it("completes a statement without a match", async () => {
    await upload(false)
    await userEvent.click(await screen.findByRole("button", { name: "Abgleich abschliessen" }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce())
    expect(calls).toEqual(["adminRecordStatementImport"])
  })

  it("doesn't record while a matched payment couldn't be booked", async () => {
    server.adminMarkBillsPaid = () => ({ paid: 0, alreadyPaid: [], rejected: ["b1"] })
    await upload(true)
    await userEvent.click(await screen.findByRole("button", { name: "Zahlungen buchen" }))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledOnce())
    expect(calls).toEqual(["adminMarkBillsPaid"])
  })

  it("can be repeated when only the recording failed", async () => {
    server.adminRecordStatementImport = () => {
      throw new Error("offline")
    }
    await upload(true)
    const button = await screen.findByRole("button", { name: "Zahlungen buchen" })
    await userEvent.click(button)
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce())
    // The payments are booked: neither message may say otherwise.
    expect(toast.success).toHaveBeenCalledOnce()
    expect(toast.error.mock.calls[0][0]).not.toMatch(/gebucht/)
    expect((button as HTMLButtonElement).disabled).toBe(false)
  })

  it("warns about a missing earlier statement", async () => {
    server.adminRecordStatementImport = () => ({ outcome: "gap", reconciledUntilMs: 1 })
    await upload(false)
    await userEvent.click(await screen.findByRole("button", { name: "Abgleich abschliessen" }))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledOnce())
  })
})
