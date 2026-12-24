// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Changes that Claude proposes and a person applies (ADR-0057), with the
 * greetings as the first area: through the MCP client and the callables.
 */

import { expect } from "chai";
import express from "express";
import * as sinon from "sinon";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { McpChange } from "@oww/shared";
import {
  clearFirestore,
  createGoogleUser,
  GOOGLE_TOKEN,
  setupEmulator,
  teardownEmulator,
} from "../emulator-helper";
import * as billTriggers from "../../src/invoice/bill_triggers";
import { mcpDocsOfUser, revokeGrant } from "../../src/mcp/cleanup";
import { mcpChangeHandlers } from "../../src/mcp/change/page_handlers";
import { mcpCollections } from "../../src/mcp/entities";
import { openSession } from "../../src/mcp/query/sessions";

const ORIGIN = "https://mcp.example.test";
const DAY = 86_400_000;
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240"><path d="M0 0h9v9z"/></svg>';

type Args = Record<string, unknown>;

describe("MCP changes (integration)", function () {
  this.timeout(30000);
  let db: Firestore;
  let server: Server;
  let client: Client;

  before(async () => {
    await setupEmulator();
    db = getFirestore();
    const { serveMcp } = await import("../../src/mcp/server.js");
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.all("/mcp", (req, res, next) => {
      serveMcp(req, res, {
        principal: { uid: "admin1", clientId: "c", grantId: "grant1", scopes: ["read"] },
        config: { origin: ORIGIN, resource: `${ORIGIN}/mcp` },
      }).catch(next);
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await teardownEmulator();
  });

  const rule = (name: string, data: Args = {}) => ({
    name,
    when: {},
    rank: 7,
    layout: "standard",
    illustration: null,
    texts: [{ title: "Hoi {name}!", line: "" }],
    active: true,
    modifiedBy: "seed",
    modifiedAt: Timestamp.now(),
    ...data,
  });

  beforeEach(async () => {
    await clearFirestore();
    const { users } = await getAuth().listUsers();
    await getAuth().deleteUsers(users.map((u) => u.uid));
    for (const [uid, firstName, roles] of [
      ["admin1", "Ada", ["admin"]],
      ["admin2", "Otto", ["admin"]],
      ["member1", "Erika", []],
    ] as const) {
      await db.doc(`users/${uid}`).set({
        firstName,
        lastName: "Muster",
        email: `${uid}@example.com`,
        permissions: {},
        roles,
        created: Timestamp.now(),
      });
      await createGoogleUser(uid);
    }
    await mcpCollections(db)
      .grants.doc("grant1")
      .set({
        userId: db.doc("users/admin1"),
        clientId: "c",
        redirectHost: "claude.ai",
        scopes: ["read"],
        resource: `${ORIGIN}/mcp`,
        created: Timestamp.now(),
        lastUsedAt: null,
        revokedAt: null,
        expiresAt: Timestamp.fromMillis(Date.now() + 30 * DAY),
      });
    await db.doc("greeting_rules/saturday").set(rule("Samstag", { when: { weekday: [6] } }));
    await db.doc("greeting_rules/daily").set(rule("Alltag", { illustration: "saw" }));
    await db.doc("greeting_illustrations/saw").set({ name: "Säge", tint: "#aabbcc", svg: SVG });
    client = new Client({ name: "test", version: "1" });
    const { port } = server.address() as AddressInfo;
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
    );
  });
  afterEach(() => client.close());

  async function call(name: string, args: Args = {}) {
    const result = (await client.callTool({ name, arguments: args })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    const { text } = result.content[0];
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      // A plain message.
    }
    return { text, data, isError: result.isError === true };
  }

  /** The handles by name, and the session they belong to. */
  async function handles(collection: string, session?: string) {
    const { data } = await call("query_data", { session, collection, fields: ["name"] });
    return {
      session: data.session as string,
      of: Object.fromEntries(data.rows.map(([id, name]: string[]) => [name, id])),
    };
  }

  async function propose(operations: Args[], session?: string) {
    return call("propose_changes", { session, title: "Test", operations });
  }

  const request = (uid: string, data: unknown) =>
    ({ data, auth: { uid, token: GOOGLE_TOKEN } }) as unknown as CallableRequest<any>;
  const load = (changeId: string, skip: number[] = [], uid = "admin1") =>
    mcpChangeHandlers.mcpGetChange(request(uid, { changeId, skip }));
  const apply = (page: McpChange, skip: number[] = [], uid = "admin1") =>
    mcpChangeHandlers.mcpApplyChange(
      request(uid, { changeId: page.changeId, skip, fingerprint: page.fingerprint })
    );
  const undo = (changeId: string, uid = "admin1") =>
    mcpChangeHandlers.mcpUndoChange(request(uid, { changeId }));
  const greeting = async (id: string) => (await db.doc(`greeting_rules/${id}`).get()).data();
  const version = async () => (await db.doc("config/greetingsVersion").get()).get("version");
  const sentences = (parts: { text: string }[][]) =>
    parts.map((p) => p.map((x) => x.text).join(""));

  async function rejected(promise: Promise<unknown>): Promise<any> {
    try {
      await promise;
    } catch (err) {
      return err;
    }
    throw new Error("Should have been refused");
  }

  it("describes operations with their fields and the current settings", async () => {
    const all = await call("describe_changes");
    expect(all.data.greetings.operations).to.include("set_greeting");
    const { data } = await call("describe_changes", { area: "greetings" });
    expect(data.greetings.current.settings.weather).to.have.keys(
      "rainMm",
      "snowMaxC",
      "heatC",
      "frostC"
    );
    const set = data.greetings.operations.find((o: Args) => o.op === "set_greeting");
    expect(set.fields.properties.when.properties).to.include.keys("weekday", "hour");
  });

  it("changes nothing until a person applies it, then all of it at once", async () => {
    const { of, session } = await handles("greeting_rules");
    const { data } = await propose(
      [
        { op: "set_greeting_picture", as: "sun", name: "Sonne", svg: SVG },
        { op: "set_greeting", greeting: of.Samstag, rank: 6, illustration: { new: "sun" } },
        {
          op: "set_greeting",
          name: "Abend",
          when: { hour: { from: 18, to: 22 } },
          texts: [{ title: "Guete Abig!", line: "" }],
        },
      ],
      session
    );
    expect(data.status).to.equal("proposed");
    expect(data.operations[1].records).to.deep.equal([of.Samstag]);
    // What one learns by proposing, with handles in place of records.
    expect(data.operations[1].effects.join()).to.contain("Samstag").and.to.contain(of.Alltag);
    expect((await greeting("saturday"))!.rank).to.equal(7);
    expect(await version()).to.equal(undefined);

    const page = await load(data.change);
    expect(page.applicable).to.equal(true);
    expect(page.items[1].records).to.deep.equal([
      {
        title: "Samstag",
        kind: "update",
        rows: [
          { label: "Vorrang", before: "7", after: "6" },
          { label: "Bild", before: null, after: "Sonne" },
        ],
      },
    ]);
    expect(page.items[1].needs).to.deep.equal([0]);
    expect(page.items[1].preview).to.include({ kind: "greeting" });
    expect((await call("get_change", { change: data.change })).data.status).to.equal("proposed");

    const applied = await apply(page);
    expect(applied).to.include({ status: "applied", appliedBy: "Ada Muster" });
    expect(applied.items.map((i) => i.records[0].title)).to.deep.equal([
      "Sonne",
      "Samstag",
      "Abend",
    ]);
    const saturday = (await greeting("saturday"))!;
    expect(saturday).to.include({ rank: 6, modifiedBy: "admin1" });
    expect(
      (await db.doc(`greeting_illustrations/${saturday.illustration}`).get()).get("name")
    ).to.equal("Sonne");
    expect(await version()).to.equal(1);

    const after = await call("get_change", { change: data.change });
    expect(after.data.status).to.equal("applied");
    expect(after.data.operations.map((o: Args) => o.operation)).to.deep.equal([0, 1, 2]);
    const log = await db.collection("audit_log").where("collection", "==", "mcpChanges").get();
    expect(log.docs[0].data()).to.deep.include({ actorUid: "admin1", docId: data.change });
    expect(log.docs[0].get("after.preparedBy")).to.equal("Claude");
    expect((await rejected(apply(page))).code).to.equal("failed-precondition");
  });

  it("leaves out what is not selected, and what builds on it", async () => {
    const { of, session } = await handles("greeting_rules");
    const { data } = await propose(
      [
        { op: "set_greeting_picture", as: "sun", name: "Sonne", svg: SVG },
        { op: "set_greeting", greeting: of.Samstag, illustration: { new: "sun" } },
        { op: "set_greeting", greeting: of.Alltag, active: false },
      ],
      session
    );
    const page = await load(data.change, [0]);
    expect(page.items.map((i) => i.selected)).to.deep.equal([false, false, true]);
    expect(page.applicable).to.equal(true);
    // Shown with everything, applied with less: that is not what was shown.
    const outdated = await apply(await load(data.change), [0]);
    expect(outdated).to.include({ outdated: true, status: "proposed" });

    const applied = await apply(page, [0]);
    expect(applied.items.map((i) => i.index)).to.deep.equal([2]);
    expect((await greeting("saturday"))!.illustration).to.equal(null);
    expect((await greeting("daily"))!.active).to.equal(false);
    expect((await db.collection("greeting_illustrations").get()).size).to.equal(1);

    const none = (await propose([{ op: "set_greeting", greeting: of.Samstag, rank: 5 }], session))
      .data;
    expect((await load(none.change, [0])).applicable).to.equal(false);
  });

  it("asks again if the result is no longer the one that was shown", async () => {
    const { of, session } = await handles("greeting_rules");
    const { data } = await propose(
      [{ op: "set_greeting", greeting: of.Samstag, rank: 6 }],
      session
    );
    const page = await load(data.change);
    await db.doc("greeting_rules/saturday").update({ rank: 5 });
    const again = await apply(page);
    expect(again.outdated).to.equal(true);
    expect(again.items[0].records[0].rows[0].before).to.equal("5");
    expect((await greeting("saturday"))!.rank).to.equal(5);
    expect((await apply(again)).status).to.equal("applied");

    const next = (await propose([{ op: "remove_greeting", greeting: of.Samstag }], session)).data;
    const shown = await load(next.change);
    await db.doc("greeting_rules/saturday").delete();
    const gone = await apply(shown);
    expect(gone.applicable).to.equal(false);
    expect(sentences([gone.items[0].problem!])[0]).to.contain("nicht mehr");
  });

  it("says what failed after it was applied, and doesn't undo what left the house", async () => {
    const mail = sinon.stub(billTriggers, "trySendEmail").resolves(false);
    sinon.stub(billTriggers, "tryGeneratePdf").resolves(true);
    try {
      await db.doc("checkouts/v1").set({ userId: db.doc("users/member1"), status: "closed" });
      await db.doc("bills/b1").set({
        checkouts: [db.doc("checkouts/v1")],
        userId: db.doc("users/member1"),
        referenceNumber: 42000010,
        amount: 25,
        created: Timestamp.now(),
        paymentMethod: "rechnung",
        document: "rechnung",
        paymentMethodConfirmationTime: Timestamp.now(),
      });
      const found = await call("query_data", { collection: "bills", fields: ["amount"] });
      const { data } = await propose(
        [{ op: "send_bill", bill: found.data.rows[0][0] }],
        found.data.session
      );
      expect(data.undo).to.contain("Impossible");
      expect(JSON.stringify(data)).to.not.contain("Erika");
      const page = await load(data.change);
      expect(page.canUndo).to.equal(false);
      expect(mail.called).to.equal(false);
      const applied = await apply(page);
      expect(applied.status).to.equal("applied");
      expect(sentences([applied.items[0].problem!])[0]).to.contain("ging nicht hinaus");
      expect(mail.callCount).to.equal(1);
      const { data: after } = await call("get_change", { change: data.change });
      expect(after.operations[0].failed).to.contain("ging nicht hinaus");
      expect((await rejected(undo(data.change))).code).to.equal("failed-precondition");
    } finally {
      sinon.restore();
    }
  });

  it("doesn't undo what the bill or the visit no longer allows", async () => {
    const user = db.doc("users/member1");
    const bill = db.doc("bills/b1");
    await bill.set({
      checkouts: [],
      userId: user,
      referenceNumber: 42000010,
      amount: 25,
      created: Timestamp.now(),
      paidAt: Timestamp.now(),
      paidVia: "ebanking",
      paymentMethod: "rechnung",
      document: "rechnung",
    });
    const bills = await call("query_data", { collection: "bills", fields: ["amount"] });
    const unpaid = (
      await propose(
        [{ op: "set_bill_payment", bill: bills.data.rows[0][0], paid: false }],
        bills.data.session
      )
    ).data;
    await apply(await load(unpaid.change));
    await bill.update({ cancelledAt: Timestamp.now() });
    await undo(unpaid.change).catch(() => undefined);
    expect((await bill.get()).get("paidAt")).to.equal(null);

    const visit = db.doc("checkouts/v1");
    await visit.set({ userId: user, status: "open", created: Timestamp.now() });
    const at = visit.collection("items").doc("i1");
    await at.set({
      workshop: "holz",
      description: "Holz",
      pricingModel: "count",
      quantity: 1,
      unitPrice: 5,
      totalPrice: 5,
    });
    const visits = await call("query_data", { collection: "checkouts", fields: ["status"] });
    const [[of]] = visits.data.rows;
    const { session } = visits.data;
    const lines = await call("query_data", { session, collection: "checkouts/items", parent: of });
    const changed = (
      await propose(
        [{ op: "set_visit", visit: of, lines: [{ line: lines.data.rows[0][0], quantity: 2 }] }],
        session
      )
    ).data;
    await apply(await load(changed.change));
    expect((await at.get()).get("quantity")).to.equal(2);
    await visit.update({ terminalAttempts: { 1: { createdAt: Timestamp.now() } } });
    await undo(changed.change).catch(() => undefined);
    expect((await at.get()).get("quantity")).to.equal(2);
    const before = (await visit.get()).data()!;
    await visit.delete();
    await undo(changed.change).catch(() => undefined);
    expect((await at.get()).get("quantity")).to.equal(2);
    await visit.set({ ...before, terminalAttempts: {} });
    await undo(changed.change);
    expect((await at.get()).get("quantity")).to.equal(1);
  });

  it("reopens a cancelled visit only if there is no other open one", async () => {
    const open = { userId: db.doc("users/member1"), status: "open", created: Timestamp.now() };
    await db.doc("checkouts/v1").set(open);
    const found = await call("query_data", { collection: "checkouts", fields: ["status"] });
    const operations = [{ op: "set_visit", visit: found.data.rows[0][0], cancel: true }];
    const { data } = await propose(operations, found.data.session);
    await apply(await load(data.change));
    expect((await db.doc("checkouts/v1").get()).get("status")).to.equal("cancelled");
    await db.doc("checkouts/v2").set(open);
    await undo(data.change).catch(() => undefined);
    expect((await db.doc("checkouts/v1").get()).get("status")).to.equal("cancelled");
    await db.doc("checkouts/v2").delete();
    await undo(data.change);
    expect((await db.doc("checkouts/v1").get()).get("status")).to.equal("open");
  });

  it("undoes it, but not over a later edit of the same fields", async () => {
    const { of, session } = await handles("greeting_rules");
    const before = await greeting("daily");
    const operations = [
      { op: "set_greeting", greeting: of.Samstag, when: { weekday: [7] }, weight: 3 },
      { op: "remove_greeting", greeting: of.Alltag },
      { op: "set_greeting", name: "Neu", texts: [{ title: "Hoi!", line: "" }] },
      { op: "set_greeting_settings", weather: { heatC: 28 } },
    ];
    const { data } = await propose(operations, session);
    const page = await apply(await load(data.change));
    expect(await greeting("daily")).to.equal(undefined);
    expect((await db.doc("config/greetings").get()).get("weather.heatC")).to.equal(28);
    // Shown from what is stored, so also with the name of the deleted one.
    expect(page.items[1].records[0].title).to.equal("Alltag");

    // Another field than those that were changed.
    await db.doc("greeting_rules/saturday").update({ name: "Sonntag" });
    // The connection's end takes the session, but not what undo needs.
    await revokeGrant(db, mcpCollections(db).grants.doc("grant1"));
    const undone = await undo(data.change, "admin2");
    expect(undone).to.include({ status: "undone", undoneBy: "Otto Muster" });
    const saturday = (await greeting("saturday"))!;
    expect(saturday.when).to.deep.equal({ weekday: [6] });
    expect(saturday).to.include({ name: "Sonntag", modifiedBy: "admin2" });
    expect(saturday).to.not.have.property("weight");
    const { modifiedBy: _b, modifiedAt: _a, ...content } = (await greeting("daily"))!;
    expect(before).to.deep.include(content);
    expect((await db.collection("greeting_rules").get()).size).to.equal(2);
    expect((await db.doc("config/greetings").get()).exists).to.equal(false);
    expect(await version()).to.equal(2);
    expect((await rejected(undo(data.change))).code).to.equal("failed-precondition");
  });

  it("refuses an undo that would lose an edit or break a greeting", async () => {
    const { of, session } = await handles("greeting_rules");
    const one = (await propose([{ op: "set_greeting", greeting: of.Samstag, rank: 6 }], session))
      .data;
    await apply(await load(one.change));
    await db.doc("greeting_rules/saturday").update({ rank: 4 });
    const refused = await undo(one.change);
    expect(refused.status).to.equal("applied");
    expect(sentences(refused.problems)).to.deep.equal(["Samstag wurde seither geändert."]);
    expect((await greeting("saturday"))!.rank).to.equal(4);

    const two = (await propose([{ op: "set_greeting_picture", name: "Sonne", svg: SVG }], session))
      .data;
    await apply(await load(two.change));
    const [sun] = (await db.collection("greeting_illustrations").where("name", "==", "Sonne").get())
      .docs;
    await db.doc("greeting_rules/saturday").update({ illustration: sun.id });
    expect(sentences((await undo(two.change)).problems)[0]).to.contain("wird noch verwendet");
    expect((await sun.ref.get()).exists).to.equal(true);
  });

  it("tells Claude what is wrong, per operation, and saves nothing", async () => {
    const { of, session } = await handles("greeting_rules");
    const pictures = await handles("greeting_illustrations", session);
    const refused = await propose(
      [
        { op: "remove_greeting_picture", picture: pictures.of["Säge"] },
        { op: "set_greeting", greeting: of.Samstag, texts: [{ title: "x".repeat(40), line: "" }] },
        { op: "remove_greeting", greeting: pictures.of["Säge"] },
        { op: "set_greeting", greeting: { new: "nothing" }, rank: 1 },
      ],
      session
    );
    expect(refused.isError).to.equal(true);
    expect(refused.data.problems.map((p: Args) => p.operation)).to.deep.equal([0, 1, 2, 3]);
    expect(refused.data.problems[0].problem).to.contain(of.Alltag);

    // An earlier operation can free the picture.
    const freed = await propose(
      [
        { op: "set_greeting", greeting: of.Alltag, illustration: null },
        { op: "remove_greeting_picture", picture: pictures.of["Säge"] },
      ],
      session
    );
    expect(freed.data.status).to.equal("proposed");

    const same = await propose([{ op: "set_greeting", greeting: of.Samstag, rank: 7 }], session);
    expect(same.isError).to.equal(true);
    for (const operations of [
      [{ op: "delete_everything" }],
      [{ op: "set_greeting", greeting: of.Samstag, colour: "secret-value" }],
      [{ op: "set_greeting", greeting: "greeting_rules/saturday", rank: 1 }],
      [{ op: "set_greeting", greeting: { $ref: "greeting_rules/saturday" }, rank: 1 }],
      [{ op: "set_greeting", greeting: of.Samstag, name: `x ${of.Alltag}` }],
      [{ op: "set_greeting_picture", name: "x", svg: of.Alltag }],
      [{ op: "set_greeting", greeting: of.Samstag, name: `hidden_${"x".repeat(30)}` }],
      [
        { op: "remove_greeting", as: "a", greeting: of.Samstag },
        { op: "remove_greeting", as: "a", greeting: of.Alltag },
      ],
    ]) {
      const result = await propose(operations, session);
      expect(result.isError, JSON.stringify(operations)).to.equal(true);
      expect(result.text).to.not.contain("secret-value");
    }
    expect((await mcpCollections(db).changes.get()).size).to.equal(1);
  });

  it("describes the outcome, not what a later operation undoes", async () => {
    const { of, session } = await handles("greeting_rules");
    const { data } = await propose(
      [
        { op: "set_greeting", name: "Neu", texts: [{ title: "Hoi!", line: "" }] },
        { op: "remove_greeting", greeting: of.Samstag },
        { op: "remove_greeting", greeting: of.Alltag },
      ],
      session
    );
    expect(data.operations[0].effects.join()).to.not.contain("Wechselt");

    // Two operations on one greeting: neither may show what is true only in between.
    const twice = await propose(
      [
        { op: "set_greeting", greeting: of.Samstag, when: { weekday: [7] }, active: false },
        {
          op: "set_greeting",
          greeting: of.Samstag,
          active: true,
          texts: [{ title: "Hoi zäme!", line: "" }],
        },
        { op: "set_greeting", greeting: of.Alltag, active: false },
        { op: "remove_greeting", greeting: of.Alltag },
      ],
      session
    );
    const effects = twice.data.operations.map((o: Args) => ((o.effects ?? []) as string[]).join());
    expect(effects.join()).to.not.contain("ausgeschaltet");
    expect(effects[1]).to.contain("bisher");
    expect(effects[2]).to.equal("");
    const shown = await load(twice.data.change);
    expect(JSON.stringify(shown.items[0].preview)).to.contain("Hoi zäme!");
    expect(shown.items[2].preview ?? null).to.equal(null);

    // The picture is what they saw, though the greeting's own record is the same.
    const pictures = await handles("greeting_illustrations", session);
    const other = await propose(
      [{ op: "set_greeting", greeting: of.Samstag, illustration: pictures.of["Säge"] }],
      session
    );
    const page = await load(other.data.change);
    await db.doc("greeting_illustrations/saw").update({ tint: "#000000" });
    expect((await apply(page)).outdated).to.equal(true);
  });

  it("logs what became of a call, but not what was proposed", async () => {
    // The module itself: an import by name gives a copy that can't be stubbed.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const logger =
      require("firebase-functions/logger") as typeof import("firebase-functions/logger");
    const { of, session } = await handles("greeting_rules");
    const info = sinon.stub(logger, "info");
    try {
      const greeting = of.Samstag;
      const { data } = await propose(
        [{ op: "set_greeting", greeting, name: "Geheimer Name" }],
        session
      );
      await propose([{ op: "set_greeting", greeting, rank: 99 }], session);
      await apply(await load(data.change));
      await call("get_change", { change: data.change });
      const lines = info.args
        .filter(([text]) => text === "MCP tool called")
        .map(([, line]) => [line.tool, line.outcome, line.collections]);
      expect(lines).to.deep.equal([
        ["propose_changes", "ok", ["greeting_rules"]],
        ["propose_changes", "refused", []],
        ["get_change", "ok", ["greeting_rules"]],
      ]);
      expect(JSON.stringify(info.args)).to.not.contain("Geheimer").and.not.contain(greeting);
    } finally {
      info.restore();
    }
  });

  it("asks for the session if a handle doesn't belong to it", async () => {
    const { of } = await handles("greeting_rules");
    const result = await propose([{ op: "remove_greeting", greeting: of.Samstag }]);
    expect(result.isError).to.equal(true);
    expect(result.text).to.contain("Pass the session");
  });

  it("has to be prepared again if a deploy has changed the fields since", async () => {
    const { of, session } = await handles("greeting_rules");
    const { data } = await propose(
      [{ op: "set_greeting", greeting: of.Alltag, active: false }],
      session
    );
    const ref = mcpCollections(db).changes.doc(data.change);
    const [operation] = JSON.parse((await ref.get()).data()!.operations!);
    await ref.update({ operations: JSON.stringify([{ ...operation, shape: "old" }]) });
    expect((await rejected(load(data.change))).code).to.equal("failed-precondition");
  });

  it("is not applied once its connection is revoked, whatever was left behind", async () => {
    const { of, session } = await handles("greeting_rules");
    const { data } = await propose([{ op: "remove_greeting", greeting: of.Samstag }], session);
    const page = await load(data.change);
    await mcpCollections(db).grants.doc("grant1").update({ revokedAt: Timestamp.now() });
    expect((await rejected(apply(page))).details.reason).to.equal("expired");
    expect((await rejected(load(data.change))).details.reason).to.equal("expired");
  });

  it("is for accounts that may make the change, and ends with its session", async () => {
    const { of, session } = await handles("greeting_rules");
    const { data } = await propose(
      [{ op: "set_greeting", greeting: of.Samstag, rank: 6 }],
      session
    );
    expect((await rejected(load(data.change, [], "member1"))).code).to.equal("permission-denied");
    expect((await load(data.change, [], "admin2")).applicable).to.equal(true);
    const own = await mcpDocsOfUser(db, db.doc("users/admin1"));
    expect(own.map((ref) => ref.path)).to.include(`mcpChanges/${data.change}`);

    const page = await load(data.change);
    await revokeGrant(db, mcpCollections(db).grants.doc("grant1"));
    expect((await rejected(apply(page))).details.reason).to.equal("expired");
    expect((await greeting("saturday"))!.rank).to.equal(7);
  });

  describe("of people's data", () => {
    let session: string;
    let handle: (path: string) => string;

    const DAY_ISO = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);
    const membership = (owner: string, data: Args = {}) => ({
      type: "single",
      status: "active",
      lastPaidAt: null,
      validUntil: Timestamp.fromMillis(Date.now() + 200 * DAY),
      ownerUserId: db.doc(`users/${owner}`),
      members: [db.doc(`users/${owner}`)],
      paymentCheckouts: [],
      notes: null,
      created: Timestamp.now(),
      createdBy: null,
      ...data,
    });
    const get = async (path: string) => (await db.doc(path).get()).data() as any;

    beforeEach(async () => {
      for (const uid of ["erika", "otto"]) {
        await db.doc(`users/${uid}`).set({
          firstName: uid,
          lastName: "Beispiel",
          email: `${uid}@example.com`,
          permissions: {},
          roles: [],
          created: Timestamp.now(),
        });
      }
      await db.doc("permission/laser").set({ name: "Laser", description: null });
      await db.doc("permission/saw").set({ name: "Säge", description: null });
      await db.doc("machine/lasersaur").set({
        name: "Lasersaur",
        workshop: "makerspace",
        requiredPermission: [db.doc("permission/laser")],
      });
      await db.doc("catalog/membership").set({
        name: "Mitgliedschaft",
        active: true,
        variants: [
          { id: "single", pricingModel: "count", unitPrice: { default: 60, member: 50 } },
          { id: "family", pricingModel: "count", unitPrice: { default: 90, member: 80 } },
        ],
      });
      await db.doc("config/catalog-references").set({ membership: db.doc("catalog/membership") });
      session = (await handles("greeting_rules")).session;
      const opened = await openSession(mcpCollections(db).sessions.doc(session));
      handle = (path) => opened!.codec.record(path)!;
    });

    it("grants and takes away permissions, and says for which machines that matters", async () => {
      const people = [handle("users/erika"), handle("users/otto")];
      const { data } = await propose(
        [{ op: "set_person_permissions", people, grant: [handle("permission/laser")] }],
        session
      );
      expect(data.status, JSON.stringify(data)).to.equal("proposed");
      expect(data.operations[0].effects[0]).to.contain(handle("machine/lasersaur"));
      expect(JSON.stringify(data)).to.not.match(/erika|otto|Beispiel/i);

      // "Granted at" is the time of applying, and no reason to ask again.
      const page = await load(data.change);
      expect(sentences(page.items[0].effects)[0]).to.equal(
        "erika Beispiel und otto Beispiel können neu benutzen: Lasersaur."
      );
      expect((await apply(page)).status).to.equal("applied");
      const grant = (await get("users/erika")).permissions.laser;
      expect(grant.source).to.equal("admin");
      expect(grant.grantedBy.id).to.equal("admin1");

      // A later grant of something else doesn't stand in the way of undo.
      await db
        .doc("users/erika")
        .update({ "permissions.saw": { permission: db.doc("permission/saw") } });
      expect((await undo(data.change)).status).to.equal("undone");
      expect(Object.keys((await get("users/erika")).permissions)).to.deep.equal(["saw"]);
    });

    it("removes a permission only once nothing needs it", async () => {
      await db.doc("users/erika").update({
        "permissions.laser": { permission: db.doc("permission/laser"), source: "legacy" },
      });
      const permission = handle("permission/laser");
      const alone = await propose([{ op: "remove_permission", permission }], session);
      expect(alone.data.problems[0].problem).to.contain(handle("machine/lasersaur"));
      const machine = { op: "set_machine", machine: handle("machine/lasersaur") };
      const open = await propose([{ ...machine, requiredPermission: [] }], session);
      expect(open.data.problems[0].problem).to.contain("openToAll");
      const all = await propose(
        [
          { op: "set_permission", as: "new", name: "Lasercutter" },
          { ...machine, requiredPermission: [{ new: "new" }] },
          { op: "set_person_permissions", people: [handle("users/erika")], revoke: [permission] },
          { op: "remove_permission", permission },
        ],
        session
      );
      expect(all.data.status, all.text).to.equal("proposed");
      // Neither operation takes the machine away from Erika by itself.
      expect(all.data.operations[1].effects.join())
        .to.contain("Nicht mehr benutzen")
        .and.to.contain(handle("users/erika"));
      expect((await apply(await load(all.data.change))).status).to.equal("applied");
      expect(await get("permission/laser")).to.equal(undefined);
      expect((await undo(all.data.change)).status).to.equal("undone");
      expect((await get("permission/laser")).name).to.equal("Laser");
    });

    it("sees no loss where the new permission replaces the old one", async () => {
      await db.doc("users/erika").update({
        "permissions.laser": { permission: db.doc("permission/laser"), source: "legacy" },
      });
      const { data } = await propose(
        [
          {
            op: "set_person_permissions",
            people: [handle("users/erika")],
            grant: [handle("permission/saw")],
            revoke: [handle("permission/laser")],
          },
          {
            op: "set_machine",
            machine: handle("machine/lasersaur"),
            requiredPermission: [handle("permission/saw")],
          },
        ],
        session
      );
      expect(data.operations.flatMap((o: Args) => o.effects ?? [])).to.deep.equal([]);
    });

    it("tells of people who would have had access in a course to come", async () => {
      const from = Timestamp.fromMillis(Date.now() + 5 * DAY);
      const until = Timestamp.fromMillis(Date.now() + 6 * DAY);
      await db.doc("users/erika").update({
        "permissions.laser": {
          permission: db.doc("permission/laser"),
          source: "course",
          windows: [{ from, until }],
        },
      });
      const { data } = await propose(
        [
          {
            op: "set_machine",
            machine: handle("machine/lasersaur"),
            requiredPermission: [handle("permission/saw")],
          },
        ],
        session
      );
      expect(data.operations[0].effects.join()).to.contain(handle("users/erika"));
    });

    it("tells of people who lose access until a course to come", async () => {
      const from = Timestamp.fromMillis(Date.now() + 5 * DAY);
      const until = Timestamp.fromMillis(Date.now() + 6 * DAY);
      await db.doc("users/erika").update({
        "permissions.laser": { permission: db.doc("permission/laser"), source: "legacy" },
        "permissions.saw": {
          permission: db.doc("permission/saw"),
          source: "course",
          windows: [{ from, until }],
        },
      });
      const machine = handle("machine/lasersaur");
      const { data } = await propose(
        [{ op: "set_machine", machine, requiredPermission: [handle("permission/saw")] }],
        session
      );
      const [lost, nobody] = data.operations[0].effects;
      expect(lost).to.contain("Nicht mehr benutzen").and.to.contain(handle("users/erika"));
      expect(nobody).to.contain("vorerst niemand");
    });

    it("doesn't undo a new permission that is in use by now", async () => {
      const { data } = await propose([{ op: "set_permission", name: "Laser 2" }], session);
      await apply(await load(data.change));
      const [created] = (await db.collection("permission").where("name", "==", "Laser 2").get())
        .docs;
      const machine = db.doc("machine/lasersaur");
      await machine.update({ requiredPermission: [created.ref] });
      const page = await undo(data.change);
      expect(page.status).to.equal("applied");
      expect(sentences(page.problems).join()).to.contain("noch gebraucht");
      expect((await created.ref.get()).exists).to.equal(true);
    });

    it("counts only courses that still grant a permission", async () => {
      const course = db.doc("courses/c1");
      await course.set({ permissions: [db.doc("permission/saw")], closedAt: null });
      const remove = [{ op: "remove_permission", permission: handle("permission/saw") }];
      expect((await propose(remove, session)).data.problems[0].problem).to.contain(
        "1 Kurs vergibt"
      );
      await course.update({ closedAt: Timestamp.now() });
      expect((await propose(remove, session)).data.status).to.equal("proposed");
    });

    it("blocks a badge without ever showing its number", async () => {
      await db.doc("tokens/04aabbccddeeff").set({
        userId: db.doc("users/erika"),
        registered: Timestamp.now(),
        label: "Schlüsselbund",
      });
      const list = await call("query_data", { session, collection: "tokens" });
      expect(list.text).to.not.contain("04aabbccddeeff").and.not.contain("Schlüsselbund");
      const { data } = await propose(
        [{ op: "set_badge", badge: list.data.rows[0][0], blocked: true }],
        session
      );
      const page = await load(data.change);
      expect(JSON.stringify(page)).to.not.contain("04aabbccddeeff");
      expect(sentences(page.items[0].effects)[0]).to.contain("keinen aktiven Badge");
      await apply(page);
      expect((await get("tokens/04aabbccddeeff")).deactivated).to.be.instanceOf(Timestamp);
      // Nothing erases this entry together with the person.
      const log = await db.collection("audit_log").where("collection", "==", "mcpChanges").get();
      expect(log.docs[0].get("after.records")).to.deep.equal(["set_badge: update tokens"]);
    });

    it("promises a free badge only to who is a member afterwards", async () => {
      await db.doc("memberships/m").set(membership("erika"));
      await db.doc("users/erika").update({ activeMembership: db.doc("memberships/m") });
      await db.doc("tokens/04aabbccddeeff").set({ userId: db.doc("users/erika") });
      const block = { op: "set_badge", badge: handle("tokens/04aabbccddeeff"), blocked: true };
      const alone = await propose([block], session);
      expect(alone.data.operations[0].effects.join()).to.contain("gratis");
      const both = await propose(
        [block, { op: "set_membership", membership: handle("memberships/m"), status: "cancelled" }],
        session
      );
      expect(both.data.operations[0].effects.join())
        .to.contain("keinen aktiven Badge")
        .and.to.not.contain("gratis");
    });

    it("creates a membership and moves somebody between two", async () => {
      await db.doc("memberships/old").set(membership("otto"));
      await db.doc("users/otto").update({ activeMembership: db.doc("memberships/old") });
      const base = {
        op: "set_membership",
        as: "m",
        type: "family",
        ownerUserId: handle("users/erika"),
      };
      const clash = await propose([{ ...base, addMembers: [handle("users/otto")] }], session);
      expect(clash.data.problems[0].problem).to.contain(handle("memberships/old"));

      const { data, text } = await propose(
        [
          { op: "set_membership", membership: handle("memberships/old"), status: "cancelled" },
          { ...base, validUntil: DAY_ISO(100) },
          { op: "set_membership", membership: { new: "m" }, addMembers: [handle("users/otto")] },
        ],
        session
      );
      expect(data.status, text).to.equal("proposed");
      // Otto only changes membership: no word of normal prices.
      expect(data.operations[0].effects.join()).to.not.contain("normale Preise");
      // Both operations on the new one lead to the same bill; the last one says so.
      expect(data.operations[1].effects ?? []).to.deep.equal([]);
      expect(data.operations[2].effects.join()).to.contain("CHF 80.00");
      const page = await load(data.change);
      expect(page.items[1].records.map((r) => r.kind)).to.deep.equal(["create"]);
      expect(JSON.stringify(page)).to.not.contain("createdBy");
      expect((await apply(page)).status).to.equal("applied");
      const mine = (await get("users/erika")).activeMembership;
      expect((await get("users/otto")).activeMembership.path).to.equal(mine.path);
      expect((await get(mine.path)).members).to.have.length(2);

      expect((await undo(data.change)).status).to.equal("undone");
      expect(await get(mine.path)).to.equal(undefined);
      expect((await get("users/otto")).activeMembership.path).to.equal("memberships/old");
      expect((await get("memberships/old")).status).to.equal("active");
    });

    it("refuses memberships that can't be, and says when a bill goes out", async () => {
      await db.doc("memberships/m").set(membership("erika"));
      await db.doc("users/erika").update({ activeMembership: db.doc("memberships/m") });
      const set = (fields: Args) =>
        propose(
          [{ op: "set_membership", membership: handle("memberships/m"), ...fields }],
          session
        );
      const problem = async (fields: Args) =>
        (await set(fields)).data.problems.map((p: Args) => p.problem).join();
      expect(await problem({ addMembers: [handle("users/otto")] })).to.contain("nur eine Person");
      await db.doc("users/otto").update({ email: null });
      const forOtto = { type: "single", ownerUserId: handle("users/otto") };
      const noLogin = await propose([{ op: "set_membership", ...forOtto }], session);
      expect(noLogin.data.problems[0].problem).to.contain("kein eigenes Login");
      await db.doc("memberships/m").update({ pendingRenewalBill: db.doc("bills/b1") });
      expect(await problem({ autoRenew: false })).to.contain("wird eine Verlängerung verrechnet");
      await db.doc("memberships/m").update({ pendingRenewalBill: null });
      expect(await problem({ validUntil: DAY_ISO(-2) })).to.contain("vorbei");
      expect(await problem({ validUntil: DAY_ISO(2000) })).to.contain("3 Jahre");
      expect(await problem({ removeMembers: [handle("users/erika")] })).to.contain(
        "selber Mitglied"
      );
      const effect = async (fields: Args) =>
        (await set(fields)).data.operations[0].effects.join(" ");
      expect(await effect({ autoRenew: false })).to.contain("keine Verlängerungsrechnung");
      expect(await effect({ extendDays: 30 })).to.contain("CHF 50.00");
      expect(await effect({ validUntil: DAY_ISO(10) })).to.contain("zu spät");
      expect(await effect({ status: "cancelled" }))
        .to.contain("normale Preise")
        .and.to.contain("sofort");

      // Two operations on one membership speak of the result, and once.
      const membershipHandle = handle("memberships/m");
      const both = await propose(
        [
          { op: "set_membership", membership: membershipHandle, extendDays: 30 },
          { op: "set_membership", membership: membershipHandle, autoRenew: false },
        ],
        session
      );
      expect(both.data.operations[0].effects ?? []).to.deep.equal([]);
      expect(both.data.operations[1].effects.join()).to.contain("keine Verlängerungsrechnung");
      const renewalOnly = (await set({ autoRenew: false })).data.change;
      const ofErika = await mcpDocsOfUser(db, db.doc("users/erika"));
      expect(ofErika.map((ref) => ref.path)).to.include(`mcpChanges/${renewalOnly}`);

      const { data } = await set({ status: "cancelled" });
      await apply(await load(data.change));
      expect((await get("users/erika")).activeMembership).to.equal(null);
      expect(await problem({ extendDays: 10 })).to.contain("gekündigt");
      // An erasure finds it by the person, not only by who prepared it.
      const about = await mcpDocsOfUser(db, db.doc("users/erika"));
      expect(about.map((ref) => ref.path)).to.include(`mcpChanges/${data.change}`);
    });
  });
});
