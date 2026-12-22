// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Claude's side of ADR-0055 for the specs: the official MCP client, which does
// discovery, PKCE and the token exchange itself. It talks to the MCP server
// through its Hosting site, as Claude does.

import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/client"
import { expect, type Page } from "@playwright/test"
import { APP_ORIGIN } from "./helpers"

// Never listened on: the browser's request to it is answered by the spec.
const REDIRECT = "http://localhost:4711/callback"

export class ClaudeCode {
  readonly state = "state-of-this-sign-in"
  /** Every text a tool returned, which is what ends up in a transcript. */
  readonly transcript: string[] = []
  private signIn: URL | undefined
  private readonly saved: Record<string, unknown> = {}
  private client: Client | undefined
  private readonly transport: StreamableHTTPClientTransport

  constructor() {
    this.transport = this.newTransport()
  }

  private newTransport() {
    const { saved } = this
    const provider = {
      redirectUrl: REDIRECT,
      clientMetadataUrl: "https://claude.ai/oauth/claude-code-client-metadata",
      clientMetadata: {
        redirect_uris: [REDIRECT],
        client_name: "Claude Code",
        grant_types: ["authorization_code", "refresh_token"],
      },
      state: () => this.state,
      clientInformation: () => saved.client,
      saveClientInformation: (client: unknown) => void (saved.client = client),
      tokens: () => saved.tokens,
      saveTokens: (tokens: unknown) => void (saved.tokens = tokens),
      // Refused tokens are dropped, and the client asks for a new sign-in.
      invalidateCredentials: () => void delete saved.tokens,
      redirectToAuthorization: (url: URL) => void (this.signIn = url),
      saveCodeVerifier: (verifier: string) => void (saved.verifier = verifier),
      codeVerifier: () => saved.verifier,
    } as unknown as OAuthClientProvider
    return new StreamableHTTPClientTransport(new URL(`${APP_ORIGIN}/mcp`), {
      authProvider: provider,
    })
  }

  /** Connects without a token, is refused, and finds out where to sign in. */
  async signInUrl(): Promise<string> {
    const refusal = await new Client({ name: "e2e", version: "1" })
      .connect(this.transport)
      .then(() => null)
      .catch((err: unknown) => err)
    expect(refusal, String(refusal)).toBeInstanceOf(UnauthorizedError)
    return this.signIn!.href
  }

  /** Takes the address the browser came back to; ends up connected. */
  async finishSignIn(callback: URL): Promise<void> {
    await this.transport.finishAuth(callback.searchParams)
    this.client = new Client({ name: "e2e", version: "1" })
    await this.client.connect(this.newTransport())
  }

  async toolNames(): Promise<string[]> {
    return (await this.client!.listTools()).tools.map((tool) => tool.name).sort()
  }

  async callRaw(name: string, args: Record<string, unknown> = {}) {
    const result = await this.client!.callTool({ name, arguments: args })
    const [first] = result.content as { text: string }[]
    this.transcript.push(first.text)
    return { text: first.text, isError: result.isError === true }
  }

  /** Calls a tool that must succeed; returns its JSON. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async call(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const { text, isError } = await this.callRaw(name, args)
    expect(isError, text).toBe(false)
    return JSON.parse(text)
  }

  async close(): Promise<void> {
    await this.client?.close()
  }
}

/** Plays the app's callback; resolves with the address it was called at. */
export async function awaitCallback(page: Page): Promise<() => Promise<URL>> {
  await page.route(`${REDIRECT}**`, (route) => route.fulfill({ body: "ok" }))
  return async () => {
    await page.waitForURL(`${REDIRECT}**`)
    return new URL(page.url())
  }
}
