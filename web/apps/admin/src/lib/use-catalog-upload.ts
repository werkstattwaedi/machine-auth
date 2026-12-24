// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Has a CSV file with articles checked by the server, and applied as it was shown. */

import { useRef, useState } from "react"
import type { CatalogUpload } from "@oww/shared"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { useFunctions } from "@modules/lib/firebase-context"
import { rpcCallable } from "@modules/lib/rpc"
import { decodeCsv } from "./decode-csv"

interface Checked {
  /** As it was checked: the file itself may be another by now. */
  csv: string
  upload: CatalogUpload
  outdated?: boolean
}

export function useCatalogUpload() {
  const functions = useFunctions()
  const [file, setFile] = useState<File | null>(null)
  const [checked, setChecked] = useState<Checked | null>(null)
  /** Of the file chosen last: an answer about one before it comes too late. */
  const latest = useRef<File | null>(null)
  const check = useAsyncMutation<Checked>({
    context: "admin.previewCatalogUpload",
    errorMessage: "Die Datei konnte nicht geprüft werden.",
  })
  const apply = useAsyncMutation<CatalogUpload>({
    context: "admin.applyCatalogUpload",
    errorMessage: "Die Änderungen konnten nicht übernommen werden.",
  })

  return {
    file,
    checked,
    checking: check.loading,
    applying: apply.loading,
    /** Null: another kind of file was chosen. */
    async choose(next: File | null) {
      latest.current = next
      setFile(next)
      setChecked(null)
      if (!next) return
      try {
        const result = await check.mutate(async () => {
          const csv = decodeCsv(await next.arrayBuffer())
          const call = rpcCallable<{ csv: string }, CatalogUpload>(
            functions,
            "catalogCall",
            "previewCatalogUpload",
          )
          return { csv, upload: (await call({ csv })).data }
        })
        if (latest.current === next) setChecked(result)
      } catch {
        // The hook has shown the reason.
      }
    },
    async confirm() {
      if (!checked?.upload.fingerprint) return
      const { csv } = checked
      const { fingerprint } = checked.upload
      const shown = latest.current
      try {
        const upload = await apply.mutate(async () => {
          const call = rpcCallable<{ csv: string; fingerprint: string }, CatalogUpload>(
            functions,
            "catalogCall",
            "applyCatalogUpload",
          )
          return (await call({ csv, fingerprint })).data
        })
        if (latest.current === shown) setChecked({ csv, upload, outdated: !upload.applied })
      } catch {
        // The hook has shown the reason.
      }
    },
  }
}
