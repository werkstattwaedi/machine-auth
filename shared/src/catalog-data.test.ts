// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { nextFreeCode, parseCatalogCsv, storedVariants } from "./catalog-data"

const HEADER =
  "Marge;Code;Etikett Name;Etikett Mass;Werkstatt;Kategorie;Unterkategorie;Variante;Bezeichnung;Einheit;Preis Einheit Verkauf"
const csv = (...rows: string[]) => ["Preisliste 2027;;", HEADER, ...rows].join("\r\n")

describe("parseCatalogCsv", () => {
  it("reads articles with their cuts, whatever else is in the sheet", () => {
    const text = csv(
      "12%;6012;Sperrholz Birke;4 mm;Makerspace;Platten;Sperrholz;;;m²;62.30",
      ";;;;;;;;;;",
      ";;Massivholz;;;;;;;;",
      '3 %;3001;"Ahorn ""roh""; lang";24 mm;holz;Massivholz;;;;m2;1\'057,60',
      ";6012;;;;;;a3;Zuschnitt A3;Stk;5.65",
    )
    expect(parseCatalogCsv(`\uFEFF${text}`)).toEqual({
      problems: [],
      workshops: [
        {
          workshop: "holz",
          lines: [6],
          items: [
            {
              code: "3001",
              labelName: 'Ahorn "roh"; lang',
              labelMass: "24 mm",
              category: ["Massivholz"],
              variants: [{ id: "default", pricingModel: "area", unitPrice: { default: 1057.6 } }],
            },
          ],
        },
        {
          workshop: "makerspace",
          lines: [3],
          items: [
            {
              code: "6012",
              labelName: "Sperrholz Birke",
              labelMass: "4 mm",
              category: ["Platten", "Sperrholz"],
              variants: [
                { id: "default", pricingModel: "area", unitPrice: { default: 62.3 } },
                {
                  id: "a3",
                  label: "Zuschnitt A3",
                  pricingModel: "count",
                  unitPrice: { default: 5.65 },
                },
              ],
            },
          ],
        },
      ],
    })
  })

  it("names the line of everything that is wrong", () => {
    const { problems } = parseCatalogCsv(
      csv(
        ";6012;Birke;;Makerspace;Platten;;;;m²;#N/A",
        ";;Birke 5;;Makerspace;Platten;;;;m²;70",
        ";60;Birke;;Makerspace;Platten;;;;m²;70",
        ";6013;Birke;;Küche;Platten;;;;Fass;70",
        ";6012;Birke;;Makerspace;Platten;;;;m²;70",
        ";6099;;;;;;a3;A3;Stk;5",
      ),
    )
    expect(problems.map(({ line }) => line)).toEqual([3, 4, 5, 6, 6, 7, 8])
  })

  it("knows an empty member price from a file without that column", () => {
    const row = ";6012;Birke;;Makerspace;Platten;;;;m²;70"
    const price = (text: string) => parseCatalogCsv(text).workshops[0].items[0].variants[0].unitPrice
    expect(price(csv(row))).toEqual({ default: 70 })
    const withMember = csv(`${row};`).replace(HEADER, `${HEADER};Preis Mitglied`)
    expect(price(withMember)).toEqual({ default: 70, member: null })
    expect(price(withMember.replace("70;", "70;60"))).toEqual({ default: 70, member: 60 })
  })

  it("refuses a file without the columns", () => {
    expect(parseCatalogCsv("a,b\n1,2").problems).toHaveLength(1)
    expect(parseCatalogCsv("Code,Einheit\n1,2").problems[0].message).toContain("Etikett Name")
  })
})

describe("storedVariants", () => {
  const variant = { id: "default", pricingModel: "area", unitPrice: { default: 70 } } as const
  const current = [{ ...variant, unitPrice: { default: 60, member: 50 } }]

  it("keeps the member price unless told otherwise", () => {
    const of = (member?: number | null) =>
      storedVariants([{ ...variant, unitPrice: { default: 70, member } }], current)[0].unitPrice
    expect(of()).toEqual({ default: 70, member: 50 })
    expect(of(null)).toEqual({ default: 70 })
    expect(of(65)).toEqual({ default: 70, member: 65 })
  })

  it("labels the article itself only where there is a choice", () => {
    const cut = { ...variant, id: "a3", label: "A3" }
    expect(storedVariants([variant])[0]).not.toHaveProperty("label")
    expect(storedVariants([variant, cut]).map((v) => v.label)).toEqual(["Per m²", "A3"])
  })
})

it("nextFreeCode follows the workshop's last code", () => {
  const taken = new Set(["6001", "6012", "6013", "3001"])
  expect(nextFreeCode(["6001", "6012", "BADGE"], taken)).toBe("6014")
  expect(nextFreeCode([], taken)).toBeNull()
})
