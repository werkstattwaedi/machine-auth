// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Back from Wallee's page to "Rechnungen" in a browser nobody is signed in to
 * (ADR-0055): a message of our own, not the sign-in page out of nowhere.
 */

import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"

let Layout: (() => React.JSX.Element) | null = null
let location: { pathname: string; search: object }
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: { component: () => React.JSX.Element }) => {
    Layout = opts.component
    return opts
  },
  Link: ({ children }: { children: React.ReactNode }) => <a href="/login">{children}</a>,
  useLocation: ({ select }: { select: (l: typeof location) => unknown }) => select(location),
}))
let auth: object
vi.mock("@modules/lib/auth", () => ({ useAuth: () => auth }))
vi.mock("@modules/lib/use-bridge", () => ({ useBridge: () => ({ available: false }) }))
vi.mock("@modules/components/authenticated-layout", () => ({
  AuthenticatedLayout: () => <div data-testid="layout" />,
}))
await import("./_authenticated")

const signedOut = { user: null, loading: false, sessionKind: null, userDoc: null }
const signedIn = { ...signedOut, user: { uid: "u1" }, sessionKind: "real" }
const guest = { ...signedOut, user: { uid: "a1" }, sessionKind: "anonymous" }
const returned = { pathname: "/account/bills", search: { paid: "b1" } }
const plain = { pathname: "/account/bills", search: {} }

afterEach(cleanup)

it.each([
  ["signed out, returned", signedOut, returned, true],
  ["a guest, returned", guest, returned, true],
  ["still loading", { ...signedOut, loading: true }, returned, false],
  ["signed in, returned", signedIn, returned, false],
  ["signed out, any other way", signedOut, plain, false],
])("%s", (_name, session, at, message) => {
  auth = session
  location = at
  const Component = Layout!
  render(<Component />)
  expect(!!screen.queryByTestId("payment-elsewhere")).toBe(message)
  expect(!!screen.queryByTestId("layout")).toBe(!message)
})
