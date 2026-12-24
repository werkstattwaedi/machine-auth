// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** The operations on articles and price lists (ADR-0057), run as a preview and applied. */

import { expect } from "chai";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { clearFirestore, setupEmulator, teardownEmulator } from "../emulator-helper";
import {
  applyCatalogUploadHandler,
  previewCatalogUploadHandler,
} from "../../src/catalog/upload_catalog";
import { OPERATIONS } from "../../src/mcp/change/operations";
import { shapeOf } from "../../src/mcp/change/schema";
import { runBatch, type BatchResult, type PlannedOperation } from "../../src/mcp/change/run";
import type { Phrase } from "../../src/mcp/change/phrase";

type Args = Record<string, any>;

describe("MCP changes of the inventory (integration)", function () {
  this.timeout(30000);
  let db: Firestore;

  before(async () => {
    await setupEmulator();
    db = getFirestore();
  });
  after(() => teardownEmulator());

  const price = (amount: number, more: Args = {}) => ({
    id: "default",
    pricingModel: "area",
    unitPrice: { default: amount },
    ...more,
  });
  const article = (code: string, name: string, data: Args = {}) => ({
    code,
    name,
    labelName: name,
    labelMass: "",
    workshops: ["holz"],
    category: ["Platten"],
    variants: [price(40)],
    active: true,
    userCanAdd: true,
    description: null,
    ...data,
  });
  /** As in a list Claude gives. */
  const listed = (code: string, labelName: string, amount = 40, data: Args = {}) => ({
    code,
    labelName,
    category: ["Platten"],
    variants: [price(amount)],
    ...data,
  });

  beforeEach(async () => {
    await clearFirestore();
    const all: Args = {
      birch: article("1001", "Birke", {
        description: "Aus der Schweiz",
        variants: [price(40, { unitPrice: { default: 40, member: 30 } })],
      }),
      beech: article("1002", "Buche"),
      oak: article("1003", "Eiche", { category: ["Massivholz"] }),
      glue: article("1004", "Leim", { workshops: ["holz", "metall"] }),
      steel: article("2001", "Stahl", { workshops: ["metall"], category: ["Bleche"] }),
      saw: article("1900", "Säge", { type: "machine" }),
      badge: article("BADGE", "Badge"),
    };
    for (const [id, data] of Object.entries(all)) await db.doc(`catalog/${id}`).set(data);
    await db.doc("config/catalog-references").set({ badge: db.doc("catalog/badge") });
    await db.doc("price_lists/wood").set({
      name: "Holzliste",
      footer: "",
      active: true,
      items: ["birch", "beech"],
      generatedAt: Timestamp.now(),
    });
  });

  /** Paths stand in for the handles that `propose_changes` opens. */
  const opened = (value: any): unknown => {
    if (Array.isArray(value)) return value.map(opened);
    if (!value || typeof value !== "object") return value;
    if (typeof value.handle === "string") return { $ref: value.handle };
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, opened(v)]));
  };

  function run(operations: Args[], apply = false): Promise<BatchResult> {
    const planned = operations.map(({ op, as, ...input }): PlannedOperation => ({
      op,
      as,
      shape: shapeOf(OPERATIONS[op]),
      input: opened(OPERATIONS[op].input.parse(input)) as Record<string, unknown>,
    }));
    return db.runTransaction(async (tx) => {
      const result = await runBatch(
        tx,
        planned,
        operations.map((_, i) => `new${i}`),
        "admin1"
      );
      if (apply) {
        expect(result.applicable, JSON.stringify(texts(result))).to.equal(true);
        result.commit();
      }
      return result;
    });
  }
  const text = (phrase: Phrase) =>
    phrase.map((p: any) => (typeof p === "string" ? p : (p.id ?? p.text ?? ""))).join("");
  const texts = ({ items, problems }: BatchResult) =>
    [
      ...items.flatMap((item) => [...item.effects, ...(item.problem ? [item.problem] : [])]),
      ...problems,
    ].map(text);
  const stored = async (id: string) => (await db.doc(`catalog/${id}`).get()).data();
  const byCode = async (code: string) =>
    (await db.collection("catalog").where("code", "==", code).get()).docs[0]?.data();

  it("makes a workshop what the list says", async () => {
    const operation = {
      op: "replace_catalog",
      where: { workshop: "holz" },
      items: [listed("1001", "Birke", 90), listed("1002", "Buche"), listed("1010", "Ahorn", 55)],
    };
    const preview = await run([operation]);
    const said = texts(preview);
    expect(said[0]).to.equal("1 neu, 2 geändert, 1 ausgeschaltet, 1 unverändert.");
    expect(said).to.include("Preise: 1 höher, 0 tiefer.");
    expect(said.some((s) => s.startsWith("Mindestens doppelt") && s.includes("birch"))).to.equal(
      true
    );
    expect(said.some((s) => s.startsWith("Neu drucken"))).to.equal(true);
    expect((await stored("birch"))?.variants[0].unitPrice.default).to.equal(40);

    const applied = await run([operation], true);
    expect(applied.fingerprint).to.equal(preview.fingerprint);
    // What the list doesn't talk about stays.
    expect(await stored("birch")).to.deep.include({ description: "Aus der Schweiz" });
    expect((await stored("birch"))?.variants[0].unitPrice).to.deep.equal({
      default: 90,
      member: 30,
    });
    expect((await stored("oak"))?.active).to.equal(false);
    expect(await stored("glue")).to.deep.include({ active: true, workshops: ["metall"] });
    expect(await byCode("1010")).to.deep.include({
      name: "Ahorn",
      workshops: ["holz"],
      active: true,
    });
    for (const id of ["saw", "badge", "steel"]) expect((await stored(id))?.active).to.equal(true);
    // Once more there is nothing left to do.
    expect((await run([operation])).applicable).to.equal(false);
  });

  it("keeps to the category it is given", async () => {
    const where = { workshop: "holz", category: ["Platten"] };
    await run([{ op: "replace_catalog", where, items: [listed("1001", "Birke")] }], true);
    expect((await stored("beech"))?.active).to.equal(false);
    expect((await stored("oak"))?.active).to.equal(true);
    const wrong = await run([{ op: "replace_catalog", where, items: [listed("1003", "Eiche")] }]);
    expect(texts(wrong)[0]).to.contain("in einer anderen Kategorie");
  });

  it("refuses a list that would take over or double an article", async () => {
    for (const [items, message] of [
      [[listed("2001", "Stahl")], "in einer anderen Werkstatt"],
      [[listed("1900", "Säge")], "kein Artikel für diese Liste"],
      [[listed("1001", "Birke"), listed("1001", "Birke")], "mehrmals"],
      [[listed("1001", "Birke", 1.234)], "zwei Stellen"],
    ] as const) {
      const result = await run([{ op: "replace_catalog", where: { workshop: "holz" }, items }]);
      expect(result.applicable).to.equal(false);
      expect(texts(result).join()).to.contain(message);
    }
  });

  it("moves an article only together with the list it leaves", async () => {
    const metal = {
      op: "replace_catalog",
      where: { workshop: "metall" },
      items: [listed("2001", "Stahl"), listed("1002", "Buche")],
    };
    const wood = {
      op: "replace_catalog",
      where: { workshop: "holz" },
      items: [listed("1001", "Birke")],
    };
    expect(texts(await run([metal]))[0]).to.contain("in einer anderen Werkstatt");
    for (const operations of [
      [{ ...metal, movedFrom: ["holz"] }, wood],
      [wood, metal],
    ]) {
      const { records, applicable } = await run(operations);
      expect(applicable).to.equal(true);
      const beech = records.find(({ ref }) => ref.id === "beech")?.data;
      expect(beech).to.deep.include({ active: true, workshops: ["metall"] });
    }
  });

  it("says what becomes of the prices for members", async () => {
    const of = (variant: Args) =>
      run([{ op: "set_catalog_item", item: "1001", variants: [variant] }]).then(texts);
    expect((await of(price(20)))[0]).to.contain("Mitglieder würden mehr bezahlen");
    const unitPrice = { default: 40, member: null };
    expect((await of(price(40, { unitPrice })))[0]).to.contain("normalen Preis");
    const piece = await of(price(40, { pricingModel: "count" }));
    expect(piece[0]).to.contain("andere Einheit");
    expect(piece[1]).to.contain("normalen Preis");
    const cheap = await of(price(40, { unitPrice: { default: 40, member: 3 } }));
    expect(cheap[0]).to.contain("höchstens halb so teuer");
  });

  it("creates an article with a code nobody has", async () => {
    const fields = {
      op: "set_catalog_item",
      labelName: "Ahorn",
      labelMass: "4 mm",
      workshops: ["holz"],
      variants: [price(55)],
    };
    expect(texts(await run([fields]))[0]).to.contain(
      "braucht einen Code. Der nächste freie ist 1005"
    );
    expect(texts(await run([{ ...fields, code: "1002" }]))[0]).to.contain(
      "Den Code 1002 hat schon"
    );
    await run([{ ...fields, code: "1005" }], true);
    expect(await byCode("1005")).to.deep.include({ name: "Ahorn 4 mm", category: ["Sonstiges"] });
  });

  it("changes only what is given, and of special articles only the price", async () => {
    await run([{ op: "set_catalog_item", item: "1001", labelMass: "6 mm" }], true);
    expect(await stored("birch")).to.deep.include({ name: "Birke 6 mm", category: ["Platten"] });
    const moved = await run([{ op: "set_catalog_item", item: "BADGE", workshops: ["holz"] }]);
    expect(texts(moved)[0]).to.contain("nur Beschreibung und Preise");
    const renamed = await run([
      { op: "set_catalog_item", item: "BADGE", variants: [price(7, { label: "Neu" })] },
    ]);
    expect(texts(renamed)[0]).to.contain("nur Beschreibung und Preise");
    await run([{ op: "set_catalog_item", item: "BADGE", variants: [price(7)] }], true);
    expect((await stored("badge"))?.variants[0].unitPrice.default).to.equal(7);
    expect(
      texts(await run([{ op: "set_catalog_item", item: "9999", active: false }]))[0]
    ).to.contain("gibt es nicht");
  });

  describe("from a CSV file", () => {
    const HEADER = "Code;Etikett Name;Werkstatt;Kategorie;Einheit;Preis Einheit Verkauf";
    const call = (handler: typeof previewCatalogUploadHandler, data: unknown, admin = true) =>
      handler({ data, auth: { uid: "admin1", token: { admin } } } as never);

    it("applies what the preview showed, each workshop in the file for itself", async () => {
      const csv = [HEADER, "1001;Birke;Holz;Platten;m2;41", "1010;Ahorn;Holz;Platten;m2;55"].join(
        "\n"
      );
      const preview = await call(previewCatalogUploadHandler, { csv });
      expect(preview).to.deep.include({ applicable: true, problems: [] });
      const records = preview.items[0].records.map((r) => [r.title, r.kind, r.off ?? false]);
      expect(records).to.deep.include(["1010 Ahorn", "create", false]);
      expect(records).to.deep.include(["1002 Buche", "update", true]);
      expect(await byCode("1010")).to.equal(undefined);

      const { fingerprint } = preview;
      expect(await call(applyCatalogUploadHandler, { csv, fingerprint })).to.include({
        applied: true,
      });
      expect((await stored("birch"))?.variants[0].unitPrice).to.deep.equal({
        default: 41,
        member: 30,
      });
      expect(await byCode("1010")).to.include({ active: true });
      expect((await stored("steel"))?.active).to.equal(true);
    });

    it("can be uploaded again after a new article got another code", async () => {
      const csv = [HEADER, "1010;Ahorn;Holz;Platten;m2;55"].join("\n");
      const { fingerprint } = await call(previewCatalogUploadHandler, { csv });
      await call(applyCatalogUploadHandler, { csv, fingerprint });
      const { docs } = await db.collection("catalog").where("code", "==", "1010").get();
      await docs[0].ref.update({ code: "1011" });
      const again = await call(previewCatalogUploadHandler, { csv });
      expect(again).to.include({ applicable: true });
    });

    it("applies nothing if the catalog has changed since", async () => {
      const csv = [HEADER, "1001;Birke;Holz;Platten;m2;41"].join("\n");
      const { fingerprint } = await call(previewCatalogUploadHandler, { csv });
      await db.doc("catalog/new").set(article("1011", "Esche"));
      const result = await call(applyCatalogUploadHandler, { csv, fingerprint });
      expect(result.applied).to.equal(undefined);
      expect(result.fingerprint).to.not.equal(fingerprint);
      expect((await stored("beech"))?.active).to.equal(true);
    });

    it("applies nothing of a file with a mistake, and names a free code", async () => {
      const csv = [
        HEADER,
        "1005;Ahorn;Holz;Platten;m2;41",
        ";Esche;Holz;Platten;m2;50",
        ";Ulme;Holz;Platten;m2;50",
        `1006;${"x".repeat(90)};Holz;Platten;m2;50`,
      ].join("\n");
      const preview = await call(previewCatalogUploadHandler, { csv });
      expect(preview).to.deep.include({ applicable: false, fingerprint: null });
      expect(preview.problems.map(({ message }) => message)).to.deep.equal([
        "Code fehlt bei Esche. Frei ist 1007.",
        "Code fehlt bei Ulme. Frei ist 1008.",
      ]);
      const long = [HEADER, `1006;${"x".repeat(90)};Holz;Platten;m2;50`].join("\n");
      const { problems } = await call(previewCatalogUploadHandler, { csv: long });
      expect(problems[0]).to.deep.include({ line: 2 });
    });

    it("is for admins", async () => {
      let code = "";
      await call(previewCatalogUploadHandler, { csv: HEADER }, false).catch(
        (err) => (code = err.code)
      );
      expect(code).to.equal("permission-denied");
    });
  });

  it("deletes only what nobody bought", async () => {
    await db.doc("checkouts/c1/items/i1").set({ catalogId: db.doc("catalog/beech") });
    await run(
      [
        { op: "remove_catalog_item", item: "1001" },
        { op: "remove_catalog_item", item: "1002" },
      ],
      true
    );
    expect(await stored("birch")).to.equal(undefined);
    expect((await stored("beech"))?.active).to.equal(false);
    expect((await db.doc("price_lists/wood").get()).get("items")).to.deep.equal([]);
    expect(texts(await run([{ op: "remove_catalog_item", item: "BADGE" }]))[0]).to.contain(
      "kann nicht entfernt werden"
    );
  });

  it("creates, changes and deletes price lists that can be printed", async () => {
    const mixed = await run([
      { op: "set_price_list", priceList: "price_lists/wood", addItems: ["2001"] },
    ]);
    expect(texts(mixed)[0]).to.contain("verschiedenen Werkstätten");
    await run(
      [
        {
          op: "set_catalog_item",
          as: "maple",
          code: "1005",
          labelName: "Ahorn",
          workshops: ["holz"],
          variants: [price(55)],
        },
        { op: "set_price_list", name: "Neu", addItems: [{ new: "maple" }, "1003"] },
      ],
      true
    );
    const list = (await db.collection("price_lists").where("name", "==", "Neu").get()).docs[0];
    expect(list.get("items")).to.have.length(2).and.include("oak");
    await run([{ op: "remove_price_list", priceList: "price_lists/wood" }], true);
    expect((await db.doc("price_lists/wood").get()).exists).to.equal(false);
  });
});
