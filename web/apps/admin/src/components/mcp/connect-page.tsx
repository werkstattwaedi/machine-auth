// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Approval page of the MCP sign-in (ADR-0055). The wording is part of the
 * protection: only the two published Claude clients are accepted, but any
 * program on a computer can pose as Claude Code, and a link can be sent to
 * someone else. So the page names where the access goes and asks for
 * approval only of what the person started.
 */

import { useState } from "react"
import { Loader2, TriangleAlert } from "lucide-react"
import type { McpAuthRequestInfo, McpScope } from "@oww/shared"
import { useAuth } from "@modules/lib/auth"
import { useFunctions } from "@modules/lib/firebase-context"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { GoogleIcon } from "@modules/components/icons/google"
import { Button } from "@modules/components/ui/button"
import { Card, CardContent } from "@modules/components/ui/card"
import { HintText } from "@modules/components/hint"
import { PageHeader } from "@modules/components/page-header"
import { MCP_MESSAGE_CODES, mcpCall, mcpErrorReason, useMcpLoad } from "@/lib/mcp-call"
import { confirmWithGoogle, leaveTo, linkGoogle } from "@/lib/mcp-connect"
import { McpExpired, McpPageState } from "./mcp-page-state"

const EXPIRED = (
  <McpExpired
    title="Diese Anfrage ist nicht mehr gültig"
    next="Starte die Verbindung in Claude neu."
  />
)

export function ConnectPage({ requestId }: { requestId: string }) {
  const { loaded, reload } = useMcpLoad("mcpGetAuthRequest", { requestId })
  return (
    <McpPageState loaded={loaded} reload={reload} expired={EXPIRED}>
      {(request) => <Approval request={request} />}
    </McpPageState>
  )
}

/** What the server answered, when that is a next step and not a failure. */
type Outcome = { leave: string } | "google" | "expired"

function Approval({ request }: { request: McpAuthRequestInfo }) {
  const functions = useFunctions()
  const { user } = useAuth()
  const [step, setStep] = useState<"decide" | "google" | "link" | "expired" | "leaving">("decide")
  const answer = useAsyncMutation<Outcome>({
    context: "admin.mcpConnect",
    errorMessage: "Das hat nicht geklappt. Bitte erneut versuchen.",
    serverMessageCodes: MCP_MESSAGE_CODES,
  })
  const google = useAsyncMutation<Awaited<ReturnType<typeof confirmWithGoogle>>>({
    context: "admin.mcpConnectGoogle",
    errorMessage: "Die Anmeldung bei Google hat nicht geklappt.",
  })
  const linking = useAsyncMutation<boolean>({
    context: "admin.mcpLinkGoogle",
    errorMessage: "Das Verknüpfen mit Google hat nicht geklappt.",
  })
  const busy = answer.loading || google.loading || linking.loading || step === "leaving"

  const send = async (method: "mcpApproveAuthRequest" | "mcpDenyAuthRequest") => {
    const outcome = await answer
      .mutate(async () => {
        try {
          const { redirectUrl } = await mcpCall(functions, method, {
            requestId: request.requestId,
          })
          return { leave: redirectUrl }
        } catch (err) {
          const reason = mcpErrorReason(err)
          if (reason === "google-sign-in-required") return "google"
          if (reason === "expired") return "expired"
          throw err
        }
      })
      .catch(() => null)
    if (!outcome) return
    if (typeof outcome === "string") {
      setStep(outcome)
      return
    }
    setStep("leaving")
    leaveTo(outcome.leave)
  }

  const approveWithGoogle = async () => {
    if (!user) return
    const confirmed = await google.mutate(() => confirmWithGoogle(user)).catch(() => null)
    if (confirmed === "not-linked") setStep("link")
    if (confirmed === "confirmed") await send("mcpApproveAuthRequest")
  }

  // Confirming stays a click of its own: it opens another window.
  const link = async () => {
    if (!user) return
    if (await linking.mutate(() => linkGoogle(user)).catch(() => false)) setStep("google")
  }

  if (step === "expired") return EXPIRED

  return (
    <div className="max-w-xl">
      <PageHeader title={`${request.clientName} verbinden`} />
      <Card>
        <CardContent className="space-y-6">
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2.5 text-sm">
            <Fact label="App">{request.clientName}</Fact>
            <Fact label="Zugriff geht an">
              <span className="font-mono">{request.redirectHost}</span>
              {request.redirectIsLocal && " (dieser Computer)"}
            </Fact>
            <Fact label="Umgebung">
              {/* The label is empty in production (operations config web.envLabel). */}
              {import.meta.env.VITE_ENV_LABEL || "Produktion"} · {hostOf(request.resource)}
            </Fact>
            <Fact label="Dein Konto">{user?.email}</Fact>
            <Fact label="Erlaubt">
              <ul className="space-y-1">
                {request.scopes.map((scope) => (
                  <li key={scope}>
                    <ScopeLabel scope={scope} />
                  </li>
                ))}
              </ul>
            </Fact>
          </dl>

          <div
            role="note"
            className="flex items-start gap-3 rounded-md bg-oww-gold-light p-3 text-sm text-foreground"
          >
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            <div className="space-y-2">
              <p>
                Verbinde nur, wenn du das gerade selbst in {request.clientName} gestartet
                hast. Hat dir jemand diesen Link geschickt, lehne ab.
              </p>
              {request.redirectIsLocal && (
                <p>
                  Der Zugriff geht an ein Programm auf deinem Computer. Auch ein anderes
                  Programm kann sich als {request.clientName} ausgeben.
                </p>
              )}
            </div>
          </div>

          {step === "google" && (
            <p role="status" className="text-sm">
              Bestätige noch mit Google, dass du es bist.
            </p>
          )}
          {step === "link" && (
            <p role="status" className="text-sm">
              Dein OWW-Konto ist noch nicht mit Google verknüpft.
            </p>
          )}

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void send("mcpDenyAuthRequest")}
            >
              Ablehnen
            </Button>
            {step === "google" || step === "link" ? (
              <Button
                disabled={busy}
                onClick={() => void (step === "link" ? link() : approveWithGoogle())}
              >
                {busy ? <Loader2 className="animate-spin" /> : <GoogleIcon className="size-4" />}
                {step === "link" ? "Mit Google verknüpfen" : "Mit Google bestätigen"}
              </Button>
            ) : (
              <Button disabled={busy} onClick={() => void send("mcpApproveAuthRequest")}>
                {busy && <Loader2 className="animate-spin" />}
                Verbinden
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 font-medium wrap-anywhere">{children}</dd>
    </>
  )
}

const SCOPES: Record<McpScope, { label: string; hint: string }> = {
  read: {
    label: "Daten lesen",
    hint: "Mit deinen Rechten. Namen und Kontaktdaten sieht die App nicht, nur Platzhalter dafür.",
  },
  offline_access: {
    label: "30 Tage verbunden bleiben",
    hint: "Trennen kannst du jederzeit unter «Verbundene Apps» im Menü oben rechts.",
  },
}

function ScopeLabel({ scope }: { scope: McpScope }) {
  return <HintText text={SCOPES[scope].hint}>{SCOPES[scope].label}</HintText>
}

function hostOf(url: string): string {
  return URL.canParse(url) ? new URL(url).host : url
}
