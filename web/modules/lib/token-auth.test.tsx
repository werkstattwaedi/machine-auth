// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Kiosk-session store lifecycle (ADR-0022). The store is module-level so
 * both mint paths (badge tap, email-code sign-in) publish the same session
 * to every useTokenAuth consumer. Covers: establish → visible in the hook;
 * tagSignOut clears; an EXTERNAL Firebase sign-out (e.g. _wizard.tsx's
 * mount-time signOut) clears too, so a stale tokenUser can never outlive
 * its principal.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook, act, cleanup } from "@testing-library/react"

const setPersistence = vi.fn().mockResolvedValue(undefined)
const signInWithCustomToken = vi.fn().mockResolvedValue(undefined)
// As the SDK: whichever sign-in finishes last is the principal.
const signOut = vi.fn(async (..._args: unknown[]) => {
  fakeAuth.currentUser = null
  authStateCallback?.(null)
})
let authStateCallback: ((user: unknown) => void) | null = null

vi.mock("firebase/auth", () => ({
  inMemoryPersistence: { kind: "in-memory" },
  setPersistence: (...args: unknown[]) => setPersistence(...args),
  signInWithCustomToken: (...args: unknown[]) => signInWithCustomToken(...args),
  signOut: (...args: unknown[]) => signOut(...args),
  onAuthStateChanged: (_auth: unknown, cb: (user: unknown) => void) => {
    authStateCallback = cb
    return () => {
      authStateCallback = null
    }
  },
}))

const fakeAuth: { currentUser: string | null } = { currentUser: null }
const fakeFunctions = {}
vi.mock("./firebase-context", () => ({
  useFunctions: () => fakeFunctions,
  useFirebaseAuth: () => fakeAuth,
}))

const rpc = vi.fn()
vi.mock("./rpc", () => ({ rpcCallable: () => rpc }))
vi.mock("./use-bridge", () => ({ resolveBridgeBearer: async () => null }))

import { isWaitingForServer } from "./server-reachable"
import {
  establishKioskSession,
  getKioskTokenUser,
  SIGN_IN_WAIT_MS,
  signInInTurn,
  useTokenAuth,
  type TokenUser,
} from "./token-auth"

const codeUser: TokenUser = {
  tokenId: null,
  userId: "u-code",
  firstName: "Code",
  lastName: "User",
}

