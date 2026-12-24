// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Finished article data of a workshop (ADR-0057): from a CSV file or as JSON
 * from Claude. How a price came about stays in the sheet it comes from.
 */

import {
  PRICING_MODEL_LABELS,
  buildCategory,
  einheitToPricingModel,
  round2,
} from "./catalog-import"
import type { McpChangeItem, McpTextPart } from "./mcp"
import type { CatalogVariant, PricingModel } from "./pricing"
import { WORKSHOP_IDS, WORKSHOP_LABELS, type WorkshopId } from "./workshop"

export interface CatalogDataVariant {
  id: string
  label?: string | null
  pricingModel: PricingModel
  unitPrice: {
    default: number
    /** Null: members pay the same. Left out: what they pay now stays. */
    member?: number | null
  }
}

export interface CatalogDataItem {
  code: string
  labelName: string
  labelMass: string
  category: string[]
  /** The first is the article itself, the others are cuts of it. */
  variants: CatalogDataVariant[]
}

export interface CatalogDataProblem {
  /** In the file, counted from 1. */
  line: number
  message: string
  /** Of an article without a code: where it belongs, to name a free one. */
  codeFor?: { workshop: WorkshopId; category: string }
}

export interface CatalogCsv {
  /** `lines`: where in the file each item is. */
  workshops: { workshop: WorkshopId; items: CatalogDataItem[]; lines: number[] }[]
  /** With any of them the list isn't complete, and what is missing would be switched off. */
  problems: CatalogDataProblem[]
}

/** What a CSV file would change, for the person who uploads it. */
export interface CatalogUpload {
  problems: CatalogDataProblem[]
  /** One per workshop. */
  items: McpChangeItem[]
  /** About the whole file. */
  refusals: McpTextPart[][]
  applicable: boolean
  /** Goes back with «Übernehmen»: names exactly what is shown. */
  fingerprint: string | null
  applied?: true
}

export const isCatalogCode = (code: string): boolean => /^\d{4}$/.test(code)

/**
 * What each given variant is now. The first is the article itself, whatever its
 * id: seeded ones have others than "default", and labels and bills refer to them.
 */
function currentOf(
  variants: readonly CatalogDataVariant[],
  current: readonly CatalogVariant[],
): (CatalogVariant | undefined)[] {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  const found = variants.map(({ id }) => current.find((v) => same(v.id, id)))
  if (found.length > 0 && current.length > 0 && !found.includes(current[0])) found[0] ??= current[0]
  return found
}

/**
 * As it is stored. `current` is what is stored now, for what isn't given: the
 * price for members, unless it is for another unit, and the label.
 */
export function storedVariants(
  variants: readonly CatalogDataVariant[],
  current: readonly CatalogVariant[] = [],
): CatalogVariant[] {
  const now = currentOf(variants, current)
  return variants.map(({ id, label, pricingModel, unitPrice }, i) => {
    const before = now[i]
    const sameUnit = before?.pricingModel === pricingModel
    const member =
      unitPrice.member === undefined
        ? sameUnit
          ? before?.unitPrice.member
          : undefined
        : unitPrice.member
    const hasChoice = variants.length > 1
    const isUnitName = !!before && before.label === PRICING_MODEL_LABELS[before.pricingModel]
    const kept =
      hasChoice === current.length > 1 && (sameUnit || !isUnitName) ? before?.label : undefined
    // The label only shows where there is a choice (normalizeRows does the same).
    const shown = label || kept || (i === 0 && hasChoice ? PRICING_MODEL_LABELS[pricingModel] : null)
    return {
      id: before?.id ?? id,
      ...(shown ? { label: shown } : {}),
      pricingModel,
      unitPrice: {
        default: round2(unitPrice.default),
        ...(typeof member === "number" ? { member: round2(member) } : {}),
      },
    }
  })
}

/**
 * The next one in the category, as a workshop can have several ranges, or else
 * in the workshop.
 */
export function freeCodeFor(
  { workshop, category }: { workshop: string; category?: string },
  articles: readonly { code: string; workshops: readonly string[]; category?: string }[],
): string | null {
  const taken = new Set(articles.map(({ code }) => code))
  const inWorkshop = articles.filter(({ workshops }) => workshops.includes(workshop))
  const next = (of: typeof articles) => nextFreeCode(of.map(({ code }) => code), taken)
  return next(inWorkshop.filter((a) => !!category && a.category === category)) ?? next(inWorkshop)
}

