// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect, test, type Page } from "@playwright/test"
import { ADMIN_EMAIL } from "./global-setup"
import { seedGreetings } from "./greetings-seed"
import { clearCollections, getAdminFirestore, signInWithEmailCode } from "./helpers"

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240"><circle r="9"/></svg>'

const stored = async (id: string) =>
  (await getAdminFirestore().doc(`greeting_rules/${id}`).get()).data()

const saveButton = (page: Page) => page.getByRole("button", { name: "Speichern" })

async function choose(page: Page, select: string, option: string) {
  await page.getByRole("combobox", { name: select, exact: true }).click()
  await page.getByRole("option", { name: option, exact: true }).click()
  // Until it has closed, the select hides the page from role queries and takes
  // the focus back from the next field.
  await expect(page.getByRole("listbox")).toHaveCount(0)
  await expect(page.getByRole("combobox", { name: select, exact: true })).toHaveText(option)
}

function svgFile(name: string, svg: string) {
  return { name, mimeType: "image/svg+xml", buffer: Buffer.from(svg) }
}

/** Holds the calls of the page back until the returned function is called. */
async function holdCalls(page: Page): Promise<() => void> {
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  await page.route("**/catalogCall", async (route) => {
    if (route.request().method() === "POST") await released
    await route.continue()
  })
  return release
}

