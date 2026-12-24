// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { McpAuthRequestInfo, McpPage, McpQueryPage } from "@oww/shared"

// The server, one answer per method. Everything below it is the real code.
const server = vi.hoisted(() => ({
  handlers: {} as Record<string, (payload: unknown) => unknown>,
  calls: [] as Array<{ method: string; payload: unknown }>,
}))
vi.mock("@modules/lib/rpc", () => ({
  rpcCallable: (_functions: unknown, group: string, method: string) => async (payload: unknown) => {
    expect(group).toBe("authCall")
    server.calls.push({ method, payload })
    return { data: await server.handlers[method](payload) }
  },
  reportRpcError: vi.fn(),
}))
vi.mock("firebase/functions", () => ({ httpsCallable: () => () => Promise.resolve({}) }))

const FUNCTIONS = vi.hoisted(() => ({}))
vi.mock("@modules/lib/firebase-context", () => ({
  useFunctions: () => FUNCTIONS,
  useDb: () => FUNCTIONS,
  useFirebaseAuth: () => ({ currentUser: session.user }),
}))
const session = vi.hoisted(() => ({
  user: { uid: "a1", email: "admin@example.ch" } as { uid: string; email: string } | null,
}))
vi.mock("@modules/lib/auth", () => ({ useAuth: () => session }))
const navigate = vi.hoisted(() => vi.fn())
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  useNavigate: () => navigate,
}))
vi.mock("@modules/lib/firestore-helpers", () => ({ usersCollection: () => ({}) }))
vi.mock("@modules/lib/firestore", () => ({
  useCollection: () => ({
    loading: false,
    data: [
      { id: "u1", firstName: "Zoë", lastName: "Müller", email: "zoe@example.ch" },
      { id: "u2", firstName: "Zoë", lastName: "Müller", email: "zoe.2@example.ch" },
      { id: "u3", firstName: "Bruno", lastName: "Bastler", email: null },
    ],
  }),
}))
const connect = vi.hoisted(() => ({
  confirmWithGoogle: vi.fn(),
  signInWithGoogle: vi.fn(),
  leaveTo: vi.fn(),
}))
vi.mock("@/lib/google", () => connect)
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock("sonner", () => ({ toast }))

import { reportRpcError } from "@modules/lib/rpc"
import { ClaudePage } from "./claude-page"
import { ConnectPage } from "./connect-page"
import { ConnectionsPage } from "./connections-page"
import { QueryPage } from "./query-page"
import { SignInPage } from "./sign-in-page"

function refusal(reason: string, message = "Nein.") {
  return Object.assign(new Error(message), {
    code: "functions/failed-precondition",
    details: { reason },
  })
}
const LINK_GOOGLE = /^https:\/\/[^/]+\/link-account\?start=1$/
const count = (method: string) => server.calls.filter((c) => c.method === method).length

