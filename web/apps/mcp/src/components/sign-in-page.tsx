// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The only way in, with Google (ADR-0055). It never leads to a sign-up: an
 * account is made in the checkout, and linked to Google in the admin app.
 */

import { useEffect, useState } from "react"
import { useNavigate } from "@tanstack/react-router"
import { ExternalLink, Loader2 } from "lucide-react"
import { useAuth } from "@modules/lib/auth"
import { useFirebaseAuth } from "@modules/lib/firebase-context"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { GoogleIcon } from "@modules/components/icons/google"
import { Button } from "@modules/components/ui/button"
import { signInWithGoogle, type SignInResult } from "@/lib/google"

export function SignInPage({ target }: { target: string }) {
  const auth = useFirebaseAuth()
  const { user } = useAuth()
  const navigate = useNavigate()
  const [refused, setRefused] = useState<"unknown" | "not-linked" | null>(null)
  const signIn = useAsyncMutation<SignInResult>({
    context: "mcp.signIn",
    errorMessage: "Die Anmeldung bei Google hat nicht geklappt.",
  })

  // Not before the sign-in has decided: an unknown account is signed in for a
  // moment, too.
  useEffect(() => {
    if (user && auth.currentUser && !signIn.loading) {
      void navigate({ to: target, replace: true })
    }
  }, [user, auth, signIn.loading, navigate, target])

  const start = async () => {
    setRefused(null)
    const result = await signIn.mutate(() => signInWithGoogle(auth)).catch(() => null)
    if (result === "unknown" || result === "not-linked") setRefused(result)
  }

  const adminDomain = import.meta.env.VITE_ADMIN_DOMAIN

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="w-full max-w-sm space-y-8">
        <div className="flex flex-col items-center gap-4">
          <img src="/logo_oww.png" alt="Offene Werkstatt Wädenswil" className="h-14" />
          <h1 className="font-heading text-lg font-bold">Zugang für Claude</h1>
        </div>
        <div className="space-y-4">
          <Button
            variant="outline"
            className="h-11 w-full text-[15px] font-semibold"
            disabled={signIn.loading}
            onClick={() => void start()}
          >
            {signIn.loading ? <Loader2 className="animate-spin" /> : <GoogleIcon className="size-4" />}
            Mit Google anmelden
          </Button>
          {refused === "unknown" && (
            <p role="alert" className="text-center text-sm">
              Zu diesem Google-Konto gibt es kein OWW-Konto.
            </p>
          )}
          {refused === "not-linked" && (
            <div role="alert" className="space-y-3 text-center text-sm">
              <p>Dein OWW-Konto ist noch nicht mit Google verknüpft.</p>
              {adminDomain && (
                <Button variant="link" asChild>
                  <a
                    href={`https://${adminDomain}/link-account?start=1`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    In der Admin-App verknüpfen
                    <ExternalLink aria-hidden />
                  </a>
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