test.describe("Grüsse", () => {
  test.beforeEach(async ({ page }) => {
    await clearCollections("loginCodes")
    await seedGreetings()
    await signInWithEmailCode(page, ADMIN_EMAIL)
  })

  test("list: filter, search, switch off", async ({ page }) => {
    await page.goto("/greetings")
    await expect(page.getByTestId("greeting-row-first-badge")).toBeVisible()
    await expect(page).toHaveScreenshot("greetings-list.png", { maxDiffPixelRatio: 0.01 })

    await page.getByRole("button", { name: /^Wetter/ }).click()
    await expect(page.getByTestId(/^greeting-row-/)).toHaveCount(4)
    await page.getByRole("button", { name: /^Alle/ }).click()
    await page.getByLabel("Grüsse durchsuchen").fill("meistens in holz")
    await expect(page.getByTestId(/^greeting-row-/)).toHaveCount(1)

    await page.getByRole("switch", { name: "Holz eingeschaltet" }).click()
    await expect.poll(async () => (await stored("holz"))?.active).toBe(false)
    // Nothing but the switch changed.
    expect((await stored("holz"))?.weight).toBe(2)
    await expect(page.getByRole("switch", { name: "Holz eingeschaltet" })).not.toBeChecked()

    // The search is still there after a look into the rule.
    await page.getByRole("link", { name: "Holz", exact: true }).click()
    await expect(page).toHaveURL(/\/greetings\/holz$/)
    await page.goBack()
    await expect(page.getByTestId(/^greeting-row-/)).toHaveCount(1)
  })

  test("create a rule from conditions, text, layout and picture", async ({ page }) => {
    await page.goto("/greetings")
    await page.getByRole("link", { name: "Gruss erstellen" }).click()
    await expect(saveButton(page)).toHaveAttribute("aria-disabled", "true")
    await saveButton(page).focus()
    await expect(page.getByRole("tooltip")).toHaveText("Name fehlt")

    await page.getByLabel("Name", { exact: true }).fill("Flohmarkt")
    await choose(page, "Vorrang", "5 · Welttage")
    await page.getByRole("button", { name: "Bedingung", exact: true }).click()
    await page.getByRole("menuitem", { name: "Datum" }).click()
    await choose(page, "Art", "Jeweils am")
    await choose(page, "Der wievielte", "2.")
    await page.getByRole("button", { name: "Bedingung", exact: true }).click()
    await page.getByRole("menuitem", { name: "Uhrzeit" }).click()
    await choose(page, "von", "14 Uhr")
    // 14 to 12: refused until the end follows.
    await expect(page.getByRole("combobox", { name: "bis" })).toHaveAttribute("aria-invalid", "true")
    await expect(saveButton(page)).toHaveAttribute("aria-disabled", "true")
    await choose(page, "bis", "17 Uhr")

    await page.getByLabel("Titel").fill("Sali !")
    await page.getByLabel("Titel").press("ArrowLeft")
    await page.getByRole("button", { name: "Vorname" }).click()
    await expect(page.getByLabel("Titel")).toHaveValue("Sali {Vorname}!")
    await expect(page.getByTestId("scaled-stage")).toContainText("Sali Lena!")
    await page.getByRole("button", { name: "Wimpel" }).click()
    await page.getByRole("button", { name: /Bild wählen/ }).click()
    await page.getByRole("dialog").getByRole("button", { name: "Hobel" }).click()
    await saveButton(page).click()

    await expect(page).toHaveURL(/\/greetings$/)
    await expect(page.getByRole("link", { name: "Flohmarkt" })).toBeVisible()
    const found = await getAdminFirestore()
      .collection("greeting_rules")
      .where("name", "==", "Flohmarkt")
      .get()
    expect(found.docs[0].data()).toMatchObject({
      when: {
        date: { kind: "nthWeekday", nth: 2, weekday: 6, month: 6 },
        hour: { from: 14, to: 17 },
      },
      rank: 5,
      layout: "wimpel",
      illustration: "holz",
      texts: [{ title: "Sali {name}!", line: "" }],
      active: true,
    })
  })

  test("editor: flags, discard question, copy and delete", async ({ page }) => {
    // Through the list, so that "back" below stays within the app.
    await page.goto("/greetings")
    await page.getByRole("link", { name: "Feierabend", exact: true }).click()
    await expect(page.getByLabel("Titel")).toBeVisible()
    await expect(page).toHaveScreenshot("greeting-editor.png", { maxDiffPixelRatio: 0.01 })

    await page.getByLabel("Titel").fill("Abig, {Nachname}!")
    await saveButton(page).focus()
    await expect(page.getByRole("tooltip")).toContainText("{Nachname}")

    // A link and the browser's back button: both ask first.
    await page.getByRole("link", { name: "Zurück zu den Grüssen" }).click()
    await page.getByRole("alertdialog").getByRole("button", { name: "Abbrechen" }).click()
    await expect(page.getByLabel("Titel")).toHaveValue("Abig, {Nachname}!")
    await page.goBack()
    await page.getByRole("alertdialog").getByRole("button", { name: "Verwerfen" }).click()
    await expect(page.getByLabel("Titel")).toHaveCount(0)

    await page.goto("/greetings/evening-1")
    await page.getByRole("button", { name: "Weitere Aktionen" }).click()
    await page.getByRole("menuitem", { name: "Duplizieren" }).click()
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Feierabend (Kopie)")
    await saveButton(page).click()
    await page.getByRole("link", { name: "Feierabend (Kopie)" }).click()
    await page.getByRole("button", { name: "Weitere Aktionen" }).click()
    await page.getByRole("menuitem", { name: "Löschen" }).click()
    await page.getByRole("alertdialog").getByRole("button", { name: "Löschen" }).click()
    await expect(page).toHaveURL(/\/greetings$/)
    await expect(page.getByTestId("greeting-row-evening-1")).toBeVisible()
    await expect(page.getByRole("link", { name: "Feierabend (Kopie)" })).toHaveCount(0)
  })

  test("editor: layout with tiles, long name", async ({ page }) => {
    await page.goto("/greetings/first-badge")
    await page.getByRole("button", { name: "Langer Name" }).click()
    await expect(page.getByLabel("Feld 3, Text")).toBeVisible()
    await expect(page).toHaveScreenshot("greeting-editor-steps.png", { maxDiffPixelRatio: 0.01 })
  })

  test("two admins on one rule", async ({ page }) => {
    const ref = getAdminFirestore().doc("greeting_rules/evening-1")
    await page.goto("/greetings/evening-1")
    await expect(page.getByLabel("Zeile")).toBeVisible()

    // Untouched, the form follows.
    await ref.update({ texts: [{ title: "Eis", line: "vo de andere" }] })
    await expect(page.getByLabel("Zeile")).toHaveValue("vo de andere")

    await page.getByLabel("Zeile").fill("vo mir")
    await ref.update({ name: "Umbenannt" })
    await expect(page.getByRole("alert")).toBeVisible()
    await expect(page.getByLabel("Zeile")).toHaveValue("vo mir")
    await saveButton(page).click()
    await page.getByRole("alertdialog").getByRole("button", { name: "Abbrechen" }).click()
    expect((await stored("evening-1"))?.name).toBe("Umbenannt")
    await page.getByRole("button", { name: "Neuen Stand laden" }).click()
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Umbenannt")
    await expect(page.getByRole("alert")).toHaveCount(0)
  })

  test("a rule from a newer build is marked and can't be saved by accident", async ({
    page,
  }) => {
    const future = {
      name: "Vollmond",
      when: { moon: "full", weekday: [6] },
      rank: 7,
      layout: "hologram",
      illustration: "default",
      texts: [{ title: "Hoi {name}!", line: "" }],
      active: true,
    }
    await getAdminFirestore().doc("greeting_rules/moon").set(future)
    await page.goto("/greetings")
    await page.getByLabel("Grüsse durchsuchen").fill("vollmond")
    const row = page.getByTestId("greeting-row-moon")
    await expect(row.getByRole("switch")).toHaveAttribute("aria-disabled", "true")
    await row.getByRole("switch").click({ force: true })
    await row.getByRole("link", { name: "Vollmond" }).click()
    await page.getByLabel("Zeile").fill("neu")
    await expect(saveButton(page)).toHaveAttribute("aria-disabled", "true")
    await expect(page).toHaveScreenshot("greeting-editor-unknown.png", { maxDiffPixelRatio: 0.01 })
    expect(await stored("moon")).toEqual(future)
  })

  test("pictures: upload, refusal, rename, delete", async ({ page }) => {
    await page.goto("/greetings/pictures")
    await expect(page.getByRole("button", { name: /Werkzeugwand/ })).toBeVisible()
    await expect(page).toHaveScreenshot("greeting-pictures.png", { maxDiffPixelRatio: 0.01 })

    const dialog = page.getByRole("dialog")
    await page
      .getByTestId("svg-file")
      .setInputFiles(svgFile("Kreis.svg", SVG.replace("<circle", "<script/><circle")))
    await dialog.getByRole("button", { name: "Speichern" }).click()
    await expect(dialog.getByRole("alert")).toContainText("script")
    await expect(dialog.getByRole("alert")).not.toContainText("[400]")
    // Not a drawing at all: said before saving, instead of a broken image.
    await dialog.getByTestId("svg-file").setInputFiles(svgFile("Kaputt.svg", "<svg"))
    await expect(dialog.getByRole("alert")).toBeVisible()
    await expect(dialog.locator("img")).toHaveCount(0)
    await expect(dialog.getByRole("button", { name: "Speichern" })).toHaveAttribute(
      "aria-disabled",
      "true",
    )
    await dialog.getByTestId("svg-file").setInputFiles(svgFile("Kreis.svg", SVG))
    await expect(dialog.getByRole("alert")).toHaveCount(0)
    await expect(dialog.getByLabel("Name")).toHaveValue("Kreis")
    await dialog.getByRole("radio").nth(2).check({ force: true })
    await dialog.getByRole("button", { name: "Speichern" }).click()
    await expect(dialog).toHaveCount(0)

    await page.getByRole("button", { name: /^Kreis/ }).click()
    await dialog.getByLabel("Name").fill("Runde Sache")
    await dialog.getByRole("button", { name: "Speichern" }).click()
    await page.getByRole("button", { name: /^Runde Sache/ }).click()
    await dialog.getByRole("button", { name: "Löschen" }).click()
    await page.getByRole("alertdialog").getByRole("button", { name: "Löschen" }).click()
    await expect(page.getByRole("button", { name: /^Runde Sache/ })).toHaveCount(0)

    // Without the toasts of the steps above.
    await page.reload()
    await page.getByRole("button", { name: /Werkzeugwand/ }).click()
    await expect(dialog.getByRole("button", { name: "Löschen" })).toHaveAttribute(
      "aria-disabled",
      "true",
    )
    await page.mouse.move(0, 0)
    await expect(dialog).toHaveScreenshot("greeting-picture-dialog.png", { maxDiffPixelRatio: 0.01 })
    await dialog.getByRole("link", { name: "Feierabend" }).click()
    await expect(page).toHaveURL(/\/greetings\/evening-1$/)
  })

  test("preview: who sees what", async ({ page }) => {
    // Presets take their year from today, and the text depends on the date.
    await page.clock.setFixedTime(new Date("2026-12-15T10:00:00Z"))
    await page.goto("/greetings/preview")
    const hits = page.getByTestId("greeting-hits").getByRole("link")
    await page.getByRole("button", { name: "Erster Badge" }).click()
    await expect(hits.first()).toContainText("Erster Badge")
    await page.getByRole("button", { name: "10. Besuch" }).click()
    await expect(hits.first()).toContainText("10. und 25. Besuch")
    await page.getByLabel("Bisherige Tage in der Werkstatt").fill("10")
    await expect(hits.first()).not.toContainText("10. und 25. Besuch")

    await page.getByRole("button", { name: "Sommerabend" }).click()
    await expect(hits.first()).toContainText("erscheint")
    await expect(page).toHaveScreenshot("greeting-preview.png", { maxDiffPixelRatio: 0.01 })
  })

  test("settings: thresholds and the newcomers' line", async ({ page }) => {
    await page.goto("/greetings/settings")
    await expect(page.getByLabel("Hitze ab")).toHaveValue("30")
    await expect(page).toHaveScreenshot("greeting-settings.png", { maxDiffPixelRatio: 0.01 })

    await page.getByLabel("Hitze ab").fill("")
    await expect(saveButton(page)).toHaveAttribute("aria-disabled", "true")
    await page.getByLabel("Hitze ab").fill("28,5")
    await saveButton(page).click()
    await expect
      .poll(async () => (await getAdminFirestore().doc("config/greetings").get()).get("weather.heatC"))
      .toBe(28.5)
    await expect(saveButton(page)).toHaveAttribute("aria-disabled", "true")
    await expect(page.getByLabel("Hitze ab")).toHaveValue("28.5")
  })

  test("while a save runs, the form keeps still and leaving is free", async ({ page }) => {
    await page.goto("/greetings/evening-1")
    await page.getByLabel("Zeile").fill("gspeicheret")
    const release = await holdCalls(page)
    await saveButton(page).click()
    await expect(saveButton(page)).toBeDisabled()
    await page.getByLabel("Zeile").click({ force: true })
    await page.keyboard.type("verlore")
    await expect(page.getByLabel("Zeile")).toHaveValue("gspeicheret")

    // No question, and no way back once the answer arrives.
    await page.getByRole("link", { name: "Zurück zu den Grüssen" }).click()
    await page.getByRole("link", { name: "Bilder" }).click()
    await expect(page.getByRole("button", { name: /Werkzeugwand/ })).toBeVisible()
    release()
    await expect(page.getByText("Gruss gespeichert")).toBeVisible()
    await expect(page).toHaveURL(/\/greetings\/pictures$/)
    expect((await stored("evening-1"))?.texts[0].line).toBe("gspeicheret")
  })

  test("settings: typing during a save is no conflict with oneself", async ({ page }) => {
    await page.goto("/greetings/settings")
    await page.getByLabel("Hitze ab").fill("28")
    const release = await holdCalls(page)
    await saveButton(page).click()
    await expect(saveButton(page)).toBeDisabled()
    await page.getByLabel("Hitze ab").click({ force: true })
    await page.keyboard.type("5")
    release()
    await expect(page.getByText("Einstellungen gespeichert")).toBeVisible()
    await expect(page.getByLabel("Hitze ab")).toHaveValue("28")
    await expect(page.getByRole("alert")).toHaveCount(0)
    await expect(saveButton(page)).toHaveAttribute("aria-disabled", "true")
  })

  test("the list's switch moves once", async ({ page }) => {
    await page.goto("/greetings")
    const toggle = page.getByTestId("greeting-row-holz").getByRole("switch")
    await toggle.evaluate((element) => {
      const seen: (string | null)[] = []
      Object.assign(window, { seen })
      new MutationObserver(() => {
        const state = element.getAttribute("aria-checked")
        if (state !== seen.at(-1)) seen.push(state)
      }).observe(element, { attributes: true })
    })
    const release = await holdCalls(page)
    await toggle.click()
    await expect(toggle).not.toBeChecked()
    release()
    await expect(page.getByText("«Holz» ausgeschaltet")).toBeVisible()
    await expect.poll(async () => (await stored("holz"))?.active).toBe(false)
    // Time for a late snapshot to flip it back.
    await page.waitForTimeout(500)
    expect(await page.evaluate(() => (window as unknown as { seen: unknown }).seen)).toEqual([
      "false",
    ])

    // A refused write goes back.
    await page.unroute("**/catalogCall")
    await page.route("**/catalogCall", (route) => route.abort())
    await toggle.click()
    await expect(toggle).not.toBeChecked()
    await expect(toggle).toBeEnabled()
  })

  test("another admin's newer build stores what this form can't show", async ({ page }) => {
    await page.goto("/greetings/evening-1")
    await page.getByLabel("Zeile").fill("vo mir")
    await getAdminFirestore().doc("greeting_rules/evening-1").update({ texts: "neu" })
    await page.getByRole("button", { name: "Neuen Stand laden" }).click()
    await expect(page.getByLabel("Zeile")).toHaveCount(0)
    await expect(page.getByRole("alert")).toBeVisible()
  })

  test("picture dialog: asks before discarding, sends own changes only", async ({ page }) => {
    await page.goto("/greetings/pictures")
    const dialog = page.getByRole("dialog")
    const discard = page.getByRole("alertdialog")
    await page.getByRole("button", { name: /Werkzeugwand/ }).click()
    await dialog.getByLabel("Name").fill("Wand")
    await page.keyboard.press("Escape")
    await discard.getByRole("button", { name: "Abbrechen" }).click()
    await expect(dialog.getByLabel("Name")).toHaveValue("Wand")
    await dialog.getByRole("link", { name: "Feierabend" }).click()
    await discard.getByRole("button", { name: "Abbrechen" }).click()
    await expect(page).toHaveURL(/\/pictures$/)

    // The colour somebody else chose meanwhile survives the new name.
    const ref = getAdminFirestore().doc("greeting_illustrations/default")
    await ref.update({ tint: "#dde8e2" })
    await dialog.getByRole("button", { name: "Speichern" }).click()
    await expect(dialog).toHaveCount(0)
    expect((await ref.get()).data()).toMatchObject({ name: "Wand", tint: "#dde8e2" })

    await page.getByRole("button", { name: /^Hobel/ }).click()
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
  })

  test("title and tabs stay where they are from tab to tab", async ({ page }) => {
    const tops: number[] = []
    for (const path of ["", "/pictures", "/preview", "/settings"]) {
      await page.goto(`/greetings${path}`)
      const tab = page.getByRole("link", { name: "Einstellungen" })
      // The page is drawn anew once its data is there.
      let box: Awaited<ReturnType<typeof tab.boundingBox>> = null
      await expect(async () => {
        box = await tab.boundingBox()
        expect(box).not.toBeNull()
      }).toPass()
      tops.push(box!.y)
    }
    expect(new Set(tops).size, tops.join()).toBe(1)
  })

  test("nothing scrolls sideways on a phone", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 })
    for (const path of ["", "/first-badge", "/new", "/pictures", "/preview", "/settings"]) {
      await page.goto(`/greetings${path}`)
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible()
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
      expect(overflow, path).toBe(0)
    }
    await page.goto("/greetings")
    await expect(page.getByTestId("greeting-row-first-badge")).toBeVisible()
    await expect(page).toHaveScreenshot("greetings-list-narrow.png", { maxDiffPixelRatio: 0.01 })
  })
})
