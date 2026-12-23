// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Inventar · Etiketten — selection-cart label printing. Left: search /
// filter the catalog, add items (or all matches) to the cart, each in the
// variant its label should preselect. Right: the
// cart with a live WYSIWYG preview per label, then send everything to
// the Brother printer via the print-job queue (gateway prints).

import { createFileRoute } from "@tanstack/react-router"
import { useMemo, useState } from "react"
import { useCollection } from "@modules/lib/firestore"
import { useDb } from "@modules/lib/firebase-context"
import { catalogCollection } from "@modules/lib/firestore-helpers"
import type { CatalogItemDoc } from "@modules/lib/firestore-entities"
import { useAuth } from "@modules/lib/auth"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { buildRasterJob } from "@oww/shared"
import { PageLoading } from "@modules/components/page-loading"
import { PageHeader } from "@modules/components/page-header"
import { InventoryTabs } from "@/components/admin/inventory-tabs"
import { FilterPills } from "@/components/admin/filter-pills"
import { LabelPreview } from "@/printer/label-preview"
import {
  DEFAULT_LABEL_FORMAT,
  LABEL_FORMAT_OPTIONS,
  LABEL_FORMATS,
  type LabelFormatId,
} from "@/printer/label-formats"
import { useLabelBitmap } from "@/printer/use-label-bitmap"
import { renderMaterialLabel } from "@/printer/render-material-label"
import { enqueuePrintJob } from "@/printer/enqueue-print-job"
import { materialLabelInput } from "@/printer/material-label-input"
import { LabelVariantSelect } from "@/printer/label-variant-select"
import { Button } from "@modules/components/ui/button"
import { Card } from "@modules/components/ui/card"
import { Input } from "@modules/components/ui/input"
import { EmptyState } from "@modules/components/empty-state"
import { Check, Loader2, Plus, Printer, Search, Tag, X } from "lucide-react"
import { toast } from "sonner"

export const Route = createFileRoute("/_authenticated/materials/labels")({
  component: LabelsPage,
})

type CatalogRow = CatalogItemDoc & { id: string }

// One label in the cart: an item may be in it once per variant, since each
// variant gets its own sticker.
interface CartEntry {
  itemId: string
  variantId?: string
}

function firstVariantId(item: CatalogRow) {
  return item.variants?.[0]?.id
}

function cartKey({ itemId, variantId }: CartEntry) {
  return `${itemId}/${variantId ?? ""}`
}