describe("kiosk session store", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(async () => {
    // Reset the module-level store between tests via the external-signout
    // guard (fires only while a hook is mounted, so do it before cleanup).
    if (getKioskTokenUser()) {
      const { unmount } = renderHook(() => useTokenAuth(null, null))
      act(() => authStateCallback?.(null))
      unmount()
    }
    cleanup()
  })

  it("establishKioskSession signs in with in-memory persistence and publishes", async () => {
    const { result } = renderHook(() => useTokenAuth(null, null))
    expect(result.current.tokenUser).toBeNull()
    expect(result.current.isTagAuth).toBe(false)

    await act(() =>
      establishKioskSession(fakeAuth as never, "custom-token", codeUser)
    )

    expect(setPersistence).toHaveBeenCalledWith(
      fakeAuth,
      expect.objectContaining({ kind: "in-memory" })
    )
    expect(signInWithCustomToken).toHaveBeenCalledWith(fakeAuth, "custom-token")
    expect(result.current.tokenUser).toEqual(codeUser)
    expect(result.current.isTagAuth).toBe(true)
  })

  it("tagSignOut clears the store and signs out of Firebase", async () => {
    const { result } = renderHook(() => useTokenAuth(null, null))
    await act(() =>
      establishKioskSession(fakeAuth as never, "custom-token", codeUser)
    )

    await act(() => result.current.tagSignOut())

    expect(signOut).toHaveBeenCalledWith(fakeAuth)
    expect(result.current.tokenUser).toBeNull()
    expect(result.current.isTagAuth).toBe(false)
  })

  it("tagSignOut is a no-op without an established session", async () => {
    const { result } = renderHook(() => useTokenAuth(null, null))
    await act(() => result.current.tagSignOut())
    expect(signOut).not.toHaveBeenCalled()
  })

  it("an external Firebase sign-out clears the published session", async () => {
    const { result } = renderHook(() => useTokenAuth(null, null))
    await act(() =>
      establishKioskSession(fakeAuth as never, "custom-token", codeUser)
    )
    expect(result.current.tokenUser).not.toBeNull()

    // Simulate _wizard.tsx's mount-time signOut: the auth state flips to
    // null without going through tagSignOut.
    act(() => authStateCallback?.(null))

    expect(result.current.tokenUser).toBeNull()
    expect(result.current.isTagAuth).toBe(false)
  })

  describe("sign-ins that overlap", () => {
    const answer = (userId: string) => ({
      data: { customToken: userId, tokenId: `t-${userId}`, userId },
    })
    const settle = () => act(() => new Promise((r) => setTimeout(r)))
    const reload = vi.fn()
    /** Sign-ins by custom token, to be finished by hand. */
    let finish: Record<string, (error?: Error) => Promise<void>>
    const calls = () => signInWithCustomToken.mock.calls.map(([, token]) => token)
    const shown = () => getKioskTokenUser()?.userId ?? null
    const expectBoth = (who: string | null) =>
      expect({ shown: shown(), principal: fakeAuth.currentUser }).toEqual({
        shown: who,
        principal: who,
      })

    beforeEach(() => {
      finish = {}
      fakeAuth.currentUser = null
      reload.mockReset()
      vi.stubGlobal("location", { ...window.location, reload })
      signInWithCustomToken.mockImplementation(
        (_auth: unknown, token: string) =>
          new Promise<void>((resolve, reject) => {
            finish[token] = async (error) => {
              if (error) reject(error)
              else {
                fakeAuth.currentUser = token
                resolve()
              }
              await settle()
            }
          }),
      )
    })
    afterEach(() => {
      vi.useRealTimers()
      vi.unstubAllGlobals()
      signInWithCustomToken.mockReset().mockResolvedValue(undefined)
      rpc.mockReset()
    })

    /** A is signing in when B is tapped. */
    const twoTaps = async (second: () => Promise<unknown>) => {
      rpc.mockResolvedValueOnce(answer("a")).mockImplementationOnce(second)
      const hook = renderHook(({ picc }) => useTokenAuth(picc, "c"), {
        initialProps: { picc: "p1" },
      })
      await settle()
      expect(calls()).toEqual(["a"])
      hook.rerender({ picc: "p2" })
      await settle()
      return hook
    }

    it("the next tap waits, then is the only one signed in", async () => {
      await twoTaps(async () => answer("b"))
      expect(calls()).toEqual(["a"])
      await finish.a()
      expectBoth(null)
      await finish.b()
      expectBoth("b")
      expect(getKioskTokenUser()).toMatchObject({ tap: "p2" })
    })

    it("the first one failing doesn't hold it up", async () => {
      const { result } = await twoTaps(async () => answer("b"))
      await finish.a(new Error("network"))
      await finish.b()
      expectBoth("b")
      expect(result.current).toMatchObject({ error: null, loading: false })
    })

    it("its check failing leaves nobody", async () => {
      const { result } = await twoTaps(() => Promise.reject(new Error("replay")))
      await finish.a()
      expectBoth(null)
      expect(result.current.error).not.toBeNull()
    })

    it("its sign-in failing leaves nobody", async () => {
      const { result } = await twoTaps(async () => answer("b"))
      await finish.a()
      await finish.b(new Error("network"))
      expectBoth(null)
      expect(result.current.error).not.toBeNull()
    })

    it("a hung one: the next tap gets a fresh page, itself not yet used up", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
      rpc.mockResolvedValueOnce(answer("a"))
      const { result, rerender } = renderHook(
        ({ picc }) => useTokenAuth(picc, "c"),
        { initialProps: { picc: "p1" } },
      )
      await tick(0)
      rerender({ picc: "p2" })
      await tick(SIGN_IN_WAIT_MS - 1)
      expect(reload).not.toHaveBeenCalled()
      await tick(1)
      expect(reload).toHaveBeenCalledOnce()
      expect(rpc).toHaveBeenCalledOnce()
      expect(result.current.loading).toBe(true)
      vi.useRealTimers()
      // Late after all, before the page is gone.
      await finish.a()
      expectBoth(null)
    })

    it("a hung one, without a network: the fresh page is only for the latest tap", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
      const ask = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"))
      vi.stubGlobal("fetch", ask)
      const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
      rpc.mockResolvedValueOnce(answer("a"))
      const { rerender, unmount } = renderHook(
        ({ picc }) => useTokenAuth(picc, "c"),
        { initialProps: { picc: "p1" } },
      )
      await tick(0)
      rerender({ picc: "p2" })
      await tick(SIGN_IN_WAIT_MS)
      expect(isWaitingForServer()).toBe(true)
      unmount()
      await tick(1_000)
      expect(isWaitingForServer()).toBe(false)
      ask.mockResolvedValue(new Response())
      await tick(60_000)
      expect(reload).not.toHaveBeenCalled()
      vi.useRealTimers()
      await finish.a()
    })

    it("a hung one: a code sign-in gives up, and can't come in later", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const first = establishKioskSession(fakeAuth as never, "a", {
        ...codeUser,
        userId: "a",
      })
      const second = establishKioskSession(fakeAuth as never, "b", {
        ...codeUser,
        userId: "b",
      })
      const refused = expect(second).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(SIGN_IN_WAIT_MS)
      await refused
      vi.useRealTimers()
      await finish.a()
      await first
      expect(calls()).toEqual(["a"])
      expectBoth("a")
    })

    it("a badge tapped during a guest's sign-in is the one signed in", async () => {
      let guestDone = () => {}
      const guest = signInInTurn(async () => {
        await new Promise<void>((resolve) => (guestDone = resolve))
        fakeAuth.currentUser = "guest"
      })
      rpc.mockResolvedValueOnce(answer("b"))
      renderHook(() => useTokenAuth("p1", "c"))
      await settle()
      // Not even checked yet: that would use the tap up.
      expect(rpc).not.toHaveBeenCalled()
      guestDone()
      await guest
      await settle()
      await finish.b()
      expectBoth("b")
    })

    it("a step-up of the same person comes after their tap", async () => {
      const tapped = establishKioskSession(fakeAuth as never, "a", {
        ...codeUser,
        userId: "a",
      })
      const steppedUp = establishKioskSession(fakeAuth as never, "a", {
        ...codeUser,
        userId: "a",
        elevatedUntil: 1,
      })
      await settle()
      await finish.a()
      await tapped
      await finish.a()
      await steppedUp
      expectBoth("a")
      expect(getKioskTokenUser()?.elevatedUntil).toBe(1)
    })
  })

  it("shares one session across multiple hook instances", async () => {
    const first = renderHook(() => useTokenAuth(null, null))
    const second = renderHook(() => useTokenAuth(null, null))

    await act(() =>
      establishKioskSession(fakeAuth as never, "custom-token", codeUser)
    )

    expect(first.result.current.tokenUser?.userId).toBe("u-code")
    expect(second.result.current.tokenUser?.userId).toBe("u-code")
  })
})