/** The lowest code after all of `neighbours` that nobody has. Null if they have none. */
export function nextFreeCode(neighbours: readonly string[], taken: ReadonlySet<string>): string | null {
  const codes = neighbours.filter(isCatalogCode).map(Number)
  if (codes.length === 0) return null
  for (let code = Math.max(...codes) + 1; code <= 9999; code++) {
    const text = String(code).padStart(4, "0")
    if (!taken.has(text)) return text
  }
  return null
}

// --- CSV -------------------------------------------------------------------

/** Excel separates with ";" in Switzerland and with "," elsewhere. */
function separatorOf(text: string): string {
  const isCode = (cell: string) => cell.trim().toLowerCase() === "code"
  const header = text.split(/\r?\n/).find((line) => line.split(/[;,\t"]/).some(isCode))
  const count = (sep: string) => (header ?? "").split(sep).length
  return [";", "\t", ","].reduce((best, sep) => (count(sep) > count(best) ? sep : best))
}

interface CsvRow {
  line: number
  cells: string[]
}

/** `unclosed`: where a quote opens that never closes and swallows the rest. */
function rowsOf(text: string): { rows: CsvRow[]; unclosed: number | null } {
  const sep = separatorOf(text)
  const rows: CsvRow[] = []
  let cells: string[] = []
  let cell = ""
  let quoted = false
  let line = 1
  let start = 1
  let quotedSince = 1
  const endRow = () => {
    rows.push({ line: start, cells: [...cells, cell] })
    cells = []
    cell = ""
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === "\n") line++
    if (quoted) {
      if (c !== '"') cell += c
      else if (text[i + 1] === '"') cell += text[++i]
      else quoted = false
    } else if (c === '"' && cell.trim() === "") {
      cell = ""
      quoted = true
      quotedSince = line
    } else if (c === sep) {
      cells.push(cell)
      cell = ""
    } else if (c === "\n") {
      endRow()
      start = line
    } else if (c !== "\r") cell += c
  }
  if (cell !== "" || cells.length > 0) endRow()
  return { rows, unclosed: quoted ? quotedSince : null }
}

const COLUMNS = {
  code: "Code",
  labelName: "Etikett Name",
  labelMass: "Etikett Mass",
  workshop: "Werkstatt",
  category: "Kategorie",
  subcategory: "Unterkategorie",
  variant: "Variante",
  variantLabel: "Bezeichnung",
  unit: "Einheit",
  price: "Preis Einheit Verkauf",
  memberPrice: "Preis Mitglied",
} as const
type Column = keyof typeof COLUMNS
const REQUIRED: readonly Column[] = ["code", "labelName", "workshop", "category", "unit", "price"]

const normal = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase()

/** Text; a reference to an empty cell gives 0 in Excel. */
const TEXT: readonly Column[] = [
  "code",
  "labelName",
  "labelMass",
  "category",
  "subcategory",
  "variant",
  "variantLabel",
]

/** Null: no number, such as the "#N/A" of a broken formula. */
function numberOf(text: string): number | null {
  const plain = text.replace(/chf|['’\s]/gi, "").replace(",", ".")
  return /^\d+(\.\d+)?$/.test(plain) ? round2(Number(plain)) : null
}

function workshopOf(text: string): WorkshopId | null {
  const wanted = normal(text)
  return (
    WORKSHOP_IDS.find((id) => id === wanted || normal(WORKSHOP_LABELS[id]) === wanted) ?? null
  )
}

/**
 * Reads the file Mario's sheet exports: one row per thing that can be bought,
 * so a cut is a row of its own with the code of its article. Columns are found
 * by their title, others are ignored.
 */
export function parseCatalogCsv(text: string): CatalogCsv {
  const problems: CatalogDataProblem[] = []
  const { rows, unclosed } = rowsOf(text.replace(/^\uFEFF/, ""))
  if (unclosed !== null) {
    const message = "Ein Anführungszeichen wird nie geschlossen; der Rest der Datei fehlt."
    return { workshops: [], problems: [{ line: unclosed, message }] }
  }
  const titles = Object.entries(COLUMNS) as [Column, string][]
  const at = rows.findIndex(({ cells }) => cells.some((cell) => normal(cell) === "code"))
  if (at < 0) return { workshops: [], problems: [{ line: 1, message: "Die Spalte «Code» fehlt." }] }
  const header = rows[at].cells.map(normal)
  const position = new Map(
    titles.flatMap(([column, title]): [Column, number][] => {
      const i = header.indexOf(normal(title))
      return i < 0 ? [] : [[column, i]]
    }),
  )
  const missing = REQUIRED.filter((column) => !position.has(column))
  if (missing.length > 0) {
    const names = missing.map((column) => `«${COLUMNS[column]}»`).join(", ")
    return { workshops: [], problems: [{ line: rows[at].line, message: `Es fehlt: ${names}.` }] }
  }

  type Found = CatalogDataItem & { workshop: WorkshopId; line: number }
  const items = new Map<string, Found>()
  const cuts: { line: number; code: string; variant: CatalogDataVariant }[] = []
  for (const { line, cells } of rows.slice(at + 1)) {
    const get = (column: Column) => {
      const cell = (cells[position.get(column) ?? -1] ?? "").trim()
      return cell === "0" && TEXT.includes(column) ? "" : cell
    }
    if (titles.every(([column]) => get(column) === "")) continue
    const wrong = (message: string) => problems.push({ line, message })

    const code = get("code")
    if (code === "") {
      // A heading between the articles has no price.
      if (get("price") !== "") {
        const workshop = workshopOf(get("workshop"))
        const codeFor = workshop && { workshop, category: get("category") }
        problems.push({
          line,
          message: `Code fehlt${get("labelName") && ` bei ${get("labelName")}`}.`,
          ...(codeFor ? { codeFor } : {}),
        })
      }
      continue
    }
    if (!isCatalogCode(code)) {
      wrong(`«${code}» ist kein Code mit vier Ziffern.`)
      continue
    }
    for (const [column, title] of titles) {
      if (TEXT.includes(column) && get(column).startsWith("#")) {
        wrong(`${code}: In «${title}» steht ein Fehler aus Excel (${get(column)}).`)
      }
    }
    const pricingModel = einheitToPricingModel(get("unit"))
    if (!pricingModel) wrong(`${code}: Die Einheit «${get("unit")}» gibt es nicht.`)
    const price = numberOf(get("price"))
    if (price === null || price <= 0) wrong(`${code}: Der Preis fehlt oder ist keine Zahl.`)
    let member: number | null | undefined
    if (position.has("memberPrice")) {
      member = get("memberPrice") === "" ? null : numberOf(get("memberPrice"))
      if (member === null && get("memberPrice") !== "") {
        wrong(`${code}: Der Preis für Mitglieder ist keine Zahl.`)
      }
      if (member === 0) {
        wrong(`${code}: Der Preis für Mitglieder ist 0. Zahlen sie gleich viel, bleibt er leer.`)
      }
    }
    const variant: CatalogDataVariant = {
      id: get("variant") || "default",
      ...(get("variantLabel") ? { label: get("variantLabel") } : {}),
      pricingModel: pricingModel ?? "count",
      unitPrice: { default: price ?? 0, ...(member === undefined ? {} : { member }) },
    }
    if (get("variant") !== "") {
      if (!variant.label) wrong(`${code}: Die Variante «${variant.id}» braucht eine Bezeichnung.`)
      cuts.push({ line, code, variant })
      continue
    }

    const workshop = workshopOf(get("workshop"))
    if (!workshop) wrong(`${code}: Die Werkstatt «${get("workshop")}» gibt es nicht.`)
    if (get("labelName") === "") wrong(`${code}: Der Etikett Name fehlt.`)
    if (get("category") === "") wrong(`${code}: Die Kategorie fehlt.`)
    if (items.has(code)) wrong(`${code} kommt mehrmals vor.`)
    items.set(code, {
      code,
      labelName: get("labelName"),
      labelMass: get("labelMass"),
      category: buildCategory(get("category"), get("subcategory")),
      variants: [variant],
      workshop: workshop ?? "diverses",
      line,
    })
  }
  for (const { line, code, variant } of cuts) {
    const item = items.get(code)
    if (!item) {
      problems.push({ line, message: `${code}: Zur Variante «${variant.id}» fehlt der Artikel.` })
    } else if (item.variants.some(({ id }) => id === variant.id)) {
      problems.push({ line, message: `${code}: Die Variante «${variant.id}» kommt mehrmals vor.` })
    } else item.variants.push(variant)
  }

  const workshops = WORKSHOP_IDS.flatMap((workshop) => {
    const own = [...items.values()].filter((item) => item.workshop === workshop)
    return own.length > 0
      ? [
          {
            workshop,
            items: own.map(({ workshop: _, line: _line, ...item }): CatalogDataItem => item),
            lines: own.map(({ line }) => line),
          },
        ]
      : []
  })
  if (workshops.length === 0 && problems.length === 0) {
    problems.push({ line: rows[at].line, message: "Die Datei enthält keine Artikel." })
  }
  problems.sort((a, b) => a.line - b.line)
  return { workshops, problems }
}