beforeEach(() => {
  server.handlers = {}
  server.calls = []
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const REQUEST: McpAuthRequestInfo = {
  requestId: "r1",
  clientName: "Claude Code",
  redirectHost: "localhost:4711",
  redirectIsLocal: true,
  scopes: ["read", "offline_access"],
  resource: "https://mcp.example.ch/mcp",
  expiresAtMs: 0,
}

describe("ConnectPage", () => {
  it("shows where the access goes and warns about a local program", async () => {
    server.handlers.mcpGetAuthRequest = () => REQUEST
    render(<ConnectPage requestId="r1" />)
    expect(await screen.findByText("localhost:4711")).toBeTruthy()
    expect(screen.getByText(/mcp\.example\.ch/)).toBeTruthy()
    expect(within(screen.getByRole("note")).getAllByText(/./, { selector: "p" })).toHaveLength(2)
  })

  it("leaves the local warning out for claude.ai", async () => {
    server.handlers.mcpGetAuthRequest = () => ({
      ...REQUEST,
      redirectHost: "claude.ai",
      redirectIsLocal: false,
    })
    render(<ConnectPage requestId="r1" />)
    await screen.findByText("claude.ai")
    expect(within(screen.getByRole("note")).getAllByText(/./, { selector: "p" })).toHaveLength(1)
  })

  it("approves and hands back once", async () => {
    server.handlers.mcpGetAuthRequest = () => REQUEST
    server.handlers.mcpApproveAuthRequest = () => ({ redirectUrl: "http://localhost:4711/callback" })
    render(<ConnectPage requestId="r1" />)
    const button = await screen.findByRole("button", { name: "Verbinden" })
    await userEvent.click(button)
    await waitFor(() =>
      expect(connect.leaveTo).toHaveBeenCalledWith("http://localhost:4711/callback"),
    )
    await userEvent.click(button)
    expect(count("mcpApproveAuthRequest")).toBe(1)
  })

  it("refuses", async () => {
    server.handlers.mcpGetAuthRequest = () => REQUEST
    server.handlers.mcpDenyAuthRequest = () => ({ redirectUrl: "http://localhost:4711/no" })
    render(<ConnectPage requestId="r1" />)
    await userEvent.click(await screen.findByRole("button", { name: "Ablehnen" }))
    await waitFor(() => expect(connect.leaveTo).toHaveBeenCalledWith("http://localhost:4711/no"))
    expect(count("mcpApproveAuthRequest")).toBe(0)
  })

  it("asks for Google when the server does, then approves", async () => {
    let confirmed = false
    server.handlers.mcpGetAuthRequest = () => REQUEST
    server.handlers.mcpApproveAuthRequest = () => {
      if (!confirmed) throw refusal("google-sign-in-required")
      return { redirectUrl: "http://localhost:4711/ok" }
    }
    render(<ConnectPage requestId="r1" />)
    await userEvent.click(await screen.findByRole("button", { name: "Verbinden" }))
    const google = await screen.findByRole("button", { name: "Mit Google bestätigen" })
    // A next step, not a failure.
    expect(toast.error).not.toHaveBeenCalled()

    // Window closed: nothing is sent.
    connect.confirmWithGoogle.mockResolvedValueOnce("cancelled")
    await userEvent.click(google)
    expect(count("mcpApproveAuthRequest")).toBe(1)

    connect.confirmWithGoogle.mockImplementationOnce(async () => {
      confirmed = true
      return "confirmed"
    })
    await userEvent.click(google)
    await waitFor(() => expect(connect.leaveTo).toHaveBeenCalledWith("http://localhost:4711/ok"))
  })

  it("stays and shows the reason when the server refuses", async () => {
    server.handlers.mcpGetAuthRequest = () => REQUEST
    server.handlers.mcpApproveAuthRequest = () => {
      throw refusal("google-email-mismatch", "Andere Adresse.")
    }
    render(<ConnectPage requestId="r1" />)
    await userEvent.click(await screen.findByRole("button", { name: "Verbinden" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Andere Adresse."))
    expect(screen.getByRole("link").getAttribute("href")).toMatch(LINK_GOOGLE)
    expect(connect.leaveTo).not.toHaveBeenCalled()
  })

  it.each(["load", "approve"])("offers no answer once the request is over (%s)", async (when) => {
    server.handlers.mcpGetAuthRequest = () => {
      if (when === "load") throw refusal("expired")
      return REQUEST
    }
    server.handlers.mcpApproveAuthRequest = () => {
      throw refusal("expired")
    }
    render(<ConnectPage requestId="r1" />)
    if (when === "approve") {
      await userEvent.click(await screen.findByRole("button", { name: "Verbinden" }))
    }
    expect(await screen.findByRole("heading", { name: /nicht mehr gültig/ })).toBeTruthy()
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("lets the person try again after a failed load", async () => {
    let up = false
    server.handlers.mcpGetAuthRequest = () => {
      if (!up) throw new Error("boom")
      return REQUEST
    }
    render(<ConnectPage requestId="r1" />)
    const retry = await screen.findByRole("button", { name: "Erneut versuchen" })
    up = true
    await userEvent.click(retry)
    expect(await screen.findByText("localhost:4711")).toBeTruthy()
  })
})

describe("ConnectionsPage", () => {
  it("ends with the reason when the account is refused", async () => {
    server.handlers.mcpListConnections = () => {
      throw Object.assign(new Error("Andere Adresse."), { code: "functions/permission-denied" })
    }
    render(<ConnectionsPage />)
    expect(await screen.findByRole("heading", { name: "Andere Adresse." })).toBeTruthy()
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("shows the way out of a Google account with another address", async () => {
    let mended = false
    server.handlers.mcpListConnections = () => {
      if (mended) return { connections: [] }
      throw Object.assign(refusal("google-email-mismatch"), { code: "functions/permission-denied" })
    }
    render(<ConnectionsPage />)
    expect((await screen.findByRole("link")).getAttribute("href")).toMatch(LINK_GOOGLE)
    mended = true
    await userEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }))
    expect(await screen.findByText("Keine App verbunden")).toBeTruthy()
  })

  it("disconnects after a confirmation and reads the list again", async () => {
    let connections = [
      {
        grantId: "g1",
        clientName: "Claude",
        redirectHost: "claude.ai",
        scopes: ["read"],
        createdAtMs: 0,
        lastUsedAtMs: null,
        expiresAtMs: 0,
      },
    ]
    server.handlers.mcpListConnections = () => ({ connections })
    server.handlers.mcpDisconnect = () => {
      connections = []
      return { ok: true }
    }
    render(<ConnectionsPage />)
    await userEvent.click(await screen.findByRole("button", { name: "Trennen" }))
    expect(count("mcpDisconnect")).toBe(0)
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Trennen" }),
    )
    await waitFor(() => expect(screen.queryByText("claude.ai")).toBeNull())
    expect(server.calls).toContainEqual({ method: "mcpDisconnect", payload: { grantId: "g1" } })
    expect(count("mcpListConnections")).toBe(2)
  })
})

const QUERY: McpQueryPage = {
  queryId: "q1",
  title: "Was ist noch offen?",
  description: "Rechnungen der Person",
  blank: { kind: "person", label: "Person" },
  expiresAtMs: 0,
  result: null,
}
const FILLED: McpQueryPage = {
  ...QUERY,
  result: {
    filledWith: "Zoë Müller",
    filledWithEmail: "zoe@example.com",
    table: {
      columns: [{ label: "Rechnung" }, { label: "Betrag", align: "right" }],
      rows: [[[{ text: "RE-1", real: true }], []]],
    },
  },
}

describe("QueryPage", () => {
  it("runs the query for the person picked, not a namesake", async () => {
    server.handlers.mcpGetQuery = () => QUERY
    server.handlers.mcpFillQuery = () => FILLED
    render(<QueryPage queryId="q1" />)
    const run = await screen.findByRole("button", { name: "Abfrage ausführen" })
    expect(run).toHaveProperty("disabled", true)
    // Accents may be left out; the e-mail tells the two apart.
    await userEvent.type(screen.getByRole("textbox"), "muller zoe")
    expect(within(screen.getByRole("list")).getAllByRole("button")).toHaveLength(2)
    await userEvent.click(screen.getByRole("button", { name: /zoe\.2@example\.ch/ }))
    await userEvent.click(run)
    expect(await screen.findByText("RE-1")).toBeTruthy()
    expect(screen.getByRole("status")).toBeTruthy()
    expect(server.calls).toContainEqual({
      method: "mcpFillQuery",
      payload: { queryId: "q1", userId: "u2" },
    })
  })

  it("keeps the choice after a failure", async () => {
    server.handlers.mcpGetQuery = () => QUERY
    server.handlers.mcpFillQuery = () => {
      throw new Error("boom")
    }
    render(<QueryPage queryId="q1" />)
    await userEvent.type(await screen.findByRole("textbox"), "bruno")
    await userEvent.click(screen.getByRole("button", { name: /Bruno Bastler/ }))
    await userEvent.click(screen.getByRole("button", { name: "Abfrage ausführen" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(screen.getByText("Bruno Bastler")).toBeTruthy()
  })

  it("shows a query that is already filled in", async () => {
    server.handlers.mcpGetQuery = () => FILLED
    render(<QueryPage queryId="q1" />)
    expect(await screen.findByRole("heading", { name: "Zoë Müller" })).toBeTruthy()
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("lets a wrong pick be corrected", async () => {
    server.handlers.mcpGetQuery = () => FILLED
    server.handlers.mcpFillQuery = () => ({
      ...FILLED,
      result: { ...FILLED.result!, filledWith: "Bruno Bastler" },
    })
    render(<QueryPage queryId="q1" />)
    await userEvent.click(await screen.findByRole("button", { name: "Andere Person wählen" }))
    await userEvent.type(screen.getByRole("textbox"), "bruno")
    await userEvent.click(screen.getByRole("button", { name: /Bruno Bastler/ }))
    await userEvent.click(screen.getByRole("button", { name: "Abfrage ausführen" }))
    expect(await screen.findByRole("heading", { name: "Bruno Bastler" })).toBeTruthy()
  })

  it("does not call a result empty that the server cut short", async () => {
    server.handlers.mcpGetQuery = () => ({
      ...FILLED,
      result: { ...FILLED.result!, table: { columns: [], rows: [], truncated: true } },
    })
    render(<QueryPage queryId="q1" />)
    expect(await screen.findByText(/^Unvollständig/)).toBeTruthy()
  })
})

const ANNA = "users/AAAAAAAAAAAAAAAAAAAAAAAA"
const BILL = "bills/CCCCCCCCCCCCCCCCCCCCCCCC"
const PAGE: McpPage = {
  pageId: "p1",
  title: [
    { text: "Offen bei " },
    { text: "Anna <b>Muster</b>", real: true },
    { text: " und Erika" },
  ],
  html: "<p>x</p>",
  data: {
    bills: {
      columns: [{ name: "id", label: "Rechnung", type: "record" }],
      rows: [[{ label: "RE-1", handle: BILL }]],
      truncated: false,
    },
  },
  labels: { [ANNA]: "Anna <b>Muster</b>" },
  sources: ["Überfällige Rechnungen"],
  canSelect: true,
  readAtMs: 0,
  createdAtMs: 0,
  expiresAtMs: 0,
}

describe("ClaudePage", () => {
  /** Stands in for the frame that runs Claude's HTML; jsdom loads none. */
  function fromClaude(container: HTMLElement, handles: unknown, source?: Window) {
    const shell = container.querySelector("iframe")!
    const inner = document.body.appendChild(document.createElement("iframe")).contentWindow!
    Object.defineProperty(shell, "contentWindow", { value: { 0: inner }, configurable: true })
    // The page listens from an effect on, which may still be to come.
    act(() => {})
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "oww:select", handles },
          source: source ?? inner,
        }),
      )
    })
  }

  it("marks our names in the title, as text, and says what was read", async () => {
    server.handlers.mcpGetPage = () => PAGE
    render(<ClaudePage pageId="p1" />)
    const title = await screen.findByRole("heading", { level: 1 })
    expect(title.textContent).toBe("Offen bei Anna <b>Muster</b> und Erika")
    const marked = [...title.querySelectorAll("bdi")].filter((part) => part.className !== "")
    expect(marked.map((part) => part.textContent)).toEqual(["Anna <b>Muster</b>"])
    expect(screen.getByText("Von Claude erstellt")).toBeTruthy()
    expect(screen.getByText("Überfällige Rechnungen")).toBeTruthy()
  })

  it("gives the frame scripts and nothing else", async () => {
    server.handlers.mcpGetPage = () => PAGE
    const { container } = render(<ClaudePage pageId="p1" />)
    await screen.findByRole("heading", { level: 1 })
    const frame = container.querySelector("iframe")!
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts")
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer")
    expect(frame.hasAttribute("allow")).toBe(false)
    expect(frame.getAttribute("src")).toBe("/frame.html")
  })

  it("hands over what is selected, and again only after a change", async () => {
    server.handlers.mcpGetPage = () => PAGE
    server.handlers.mcpSendSelection = () => ({ ok: true })
    const { container } = render(<ClaudePage pageId="p1" />)
    await screen.findByRole("heading", { level: 1 })
    const handOver = () => screen.queryByRole("button", { name: "An Claude übergeben" })
    expect(handOver()).toBeNull()

    fromClaude(container, [BILL], window)
    expect(handOver()).toBeNull()
    fromClaude(container, [BILL])
    const button = handOver()!
    expect(screen.getByText("1 ausgewählt")).toBeTruthy()
    await userEvent.click(button)
    expect(await screen.findByText("1 übergeben")).toBeTruthy()
    expect(screen.getByRole("status")).toBeTruthy()
    expect(button).toHaveProperty("disabled", true)
    expect(server.calls).toContainEqual({
      method: "mcpSendSelection",
      payload: { pageId: "p1", handles: [BILL] },
    })
    fromClaude(container, [BILL, ANNA])
    expect(screen.getByText("2 ausgewählt")).toBeTruthy()
    expect(screen.queryByRole("status")).toBeNull()
    expect(button).toHaveProperty("disabled", false)
  })

  it.each([
    ["too many", Array(501).fill(BILL)],
    ["something else", [BILL, "Anna"]],
  ])("does not go on with the selection before an invalid one (%s)", async (_what, handles) => {
    server.handlers.mcpGetPage = () => PAGE
    const { container } = render(<ClaudePage pageId="p1" />)
    await screen.findByRole("heading", { level: 1 })
    fromClaude(container, [BILL])
    const button = screen.getByRole("button", { name: "An Claude übergeben" })
    expect(button).toHaveProperty("disabled", false)
    fromClaude(container, handles)
    expect(screen.getByText(/^Auswahl ungültig/)).toBeTruthy()
    expect(button).toHaveProperty("disabled", true)
    fromClaude(container, [ANNA])
    expect(screen.getByText("1 ausgewählt")).toBeTruthy()
    expect(button).toHaveProperty("disabled", false)
  })

  it("says what to do about a page that no longer fits the data", async () => {
    server.handlers.mcpGetPage = () => {
      throw Object.assign(new Error("Lass Claude sie neu erstellen."), {
        code: "functions/failed-precondition",
      })
    }
    render(<ClaudePage pageId="p1" />)
    expect(await screen.findByRole("heading", { name: /neu erstellen/ })).toBeTruthy()
    expect(screen.queryByRole("button")).toBeNull()
    expect(reportRpcError).not.toHaveBeenCalled()
  })

  it("offers no button to somebody who can't send", async () => {
    server.handlers.mcpGetPage = () => ({ ...PAGE, canSelect: false })
    const { container } = render(<ClaudePage pageId="p1" />)
    await screen.findByRole("heading", { level: 1 })
    fromClaude(container, [BILL])
    expect(screen.queryByRole("button", { name: "An Claude übergeben" })).toBeNull()
  })

  it("says outside the frame that rows are missing", async () => {
    server.handlers.mcpGetPage = () => ({
      ...PAGE,
      data: { bills: { ...PAGE.data.bills, truncated: true } },
    })
    render(<ClaudePage pageId="p1" />)
    expect(await screen.findByText(/^Unvollständig/)).toBeTruthy()
  })
})

describe("SignInPage", () => {
  const admin = session.user
  beforeEach(() => {
    session.user = null
  })
  afterEach(() => {
    session.user = admin
  })
  const press = () => userEvent.click(screen.getByRole("button", { name: "Mit Google anmelden" }))

  it("turns an unknown account away and stays", async () => {
    connect.signInWithGoogle.mockResolvedValue("unknown")
    render(<SignInPage target="/connections" />)
    await press()
    expect(await screen.findByRole("alert")).toBeTruthy()
    expect(screen.queryByRole("link")).toBeNull()
    expect(navigate).not.toHaveBeenCalled()
  })

  it("sends an account without Google to the admin app to link it", async () => {
    connect.signInWithGoogle.mockResolvedValue("not-linked")
    render(<SignInPage target="/connections" />)
    await press()
    expect((await screen.findByRole("link")).getAttribute("href")).toMatch(LINK_GOOGLE)
  })

  it("goes on to the page asked for once signed in", () => {
    session.user = admin
    render(<SignInPage target="/connect/r1" />)
    expect(navigate).toHaveBeenCalledWith({ to: "/connect/r1", replace: true })
  })
})