function LabelsPage() {
  const db = useDb()
  const { user } = useAuth()
  const { data: catalog, loading } = useCollection(catalogCollection(db))
  const [search, setSearch] = useState("")
  const [workshop, setWorkshop] = useState("all")
  const [cart, setCart] = useState<CartEntry[]>([])
  const [formatId, setFormatId] = useState(DEFAULT_LABEL_FORMAT)
  const format = LABEL_FORMATS[formatId]

  const print = useAsyncMutation({
    context: "admin.printLabelBatch",
    // No static errorMessage: the gateway returns user-ready German
    // printer errors as the thrown message.
  })

  const checkoutDomain = import.meta.env.VITE_CHECKOUT_DOMAIN as string
  const canPrint = Boolean(checkoutDomain)

  const workshops = useMemo(
    () =>
      [...new Set(catalog.flatMap((c) => c.workshops ?? []))].sort((a, b) =>
        a.localeCompare(b, "de-CH"),
      ),
    [catalog],
  )

  const matches = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return catalog
      .filter((item) => item.active)
      .filter(
        (item) => workshop === "all" || (item.workshops ?? []).includes(workshop),
      )
      .filter(
        (item) =>
          !needle ||
          item.name.toLowerCase().includes(needle) ||
          item.code.includes(needle),
      )
      .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }))
  }, [catalog, search, workshop])

  const cartItems = cart.flatMap((entry) => {
    const item = catalog.find((c) => c.id === entry.itemId)
    return item ? [{ entry, item }] : []
  })

  const inCart = (entry: CartEntry) =>
    cart.some((e) => cartKey(e) === cartKey(entry))

  // Adds each match's plain item label; a variant's label is a deliberate
  // pick on its row, or the cart would fill with every cut of every item.
  const addAll = () => {
    setCart((prev) => [
      ...prev,
      ...matches
        .map((m) => ({ itemId: m.id, variantId: firstVariantId(m) }))
        .filter((e) => !prev.some((p) => cartKey(p) === cartKey(e))),
    ])
  }

  const handlePrint = async () => {
    if (!user || cartItems.length === 0) return
    try {
      await print.mutate(async () => {
        // Sequential: the gateway prints one job at a time anyway, and
        // sequential submission keeps the labels in cart order.
        for (const { entry, item } of cartItems) {
          const bitmap = await renderMaterialLabel(
            materialLabelInput(checkoutDomain, item, format, entry.variantId),
          )
          const bytes = buildRasterJob(bitmap, {
            tape: format.tape,
            verticalOffsetDots: format.verticalOffsetDots,
          })
          await enqueuePrintJob(db, {
            bytes,
            tape: format.tape,
            uid: user.uid,
          })
        }
      })
    } catch {
      // useAsyncMutation already toasted + logged.
      return
    }
    toast.success(`${cartItems.length} Etiketten gedruckt.`)
    setCart([])
  }

  if (loading) return <PageLoading />

  return (
    <div className="space-y-4">
      <PageHeader title="Inventar" />
      <InventoryTabs />

      {!canPrint && (
        <Card className="border-destructive p-4 text-sm text-destructive">
          Kein Checkout-Domain konfiguriert — Etiketten-QR-Codes können nicht
          erzeugt werden.
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Left: browse + add */}
        <div className="space-y-3">
          <h3 className="font-heading text-sm font-bold">Katalog durchsuchen</h3>
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder="Artikel oder Code suchen …"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-8"
            />
          </div>
          <FilterPills
            options={[
              { value: "all", label: "Alle" },
              ...workshops.map((w) => ({ value: w, label: w })),
            ]}
            value={workshop}
            onChange={setWorkshop}
          />
          <Card className="divide-y px-4 py-1">
            {matches.slice(0, 30).map((item) => (
              <MatchRow
                key={item.id}
                item={item}
                inCart={inCart}
                onAdd={(entry) => setCart((prev) => [...prev, entry])}
              />
            ))}
            {matches.length === 0 && (
              <div className="py-4 text-sm text-muted-foreground">
                Keine Treffer.
              </div>
            )}
            {matches.length > 30 && (
              <div className="py-2 text-xs text-muted-foreground">
                {matches.length - 30} weitere Treffer — Suche verfeinern oder
                alle hinzufügen.
              </div>
            )}
          </Card>
          {matches.length > 0 && (
            <Button variant="outline" size="sm" onClick={addAll}>
              <Plus className="mr-1 h-3.5 w-3.5" />
              Alle Treffer hinzufügen ({matches.length})
            </Button>
          )}
        </div>

        {/* Right: cart with previews */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-heading text-sm font-bold">
              Etiketten-Korb · {cartItems.length}
            </h3>
            {cartItems.length > 0 && (
              <button
                type="button"
                className="text-sm font-medium text-primary hover:underline"
                onClick={() => setCart([])}
              >
                Korb leeren
              </button>
            )}
          </div>
          <FilterPills
            options={LABEL_FORMAT_OPTIONS}
            value={formatId}
            onChange={setFormatId}
          />
          <p className="text-xs text-muted-foreground">
            Vorschau · QR-Code + Bezeichnung · Druck schwarz/weiss
          </p>
          {cartItems.length === 0 ? (
            <EmptyState
              icon={Tag}
              title="Korb ist leer"
              description="Links Artikel suchen und hinzufügen."
            />
          ) : (
            <div className="space-y-2">
              {cartItems.map(({ entry, item }) => (
                <CartLabel
                  key={cartKey(entry)}
                  item={item}
                  variantId={entry.variantId}
                  checkoutDomain={checkoutDomain}
                  formatId={formatId}
                  enabled={canPrint}
                  onRemove={() =>
                    setCart((prev) =>
                      prev.filter((e) => cartKey(e) !== cartKey(entry)),
                    )
                  }
                />
              ))}
            </div>
          )}
          {cartItems.length > 0 && canPrint && (
            <Button className="w-full" onClick={handlePrint} disabled={print.loading}>
              {print.loading ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Printer className="mr-2 h-4 w-4" />
              )}
              An Etikettendrucker senden ({cartItems.length})
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

function MatchRow({
  item,
  inCart,
  onAdd,
}: {
  item: CatalogRow
  inCart: (entry: CartEntry) => boolean
  onAdd: (entry: CartEntry) => void
}) {
  const [variantId, setVariantId] = useState(firstVariantId(item))
  const entry = { itemId: item.id, variantId }
  return (
    <div className="flex items-center gap-2 py-2 text-sm">
      <span className="flex-1">
        {item.name}{" "}
        <span className="font-mono text-xs text-muted-foreground">
          {item.code}
        </span>
      </span>
      <LabelVariantSelect item={item} value={variantId} onChange={setVariantId} />
      {inCart(entry) ? (
        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
          <Check className="h-3.5 w-3.5" />
          im Korb
        </span>
      ) : (
        <Button variant="outline" size="sm" onClick={() => onAdd(entry)}>
          <Plus className="mr-1 h-3.5 w-3.5" />
          Hinzufügen
        </Button>
      )}
    </div>
  )
}

function CartLabel({
  item,
  variantId,
  checkoutDomain,
  formatId,
  enabled,
  onRemove,
}: {
  item: CatalogRow
  variantId?: string
  checkoutDomain: string
  formatId: LabelFormatId
  enabled: boolean
  onRemove: () => void
}) {
  const input = materialLabelInput(
    checkoutDomain,
    item,
    LABEL_FORMATS[formatId],
    variantId,
  )
  const name = input.variant ? `${item.name} · ${input.variant}` : item.name
  const { bitmap, loading } = useLabelBitmap(enabled ? input : null, enabled)
  return (
    <div className="flex items-center gap-3 rounded-lg border bg-card p-2 pr-3">
      <LabelPreview
        bitmap={bitmap}
        loading={loading}
        displayHeight={56 * LABEL_FORMATS[formatId].previewScale}
      />
      <span className="flex-1 truncate text-sm font-medium">{name}</span>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`${name} aus Korb entfernen`}
        onClick={onRemove}
      >
        <X className="h-4 w-4 text-destructive" />
      </Button>
    </div>
  )
}
