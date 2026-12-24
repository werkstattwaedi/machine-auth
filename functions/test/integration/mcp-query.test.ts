// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The MCP tools and the pages behind them (ADR-0055), called the way Claude
 * and the web app call them: through the MCP client and the callables.
 */

import { expect } from "chai";
import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import * as sinon from "sinon";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { McpPage, McpQueryPage, McpScope, McpTextPart } from "@oww/shared";
import {
  clearFirestore,
  createGoogleUser,
  GOOGLE_TOKEN,
  setupEmulator,
  teardownEmulator,
} from "../emulator-helper";
import { revokeGrant } from "../../src/mcp/cleanup";
import { mcpCollections } from "../../src/mcp/entities";
import type { McpPrincipal } from "../../src/mcp/types";
import { COLLECTION_NAMES, COLLECTIONS } from "../../src/mcp/query/fields";
import { mcpQueryHandlers } from "../../src/mcp/query/page_handlers";
import {
  DEFAULT_ROWS,
  MAX_ROWS,
  prepareQuery,
  runQuery,
  type QuerySpec,
} from "../../src/mcp/query/read";
import { openOwnSession } from "../../src/mcp/query/sessions";

const ORIGIN = "https://mcp.example.test";
const DAY = 86_400_000;
const daysAgo = (n: number) => Timestamp.fromMillis(Date.now() - n * DAY);

type Args = Record<string, unknown>;
interface Result {
  text: string;
  isError: boolean;
  data: any;
}

describe("MCP queries (integration)", function () {
  this.timeout(30000);
  let db: Firestore;
  let server: Server;
  let url: URL;
  let principal: McpPrincipal;
  const clients: Client[] = [];

  before(async () => {
    await setupEmulator();
    db = getFirestore();
    const { serveMcp } = await import("../../src/mcp/server.js");
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.all("/mcp", (req, res, next) => {
      serveMcp(req, res, {
        principal,
        config: {
          origin: ORIGIN,
          resource: `${ORIGIN}/mcp`,
        },
      }).catch(next);
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await teardownEmulator();
  });

  const person = (uid: string) => db.doc(`users/${uid}`);

  async function account(uid: string, firstName: string, lastName: string, roles: string[] = []) {
    await person(uid).set({
      firstName,
      lastName,
      email: `${uid}@example.com`,
      userType: "erwachsen",
      permissions: {},
      roles,
      created: daysAgo(400),
    });
  }

  async function grant(uid: string, grantId: string): Promise<McpPrincipal> {
    const scopes: McpScope[] = ["read", "offline_access"];
    await mcpCollections(db)
      .grants.doc(grantId)
      .set({
        userId: person(uid),
        clientId: "c",
        redirectHost: "claude.ai",
        scopes,
        resource: "https://mcp.example.test/mcp",
        created: Timestamp.now(),
        lastUsedAt: null,
        revokedAt: null,
        expiresAt: Timestamp.fromMillis(Date.now() + 30 * DAY),
      });
    return { uid, clientId: "c", grantId, scopes };
  }

  async function bill(id: string, uid: string, number: number, data: Args = {}) {
    await db.doc(`bills/${id}`).set({
      userId: person(uid),
      checkouts: [],
      referenceNumber: number,
      amount: 10,
      currency: "CHF",
      created: daysAgo(5),
      paidAt: null,
      paidVia: null,
      paymentMethod: "rechnung",
      document: "rechnung",
      kind: "invoice",
      ...data,
    });
  }

  beforeEach(async () => {
    await clearFirestore();
    const { users } = await getAuth().listUsers();
    await getAuth().deleteUsers(users.map((u) => u.uid));
    await account("admin1", "Ada", "Admin", ["admin"]);
    await account("admin2", "Otto", "Zweit", ["admin"]);
    await account("member1", "Erika", "Muster");
    await account("member2", "Hans", "Beispiel");
    for (const uid of ["admin1", "admin2", "member1"]) await createGoogleUser(uid);
    principal = await grant("admin1", "grant1");
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close();
  });

  /** `onLink` = the client opens links; it answers after its work is done. */
  async function connect(
    onLink?: (url: string) => Promise<"accept" | "decline" | "cancel">,
    mode: "legacy" | { pin: "2026-07-28" } = { pin: "2026-07-28" }
  ): Promise<Client> {
    const client = new Client(
      { name: "test", version: "1" },
      {
        versionNegotiation: { mode },
        capabilities: onLink ? { elicitation: { url: {} } } : {},
      }
    );
    if (onLink) {
      client.setRequestHandler("elicitation/create", async (request) => {
        const params = request.params as { mode?: string; url: string };
        expect(params.mode).to.equal("url");
        return { action: await onLink(params.url) };
      });
    }
    await client.connect(new StreamableHTTPClientTransport(url));
    clients.push(client);
    return client;
  }

  async function call(name: string, args: Args = {}, client?: Client): Promise<Result> {
    const result = (await (client ?? (await connect())).callTool({ name, arguments: args })) as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    const text = result.content.map((c) => c.text).join("\n");
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      // An error text.
    }
    return { text, isError: result.isError === true, data };
  }

  /** Rows as objects, which reads better in a test. */
  const records = (r: Result): Args[] =>
    r.data.rows.map((row: unknown[]) =>
      Object.fromEntries(row.map((value, i) => [r.data.columns[i], value]))
    );

  function page<T>(uid: string, data: T): CallableRequest<T> {
    return { data, auth: { uid, token: GOOGLE_TOKEN } } as unknown as CallableRequest<T>;
  }
  async function refusal(p: Promise<unknown>): Promise<string> {
    try {
      await p;
    } catch (err) {
      const { code, details } = err as { code: string; details?: { reason?: string } };
      return details?.reason ?? code;
    }
    return "allowed";
  }
  const plain = (parts: McpTextPart[]) => parts.map((p) => p.text).join("");
  const cells = (p: McpQueryPage) => p.result!.table.rows.map((row) => row.map(plain));

  it("lists its tools with their rules, in both protocol versions", async () => {
    for (const mode of [{ pin: "2026-07-28" }, "legacy"] as const) {
      const client = await connect(undefined, mode);
      expect(client.getInstructions()).to.contain("never ask for a person's name");
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).to.deep.equal([
        "ask_for_person",
        "describe_changes",
        "describe_data",
        "get_change",
        "get_person_query",
        "get_selection",
        "overdue_bills",
        "propose_changes",
        "query_data",
        "save_page",
        "search_catalog",
      ]);
      // Apps that know MCP Apps show the card under save_page; it needs no data.
      const { ui } = tools.find((t) => t.name === "save_page")!._meta as {
        ui: { resourceUri: string };
      };
      const [card] = (await client.readResource({ uri: ui.resourceUri })).contents;
      expect(card.mimeType).to.equal("text/html;profile=mcp-app");
    }
  });

  describe("describe_data", () => {
    it("lists the collections with shown and hidden fields", async () => {
      const described = await call("describe_data");
      const data = described.data.collections;
      expect(Object.keys(data)).to.have.members(COLLECTION_NAMES);
      for (const field of ["firstName", "lastName", "email", "phone"]) {
        expect(data.users.fields[field], field).to.match(/^hidden/);
      }
      expect(data.users.fields).not.to.have.property("savedPersons");
      expect(data.bills.fields["_synthetic.status"]).to.equal(
        "paid | open | overdue | beleg | cancelled"
      );
      expect(data.users.fields.email).to.equal("hidden; on request");
      // The parts of a field come with it.
      expect(data.checkouts.fields.persons).to.contain("name (hidden)");

      // Its session is the one for the whole chat, also when asked again.
      const { session } = described.data;
      expect((await call("describe_data", { session })).data.session).to.equal(session);
      expect((await call("query_data", { collection: "bills", session })).data.session).to.equal(
        session
      );
      expect((await mcpCollections(db).sessions.get()).size).to.equal(1);
    });
  });

  describe("access", () => {
    it("refuses every tool as soon as the role is gone", async () => {
      const first = await call("query_data", { collection: "bills" });
      const { session } = first.data;
      await person("admin1").update({ roles: [] });
      for (const [name, args] of [
        ["describe_data", {}],
        ["query_data", { collection: "bills", session }],
        ["search_catalog", { session }],
        ["overdue_bills", { session }],
        ["ask_for_person", { session, title: "t", collection: "bills", person_field: "userId" }],
        ["save_page", { session, title: "t", html: "x", data: {} }],
        ["get_selection", { page: "abcdefghij" }],
        ["describe_changes", {}],
        ["propose_changes", { session, title: "t", operations: [{ op: "remove_greeting" }] }],
        ["get_change", { change: "abcdefghij" }],
      ] as [string, Args][]) {
        const result = await call(name, args);
        expect(result.isError, name).to.equal(true);
        expect(result.text, name).to.equal("This account has no access.");
      }
      expect((await mcpCollections(db).sessions.get()).size).to.equal(1);
      expect((await mcpCollections(db).queries.get()).size).to.equal(0);
    });

    it("needs the read scope", async () => {
      principal = { ...principal, scopes: ["offline_access"] };
      expect((await call("query_data", { collection: "bills" })).isError).to.equal(true);
      expect((await call("describe_data")).isError).to.equal(true);
    });
  });

  describe("log", () => {
    afterEach(() => sinon.restore());

    it("has one line per call: who, what and how much, but nothing that was asked", async () => {
      await bill("billA", "member1", 42000010);
      await bill("billB", "member1", 42000020);
      // The module itself: an import by name gives a copy that can't be stubbed.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const logger =
        require("firebase-functions/logger") as typeof import("firebase-functions/logger");
      const info = sinon.stub(logger, "info");
      const warn = sinon.stub(logger, "warn");
      const { userId } = records(await call("query_data", { collection: "bills" }))[0];
      await call("query_data", { collection: "bills", filters: [{ field: "Muster", op: "==" }] });
      await call("save_page", {
        title: "Geheimer Titel",
        html: "x",
        data: {
          a: { collection: "bills" },
          b: { collection: "users" },
          c: { collection: "bills" },
        },
      });
      const lines = info.args
        .filter(([text]) => text === "MCP tool called")
        .map(([, data]) => data);
      for (const line of lines) {
        expect(line.ms).to.be.a("number");
        delete line.ms;
      }
      const uid = "admin1";
      expect(lines).to.deep.equal([
        { tool: "query_data", uid, collections: ["bills"], rows: 2, outcome: "ok" },
        { tool: "query_data", uid, outcome: "input_mistake" },
        { tool: "save_page", uid, collections: ["bills", "users"], outcome: "ok" },
      ]);

      await person("admin1").update({ roles: [] });
      await call("query_data", { collection: "bills" });
      const [text, refused] = warn.lastCall.args;
      expect(text).to.equal("MCP tool refused");
      expect(refused).to.include({ tool: "query_data", uid });

      const all = JSON.stringify([info.args, warn.args]);
      for (const secret of ["Muster", "Geheimer", "42000010", userId as string]) {
        expect(all).to.not.contain(secret);
      }
    });
  });

  describe("sessions", () => {
    beforeEach(() => bill("billA", "member1", 42000010));

    it("last 7 days and are checked without waiting for the TTL", async () => {
      const { session } = (await call("query_data", { collection: "bills" })).data;
      const ref = mcpCollections(db).sessions.doc(session);
      const { expiresAt } = (await ref.get()).data()!;
      expect(expiresAt.toMillis()).to.be.closeTo(Date.now() + 7 * DAY, 60_000);
      await ref.update({ expiresAt: daysAgo(1) });
      const again = await call("query_data", { collection: "bills", session });
      expect(again.isError).to.equal(true);
      expect(again.text).to.contain("has ended");
    });

    it("give the same handles within, other ones outside", async () => {
      const first = await call("query_data", { collection: "bills" });
      const same = await call("query_data", { collection: "bills", session: first.data.session });
      const other = await call("query_data", { collection: "bills" });
      expect(same.data.rows).to.deep.equal(first.data.rows);
      expect(records(other)[0].userId).not.to.equal(records(first)[0].userId);
      const foreign = await call("query_data", {
        collection: "bills",
        session: other.data.session,
        filters: [{ field: "userId", op: "==", value: records(first)[0].userId }],
      });
      expect(foreign.isError).to.equal(true);
    });

    it("belong to one account", async () => {
      const { session } = (await call("query_data", { collection: "bills" })).data;
      principal = await grant("admin2", "grant2");
      expect((await call("query_data", { collection: "bills", session })).text).to.contain(
        "has ended"
      );
    });

    it("never outlast their connection, nor count without it", async () => {
      const grantRef = mcpCollections(db).grants.doc("grant1");
      const end = Timestamp.fromMillis(Date.now() + 2 * DAY);
      await grantRef.update({ expiresAt: end });
      const { session } = (await call("query_data", { collection: "bills" })).data;
      const stored = (await mcpCollections(db).sessions.doc(session).get()).data()!;
      expect(stored.expiresAt.toMillis()).to.equal(end.toMillis());
      // As the TTL leaves it after a disconnect that stopped half-way.
      await grantRef.delete();
      expect(await openOwnSession("admin1", session)).to.equal(null);
    });

    it("end when the app is disconnected, even half-way", async () => {
      const { session } = (await call("query_data", { collection: "bills" })).data;
      await mcpCollections(db).grants.doc("grant1").update({ revokedAt: Timestamp.now() });
      expect((await call("query_data", { collection: "bills", session })).isError).to.equal(true);
      // Nor does a call that is still running start a new one.
      expect((await call("query_data", { collection: "bills" })).isError).to.equal(true);
      await revokeGrant(db, mcpCollections(db).grants.doc("grant1"));
      expect((await mcpCollections(db).sessions.get()).size).to.equal(0);
    });
  });

  describe("query_data", () => {
    it("shows which hidden values are equal, and nothing else about them", async () => {
      await person("member1").update({ phone: "+41790000000", lastName: "Muster" });
      await person("member2").update({ phone: "+41790000000", lastName: "Beispiel" });
      await db.doc("checkouts/v1").set({
        status: "closed",
        created: daysAgo(1),
        persons: [{ name: "Gast", email: "member1@example.com" }],
      });
      const people = await call("query_data", {
        collection: "users",
        fields: ["phone", "lastName", "email"],
        filters: [{ field: "roles", op: "empty" }],
      });
      const [a, b] = records(people);
      expect(a.phone)
        .to.match(/^hidden_/)
        .and.to.equal(b.phone);
      expect(a.lastName).not.to.equal(b.lastName);
      // Also across collections.
      const visits = await call("query_data", {
        collection: "checkouts",
        session: people.data.session,
        fields: ["persons"],
      });
      const [guest] = records(visits)[0].persons as Args[];
      expect([a.email, b.email]).to.include(guest.email);
    });

    it("follows a person handle to their bills", async () => {
      await bill("billA", "member1", 42000010, { amount: 12.5 });
      await bill("billB", "member2", 42000020);
      const people = await call("query_data", { collection: "users", limit: 10 });
      const bills = await call("query_data", {
        collection: "bills",
        session: people.data.session,
        filters: [{ field: "_synthetic.number", op: "==", value: "RE-4200001" }],
      });
      const [found] = records(bills);
      expect(found).to.include({
        "_synthetic.number": "RE-4200001",
        "_synthetic.status": "open",
        amount: 12.5,
        paidAt: null,
      });
      const handle = found.userId;
      expect(records(people).map((p) => p.id)).to.include(handle);
      const back = await call("query_data", {
        collection: "bills",
        session: people.data.session,
        filters: [{ field: "userId", op: "==", value: handle }],
      });
      expect(records(back).map((b) => b["_synthetic.number"])).to.deep.equal(["RE-4200001"]);
      const one = await call("query_data", {
        collection: "users",
        session: people.data.session,
        filters: [{ field: "id", op: "in", value: [handle] }],
        fields: ["userType"],
      });
      expect(one.data.rows).to.deep.equal([[handle, "erwachsen"]]);
    });

    it("filters by status, list, emptiness and date, and sorts", async () => {
      await bill("a", "member1", 42000010, { created: daysAgo(40), amount: 3 });
      await bill("b", "member1", 42000020, { created: daysAgo(3), amount: 2 });
      await bill("c", "member1", 42000030, { paidAt: daysAgo(1), amount: 1 });
      await bill("d", "member1", 42000040, { cancelledAt: daysAgo(1), amount: 4 });
      const amounts = async (query: Args) =>
        records(await call("query_data", { collection: "bills", ...query })).map((r) => r.amount);
      const byAmount = { sort: { field: "amount" } };
      expect(
        await amounts({
          ...byAmount,
          filters: [{ field: "_synthetic.status", op: "in", value: ["open", "overdue"] }],
        })
      ).to.deep.equal([2, 3]);
      expect(
        await amounts({ ...byAmount, filters: [{ field: "cancelledAt", op: "empty" }] })
      ).to.deep.equal([1, 2, 3]);
      const since = new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10);
      expect(
        await amounts({
          sort: { field: "amount", direction: "desc" },
          filters: [{ field: "created", op: ">=", value: since }],
        })
      ).to.deep.equal([4, 2, 1]);

      await db.doc("memberships/m1").set({
        type: "family",
        status: "active",
        validUntil: daysAgo(-10),
        ownerUserId: person("member1"),
        members: [person("member1"), person("member2")],
      });
      const all = await call("query_data", { collection: "memberships" });
      const [membership] = records(all);
      const [, second] = membership.members as string[];
      const found = await call("query_data", {
        collection: "memberships",
        session: all.data.session,
        filters: [{ field: "members", op: "contains", value: second }],
      });
      expect(records(found)[0].id).to.equal(membership.id);
    });

    it("takes an id together with a range and an order", async () => {
      const people = await call("query_data", { collection: "users" });
      const [first, second] = records(people).map((p) => p.id);
      const created = { field: "created", op: ">", value: "2020-01-01" };
      const sort = { field: "created" };
      const base = { collection: "users", session: people.data.session, sort };
      for (const [filter, size] of [
        [{ field: "id", op: "==", value: first }, 1],
        [{ field: "id", op: "in", value: [first, second] }, 2],
      ] as const) {
        const found = await call("query_data", { ...base, filters: [filter, created] });
        expect(found.isError, found.text).to.equal(false);
        expect(found.data.rows).to.have.length(size);
      }
      const none = await call("query_data", {
        ...base,
        filters: [
          { field: "id", op: "==", value: first },
          { field: "created", op: "<", value: "2020-01-01" },
        ],
      });
      expect(none.data.rows).to.have.length(0);
    });

    it("means the whole day by a date without a time", async () => {
      const at = (time: string) => Timestamp.fromDate(new Date(time));
      await bill("before", "member1", 42000010, { created: at("2026-03-30T23:59:59+02:00") });
      await bill("first", "member1", 42000020, { created: at("2026-03-31T00:00:00+02:00") });
      await bill("noon", "member1", 42000030, { created: at("2026-03-31T12:00:00+02:00") });
      await bill("after", "member1", 42000040, { created: at("2026-04-01T00:00:00+02:00") });
      const numbers = async (op: string, value: string) =>
        records(
          await call("query_data", {
            collection: "bills",
            filters: [{ field: "created", op, value }],
            sort: { field: "created" },
          })
        ).map((r) => Number(String(r["_synthetic.number"]).slice(-1)));
      expect(await numbers("<=", "2026-03-31")).to.deep.equal([1, 2, 3]);
      expect(await numbers("<", "2026-03-31")).to.deep.equal([1]);
      expect(await numbers("==", "2026-03-31")).to.deep.equal([2, 3]);
      expect(await numbers(">=", "2026-03-31")).to.deep.equal([2, 3, 4]);
      expect(await numbers(">", "2026-03-31")).to.deep.equal([4]);
      // With a time it is that moment. The clocks changed two days before.
      expect(await numbers("<=", "2026-03-31T12:00")).to.deep.equal([1, 2, 3]);
      expect(await numbers("<", "2026-03-31T12:00")).to.deep.equal([1, 2]);
    });

    it("refuses dates that Firestore or the calendar don't have, as an input mistake", async () => {
      for (const [op, value] of [
        [">", "0000-01-01"],
        ["<", "9999-12-31T23:59-12:00"],
        ["<=", "9999-12-31"],
        ["<=", "2026-02-31"],
        ["<", "2026-13-01"],
        ["in", ["2026-03-01", "2026-03-02"]],
      ] as const) {
        const filters = [{ field: "created", op, value }];
        const result = await call("query_data", { collection: "bills", filters });
        expect(result.isError, `${value}`).to.equal(true);
        expect(result.text).not.to.contain("Something went wrong");
      }
      const overdue = await call("overdue_bills", { created_after: "0000-01-01" });
      expect(overdue.text).to.contain("wrong type");
    });

    it("tells a permission that holds from one that ran out", async () => {
      const window = (from: number, until: number) => [
        { from: daysAgo(from), until: daysAgo(until) },
      ];
      const course = { source: "course", grantedAt: daysAgo(30), grantedBy: person("admin1") };
      await person("member1").update({
        permissions: {
          always: { source: "admin", grantedAt: daysAgo(9), grantedBy: person("admin1") },
          over: { ...course, windows: window(3, 2) },
          running: { ...course, windows: window(1, -1) },
        },
      });
      const people = await call("query_data", { collection: "users", fields: ["permissions"] });
      const grants = records(people)
        .flatMap((p) => Object.entries((p.permissions ?? {}) as Record<string, Args>))
        .map(([id, entry]) => {
          expect(id).to.match(/^permission\//);
          return entry;
        });
      const active = (g: Args) => (g._synthetic as Args).active;
      expect(grants.map(active)).to.have.members([true, false, true]);
      const over = grants.find((g) => !active(g))!;
      const [shown] = over.windows as { from: string; until: string }[];
      expect(new Date(shown.until).getTime()).to.be.closeTo(Date.now() - 2 * DAY, 60_000);
    });

    it("reads the lines of a visit, and only with that visit", async () => {
      for (const id of ["visit1", "visit2"]) {
        await db.doc(`checkouts/${id}`).set({
          userId: person("member1"),
          status: "closed",
          created: daysAgo(id === "visit1" ? 1 : 2),
          persons: [],
        });
        await db
          .doc(`checkouts/${id}/items/line1`)
          .set({ workshop: "holz", quantity: 2, totalPrice: 8, description: "Für Erika" });
      }
      const visits = await call("query_data", {
        collection: "checkouts",
        sort: { field: "created" },
      });
      const [older, newer] = records(visits);
      const query = { collection: "checkouts/items", session: visits.data.session };
      const lines = await call("query_data", {
        ...query,
        parent: newer.id,
        fields: ["totalPrice", "description"],
      });
      const [line] = records(lines);
      expect(line.totalPrice).to.equal(8);
      expect(line.description).to.match(/^hidden_/);
      expect((await call("query_data", query)).isError).to.equal(true);
      const wrong = await call("query_data", {
        ...query,
        parent: older.id,
        filters: [{ field: "id", op: "==", value: line.id }],
      });
      expect(wrong.text).to.contain("another `parent`");
    });

    it("refuses hidden fields in filters and sorting, and names or ids for handles", async () => {
      const filter = (field: string, op: string, value?: unknown) => ({
        filters: [{ field, op, value }],
      });
      for (const [query, message] of [
        [filter("lastName", "==", "Muster"), "hidden"],
        [filter("email", "not_empty"), "hidden"],
        [filter("permissions.laser.source", "==", "admin"), "part of a list"],
        [{ sort: { field: "lastName" } }, "hidden"],
        [{ sort: { field: "activeMembership" } }, "single shown value"],
        [filter("id", "==", "member1"), "handle"],
        [filter("userType", "==", "Erika"), "one of"],
        [filter("created", ">", "gestern"), "wrong type"],
        [{ fields: ["../tokens"] }, "unknown field"],
        [{ fields: ["savedPersons"] }, "unknown field"],
        [{ fields: ["permissions.source"] }, "part of a list"],
        [filter("savedPersons", "not_empty"), "unknown"],
        [filter("_synthetic", "not_empty"), "unknown"],
      ] as [Args, string][]) {
        const result = await call("query_data", { collection: "users", ...query });
        expect(result.isError, message).to.equal(true);
        expect(result.text).to.contain(message);
      }
      for (const collection of [
        "audit_log",
        "loginCodes",
        "people",
        "items",
        "mcpSessions",
        "constructor",
      ]) {
        expect((await call("query_data", { collection })).isError, collection).to.equal(true);
      }
    });

    it("says when rows are cut off, and reads no more than it needs", async () => {
      for (let i = 0; i < 6; i++) await bill(`b${i}`, "member1", 42000000 + i * 10, { amount: i });
      const cut = await call("query_data", { collection: "bills", limit: 5 });
      expect(cut.data.rows).to.have.length(5);
      expect(cut.data.notice).to.match(/^CUT OFF/);
      const whole = await call("query_data", { collection: "bills", limit: 6 });
      expect(whole.data).not.to.have.property("notice");

      const session = (await openOwnSession("admin1", cut.data.session))!;
      const spec: QuerySpec = {
        collection: "bills",
        filters: [{ field: "amount", op: ">=", value: 5 }],
        sort: { field: "created" },
      };
      // One match, but it is only found by reading past the limit.
      const capped = await runQuery(prepareQuery(spec, session.codec), {
        readLimit: 3,
        withoutIndex: true,
      });
      expect(capped.incomplete).to.equal(true);
      expect(capped.docs.length).to.be.lessThan(2);
    });

    it("answers the same without a composite index", async () => {
      for (let i = 0; i < 8; i++) {
        await bill(`b${i}`, i % 2 ? "member1" : "member2", 42000000 + i * 10, {
          amount: i,
          created: daysAgo(i * 10 + 1),
          paidAt: i === 3 ? daysAgo(1) : null,
        });
      }
      const { data } = await call("query_data", { collection: "users" });
      const { codec } = (await openOwnSession("admin1", data.session))!;
      const erika = codec.record("users/member1")!;
      const specs: QuerySpec[] = [
        {
          collection: "bills",
          filters: [
            { field: "userId", op: "==", value: erika },
            { field: "_synthetic.status", op: "==", value: "overdue" },
          ],
          sort: { field: "created", direction: "desc" },
        },
        {
          collection: "bills",
          filters: [
            { field: "paymentMethod", op: "==", value: "rechnung" },
            { field: "amount", op: ">", value: 2 },
          ],
          sort: { field: "created" },
          limit: 3,
        },
        {
          collection: "bills",
          filters: [{ field: "_synthetic.status", op: "==", value: "open" }],
          sort: { field: "amount", direction: "desc" },
        },
      ];
      for (const spec of specs) {
        const ids = async (withoutIndex: boolean) =>
          (await runQuery(prepareQuery(spec, codec), { withoutIndex })).docs.map((d) => d.id);
        const expected = await ids(false);
        expect(expected).not.to.have.length(0);
        expect(await ids(true)).to.deep.equal(expected);
      }
    });
  });

  describe("search_catalog", () => {
    beforeEach(async () => {
      const item = (id: string, data: Args) =>
        db.doc(`catalog/${id}`).set({
          code: "3000",
          workshops: ["holz"],
          category: ["Holzplatten"],
          active: true,
          userCanAdd: true,
          variants: [
            { id: "default", pricingModel: "area", unitPrice: { default: 20, member: 16 } },
          ],
          ...data,
        });
      await item("i1", { name: "Sperrholz Pappel 3mm", category: ["Holzplatten", "Sperrholz"] });
      await item("i2", { name: "Ahorn 30mm" });
      await item("i3", { name: "Sperrholz alt", active: false });
      await item("i4", { name: "Stahl", workshops: ["metall"], category: ["Bleche"] });
    });

    it("finds items by words, workshop and category", async () => {
      const names = async (args: Args) =>
        records(await call("search_catalog", args))
          .map((r) => r.name)
          .sort();
      expect(await names({ text: "pappel SPERR" })).to.deep.equal(["Sperrholz Pappel 3mm"]);
      expect(await names({ workshop: "holz" })).to.deep.equal([
        "Ahorn 30mm",
        "Sperrholz Pappel 3mm",
      ]);
      expect(await names({ category: "Sperrholz", workshop: "holz" })).to.have.length(1);
      expect(await names({ include_inactive: true })).to.have.length(4);
      const [found] = records(await call("search_catalog", { text: "ahorn" }));
      expect(found.variants).to.deep.equal([
        { id: "default", pricingModel: "area", unitPrice: { default: 20, member: 16 } },
      ]);
    });
  });

  describe("overdue_bills", () => {
    it("uses the shared rule and adds up", async () => {
      await bill("old", "member1", 42000010, { created: daysAgo(60), amount: 10.1 });
      await bill("older", "member2", 42000020, { created: daysAgo(90), amount: 20.2 });
      await bill("young", "member1", 42000030, { created: daysAgo(29) });
      await bill("paid", "member1", 42000040, { created: daysAgo(60), paidAt: daysAgo(2) });
      await bill("void", "member1", 42000050, { created: daysAgo(60), cancelledAt: daysAgo(2) });
      await bill("beleg", "member1", 42000060, {
        created: daysAgo(60),
        paymentMethod: "monthly",
        document: "beleg",
        kind: "beleg",
      });
      const result = await call("overdue_bills");
      expect(result.data).to.include({ count: 2, total_chf: 30.3 });
      expect(result.data).not.to.have.property("notice");
      expect(
        records(result).map((r) => [r["_synthetic.number"], r["_synthetic.days_since_issue"]])
      ).to.deep.equal([
        ["RE-4200002", 90],
        ["RE-4200001", 60],
      ]);
      const after = new Date(Date.now() - 70 * DAY).toISOString().slice(0, 10);
      expect((await call("overdue_bills", { created_after: after })).data.count).to.equal(1);
    });
  });

  it("does not spend the reads for overdue bills on collected Belege", async () => {
    for (let i = 0; i < 5; i++) {
      await bill(`beleg${i}`, "member1", 42000100 + i * 10, {
        created: daysAgo(200),
        paymentMethod: "monthly",
        document: "beleg",
        kind: "beleg",
      });
    }
    await bill("owed", "member1", 42000010, { created: daysAgo(60) });
    // Belongs in: paid by paylink on the customer's word, never seen booked.
    await bill("paylink", "member1", 42000020, {
      created: daysAgo(50),
      paymentMethod: "raisenow",
      document: "beleg",
    });
    await bill("uncommitted", "member1", 42000030, { created: daysAgo(40), paymentMethod: null });
    const { data } = await call("query_data", { collection: "bills", limit: 1 });
    const { codec } = (await openOwnSession("admin1", data.session))!;
    const spec: QuerySpec = {
      collection: "bills",
      filters: [{ field: "_synthetic.status", op: "==", value: "overdue" }],
      sort: { field: "created" },
    };
    const result = await runQuery(prepareQuery(spec, codec), { all: true, readLimit: 3 });
    expect(result.docs.map((d) => d.id)).to.deep.equal(["owed", "paylink", "uncommitted"]);
    expect(result.incomplete).to.equal(false);

    // A long list of people is as much as Firestore takes in one query.
    const people = [...Array(29)].map((_, i) => codec.record(`users/nobody${i}`)!);
    const filters: QuerySpec["filters"] = [
      { field: "_synthetic.status", op: "in", value: ["open", "overdue"] },
      { field: "userId", op: "in", value: [...people, codec.record("users/member2")!] },
    ];
    const theirs = prepareQuery({ ...spec, filters }, codec);
    const none = await runQuery(theirs, { readLimit: 3 });
    expect(none).to.deep.include({ docs: [], incomplete: false });
  });

  describe("asking about a person", () => {
    const question = {
      title: "Was ist noch offen?",
      collection: "bills",
      person_field: "userId",
      filters: [{ field: "_synthetic.status", op: "in", value: ["open", "overdue"] }],
      sort: { field: "created", direction: "asc" },
      fields: ["_synthetic.number", "amount", "userId"],
    };
    const idOf = (link: string) => link.split("/").pop()!;
    const fill = (queryId: string, userId: string, uid = "admin1") =>
      mcpQueryHandlers.mcpFillQuery(page(uid, { queryId, userId }));

    beforeEach(async () => {
      await bill("billA", "member1", 42000010, { amount: 12.5, created: daysAgo(50) });
      await bill("billB", "member1", 42000020, { amount: 7 });
      await bill("billC", "member2", 42000030, { amount: 99 });
    });

    it("opens the page during the call and returns the result with handles", async () => {
      let shown: McpQueryPage | undefined;
      const client = await connect(async (link) => {
        expect(link).to.match(new RegExp(`^${ORIGIN}/queries/[A-Za-z0-9]+$`));
        const open = await mcpQueryHandlers.mcpGetQuery(page("admin1", { queryId: idOf(link) }));
        expect(open).to.include({ title: question.title });
        expect(open.result).to.equal(null);
        expect(open.description).to.equal(
          "Rechnungen: Person ist die gewählte Person; Status ist eines von offen, überfällig. " +
            "Angezeigt: Nummer, Betrag, Person. Höchstens 50 Zeilen."
        );
        shown = await fill(idOf(link), "member1");
        return "accept";
      });
      const result = await call("ask_for_person", question, client);
      expect(result.isError).to.equal(false);
      expect(records(result).map((r) => [r["_synthetic.number"], r.amount])).to.deep.equal([
        ["RE-4200001", 12.5],
        ["RE-4200002", 7],
      ]);
      expect(records(result)[0].userId).to.equal(result.data.person);
      expect(result.text).not.to.match(/Erika|Muster|member1/);

      expect(shown!.result!.filledWith).to.equal("Erika Muster");
      expect(shown!.result!.filledWithEmail).to.contain("@");
      // The record's own column is left out: it would repeat the number.
      expect(cells(shown!)).to.deep.equal([
        ["RE-4200001", "12.50", "Erika Muster"],
        ["RE-4200002", "7.00", "Erika Muster"],
      ]);
      expect(shown!.result!.table.rows[0][2]).to.deep.equal([{ text: "Erika Muster", real: true }]);
      expect(shown!.result!.table.columns[1]).to.deep.equal({ label: "Betrag", align: "right" });
    });

    it("waits when the client answers before anybody was picked, and doesn't ask again", async () => {
      let asked = 0;
      const client = await connect(async () => {
        asked++;
        return "accept";
      });
      const result = await call("ask_for_person", question, client);
      expect(asked).to.equal(1);
      expect(result.isError).to.equal(false);
      expect(result.data.status).to.equal("waiting");
      await fill(result.data.query, "member1");
      const { data } = await call("get_person_query", { query: result.data.query });
      expect(data.rows).to.have.length(2);
    });

    it("returns the link when the person declined or nobody answered", async () => {
      for (const action of ["decline", "cancel"] as const) {
        const client = await connect(async () => action);
        const { data, isError } = await call("ask_for_person", question, client);
        expect(isError).to.equal(false);
        expect(data.status).to.equal("not_answered");
        expect(data.link).to.equal(`${ORIGIN}/queries/${data.query}`);
      }
    });

    for (const mode of [{ pin: "2026-07-28" }, "legacy"] as const) {
      it(`gives a plain link where links can't be opened (${JSON.stringify(mode)})`, async () => {
        const client = await connect(undefined, mode);
        const asked = await call("ask_for_person", question, client);
        expect(asked.data.status).to.equal("waiting");
        const query = asked.data.query;
        const open = await call("get_person_query", { query }, client);
        expect(open.data.status).to.equal("waiting");
        await fill(query, "member2");
        const done = await call("get_person_query", { query }, client);
        expect(records(done).map((r) => r.amount)).to.deep.equal([99]);
        expect(done.data.session).to.equal(asked.data.session);
        // A wrong pick can be corrected.
        await fill(query, "member1");
        expect((await call("get_person_query", { query }, client)).data.rows).to.have.length(2);
      });
    }

    it("shows and fills in a query for nobody but the account that started it", async () => {
      const { query } = (await call("ask_for_person", question)).data;
      expect(
        await refusal(mcpQueryHandlers.mcpGetQuery(page("admin2", { queryId: query })))
      ).to.equal("expired");
      expect(await refusal(fill(query, "member1", "admin2"))).to.equal("expired");
      expect(await refusal(fill(query, "member1", "member1"))).to.equal("permission-denied");
      expect((await mcpCollections(db).queries.doc(query).get()).data()!.filledWith).to.equal(null);
      expect(await refusal(fill(query, "nobody"))).to.equal("not-found");
      expect(await refusal(fill(query, "a/b"))).to.equal("invalid-argument");
      expect(await refusal(fill("../users/x", "member1"))).to.equal("expired");

      await fill(query, "member1");
      principal = await grant("admin2", "grant2");
      const other = await call("get_person_query", { query });
      expect(other.isError).to.equal(true);
      expect(other.text).to.contain("does not exist or has ended");
    });

    it("ends with its session and with the connection", async () => {
      const { query, session } = (await call("ask_for_person", question)).data;
      await mcpCollections(db)
        .sessions.doc(session)
        .update({ expiresAt: daysAgo(1) });
      expect(await refusal(fill(query, "member1"))).to.equal("expired");
      expect((await call("get_person_query", { query })).isError).to.equal(true);
    });

    it("takes a field that holds the plain uid", async () => {
      await db.doc("bills/billC").update({ cancelledBy: "member1" });
      const { query } = (
        await call("ask_for_person", {
          title: "Wer hat storniert?",
          collection: "bills",
          person_field: "cancelledBy",
        })
      ).data;
      await fill(query, "member1");
      expect((await call("get_person_query", { query })).data.rows).to.have.length(1);
    });

    it("says so when a deploy has changed the fields", async () => {
      const { query } = (await call("ask_for_person", question)).data;
      const definition = { personField: "id", query: { collection: "people" } };
      await mcpCollections(db)
        .queries.doc(query)
        .update({ definition: JSON.stringify(definition) });
      let code: unknown;
      await mcpQueryHandlers
        .mcpGetQuery(page("admin1", { queryId: query }))
        .catch((err) => (code = err.code));
      expect(code).to.equal("failed-precondition");
    });

    it("wants a field that points at a person", async () => {
      for (const person_field of ["amount", "checkouts", "email", "constructor"]) {
        const result = await call("ask_for_person", { ...question, person_field });
        expect(result.isError, person_field).to.equal(true);
      }
      expect((await mcpCollections(db).queries.get()).size).to.equal(0);
      const own = await call("ask_for_person", {
        title: "Tarif?",
        collection: "users",
        person_field: "id",
        filters: [{ field: "created", op: ">", value: "2020-01-01" }],
        sort: { field: "created" },
      });
      await fill(own.data.query, "member1");
      expect((await call("get_person_query", { query: own.data.query })).data.rows).to.have.length(
        1
      );
    });
  });

  describe("pages", () => {
    const get = (pageId: string, uid = "admin1") =>
      mcpQueryHandlers.mcpGetPage(page(uid, { pageId }));
    const send = (pageId: string, handles: unknown, uid = "admin1") =>
      mcpQueryHandlers.mcpSendSelection(page(uid, { pageId, handles: handles as string[] }));
    const save = (session: string, args: Args = {}) =>
      call("save_page", { session, title: "Offen", html: "<p>x</p>", data: {}, ...args });
    /** A session, and a handle of each person by their uid. */
    async function start() {
      const { data } = await call("query_data", { collection: "users" });
      const { codec } = (await openOwnSession(principal.uid, data.session))!;
      return {
        session: data.session as string,
        handleOf: (path: string) => codec.record(path)!,
      };
    }
    /** What a page asks for to list the overdue bills. */
    const OVERDUE = {
      collection: "bills",
      filters: [{ field: "_synthetic.status", op: "==", value: "overdue" }],
      sort: { field: "created" },
      fields: ["_synthetic.number", "amount", "created", "userId", "_synthetic.days_since_issue"],
    };
    const asObjects = (table: McpPage["data"][string]) =>
      table.rows.map((row) => Object.fromEntries(row.map((c, i) => [table.columns[i].name, c])));

    it("fills in current data with real values and says what it read", async () => {
      await bill("old", "member1", 42000010, { created: daysAgo(60), amount: 10.5 });
      await bill("paid", "member2", 42000020, {
        paidAt: Timestamp.fromDate(new Date("2026-03-31T12:00:00+02:00")),
        paidVia: "ebanking",
        cancellationReason: "Doppelt erfasst",
      });
      await person("member1").update({
        phone: "+41790000000",
        billingAddress: { street: "Seestrasse 1", city: "Wädenswil" },
      });
      const { session, handleOf } = await start();
      const erika = handleOf("users/member1");
      const html = `<h1>Für ${erika}</h1><script>oww.data</script>`;
      const saved = await save(session, {
        title: `Offen: ${erika}`,
        html,
        data: {
          overdue: { ...OVERDUE, limit: MAX_ROWS },
          paid: {
            collection: "bills",
            filters: [{ field: "_synthetic.status", op: "==", value: "paid" }],
            fields: [
              "_synthetic.status",
              "amount",
              "paidAt",
              "userId",
              "cancellationReason",
              "cancelledAt",
            ],
          },
          person: {
            collection: "users",
            filters: [{ field: "id", op: "==", value: erika }],
            fields: ["lastName", "phone", "billingAddress", "roles"],
          },
        },
      });
      expect(saved.isError, saved.text).to.equal(false);
      expect(saved.data).to.have.all.keys(
        "session",
        "page",
        "link",
        "selectable",
        "expires",
        "next"
      );
      expect(saved.data.link).to.equal(`${ORIGIN}/pages/${saved.data.page}`);

      // Read on opening, so later changes count.
      await person("member1").update({ lastName: "Neu" });
      const before = Date.now();
      const shown = await get(saved.data.page);
      expect(shown).to.include({ pageId: saved.data.page, html, canSelect: true });
      expect(shown.title).to.deep.equal([{ text: "Offen: " }, { text: "Erika Neu", real: true }]);
      expect(shown.labels).to.deep.equal({ [erika]: "Erika Neu" });
      expect(shown.readAtMs).to.be.within(before, Date.now());
      expect(shown.expiresAtMs).to.be.greaterThan(before);

      const { overdue, paid, person: people } = shown.data;
      expect(overdue.truncated).to.equal(false);
      expect(overdue.columns).to.deep.equal([
        { name: "id", label: "Eintrag", type: "record" },
        { name: "_synthetic.number", label: "Nummer", type: "text" },
        { name: "amount", label: "Betrag", type: "number" },
        { name: "created", label: "Datum", type: "date" },
        { name: "userId", label: "Person", type: "record" },
        { name: "_synthetic.days_since_issue", label: "Tage seit Rechnung", type: "number" },
      ]);
      const [bill1] = asObjects(overdue);
      expect(bill1).to.deep.include({
        id: { label: "RE-4200001", handle: handleOf("bills/old") },
        amount: 10.5,
        userId: { label: "Erika Neu", handle: erika },
        "_synthetic.days_since_issue": 60,
      });
      const [bill2] = asObjects(paid);
      expect(bill2).to.deep.include({
        "_synthetic.status": "paid",
        paidAt: "2026-03-31T12:00:00+02:00",
        cancellationReason: "Doppelt erfasst",
        cancelledAt: null,
      });
      expect(paid.columns[1].values).to.include({ paid: "bezahlt" });
      expect(paid.columns[5].type).to.equal("hidden");
      const [one] = asObjects(people);
      expect(one).to.deep.include({ lastName: "Neu", phone: "+41790000000", roles: null });
      expect(one.billingAddress).to.deep.equal({ street: "Seestrasse 1", city: "Wädenswil" });

      expect(shown.sources).to.deep.equal([
        "Rechnungen: Status ist überfällig. Angezeigt: Nummer, Betrag, Datum, Person, " +
          "Tage seit Rechnung. Höchstens 200 Zeilen.",
        "Rechnungen: Status ist bezahlt. Angezeigt: Status, Betrag, Bezahlt am, Person, " +
          "Stornogrund, Storniert am. Höchstens 50 Zeilen.",
        "Personen: Eintrag ist «Erika Neu». Angezeigt: Nachname, Telefon, Rechnungsadresse, Rollen. " +
          "Höchstens 50 Zeilen.",
      ]);
    });

    it("keeps nested parts and marks what was cut off", async () => {
      for (const id of ["a", "b"]) {
        await db.doc(`checkouts/${id}`).set({
          userId: person("member1"),
          status: "closed",
          created: daysAgo(1),
          workshopsVisited: ["holz"],
          summary: { totalPrice: 8 },
          persons: [{ name: "Gast Muster", userType: "erwachsen", userRef: person("member1") }],
        });
      }
      const { session, handleOf } = await start();
      const visits = {
        collection: "checkouts",
        fields: ["summary", "workshopsVisited", "persons"],
      };
      // No limit of its own: ours cuts it off.
      for (let i = 0; i < DEFAULT_ROWS; i++) {
        await db.doc(`checkouts/more${i}`).set({ status: "closed", created: daysAgo(2) });
      }
      const chosen = { ...visits, limit: 1 };
      const most = { ...visits, limit: MAX_ROWS };
      const lines = { collection: "checkouts/items", parent: handleOf("checkouts/a") };
      const saved = await save(session, { data: { visits, lines, chosen, most } });
      const { data, sources } = await get(saved.data.page);
      expect(data.visits.truncated).to.equal(true);
      expect(data.chosen.rows).to.have.length(1);
      expect(data.chosen.truncated).to.equal(false);
      expect(data.most.truncated).to.equal(false);
      expect(data.visits.columns.map((c) => c.type)).to.deep.equal([
        "record",
        "object",
        "list",
        "list",
      ]);
      expect(asObjects(data.visits)[0]).to.deep.include({
        summary: { totalPrice: 8 },
        workshopsVisited: ["holz"],
        persons: [
          {
            name: "Gast Muster",
            userType: "erwachsen",
            userRef: { label: "Erika Muster", handle: handleOf("users/member1") },
          },
        ],
      });
      expect(data.lines.rows).to.deep.equal([]);
      expect(sources[1]).to.match(/^Positionen: Gehört zu «Besuch vom \d/);
    });

    it("runs with the viewer's rights, and shows nothing without any", async () => {
      await bill("old", "member1", 42000010, { created: daysAgo(60) });
      const { session, handleOf } = await start();
      const { data } = await save(session, { data: { bills: OVERDUE } });
      const other = await get(data.page, "admin2");
      expect(other.canSelect).to.equal(false);
      expect(other.data.bills.rows).to.have.length(1);
      expect(await refusal(send(data.page, [handleOf("users/member1")], "admin2"))).to.equal(
        "permission-denied"
      );

      expect(await refusal(get(data.page, "member1"))).to.equal("permission-denied");
      await person("admin1").update({ roles: [] });
      expect(await refusal(get(data.page))).to.equal("permission-denied");
      expect(await refusal(send(data.page, []))).to.equal("permission-denied");
      expect(await refusal(get("../users/x", "admin2"))).to.equal("expired");
    });

    it("ends with its session and with the connection", async () => {
      const { session } = await start();
      const pageId = (await save(session)).data.page;
      const ended = async () => {
        expect(await refusal(get(pageId))).to.equal("expired");
        expect(await refusal(send(pageId, []))).to.equal("expired");
        const selection = await call("get_selection", { page: pageId });
        expect(selection.isError).to.equal(true);
        expect(selection.text).to.contain("does not exist or has ended");
      };
      expect(await refusal(get(pageId))).to.equal("allowed");

      const ref = mcpCollections(db).sessions.doc(session);
      const { expiresAt } = (await ref.get()).data()!;
      await ref.update({ expiresAt: daysAgo(1) });
      await ended();
      expect((await save(session)).text).to.contain("has ended");
      await ref.update({ expiresAt });

      const grantRef = mcpCollections(db).grants.doc("grant1");
      await grantRef.update({ revokedAt: Timestamp.now() });
      await ended();
      await revokeGrant(db, grantRef);
      await ended();
      expect((await mcpCollections(db).pages.get()).size).to.equal(0);
    });

    it("hands the selection to the account that saved the page, and to no other", async () => {
      const { session, handleOf } = await start();
      const pageId = (await save(session)).data.page;
      const selection = async () => (await call("get_selection", { page: pageId })).data;
      expect(await selection()).to.deep.equal({ status: "waiting" });

      const [erika, hans] = [handleOf("users/member1"), handleOf("users/member2")];
      // In our order: one chosen by the page's script could spell a name.
      const sorted = [erika, hans].sort();
      for (const sent of [[...sorted, sorted[0]], [...sorted].reverse()]) {
        await send(pageId, sent);
        expect(await selection()).to.deep.equal({ handles: sorted });
      }
      await send(pageId, [hans]);
      expect(await selection()).to.deep.equal({ handles: [hans] });

      // They are of use in the session they come from.
      const found = await call("query_data", {
        collection: "users",
        session,
        filters: [{ field: "id", op: "in", value: [hans] }],
      });
      expect(found.data.rows).to.have.length(1);

      principal = await grant("admin2", "grant2");
      expect((await call("get_selection", { page: pageId })).text).to.contain("does not exist");
    });

    it("takes no text, invented or foreign handle in a selection", async () => {
      const { session, handleOf } = await start();
      const foreign = await start();
      const pageId = (await save(session)).data.page;
      const erika = handleOf("users/member1");
      const { data } = await call("query_data", {
        collection: "users",
        session,
        fields: ["lastName"],
      });
      const [hidden] = records({ data } as Result).map((r) => r.lastName);
      expect(hidden).to.match(/^hidden_/);
      await send(pageId, [erika]);
      for (const handles of [
        [erika, "Erika Muster"],
        [`users/${"A".repeat(59)}`],
        [hidden],
        [`${erika}x`],
        [foreign.handleOf("users/member1")],
        [erika.replace("users/", "bills/")],
        [{ label: "Erika" }],
        Array(501).fill(erika),
        erika,
        undefined,
      ]) {
        expect(await refusal(send(pageId, handles))).to.equal("invalid-argument");
      }
      expect((await call("get_selection", { page: pageId })).data).to.deep.equal({
        handles: [erika],
      });
    });

    it("refuses what would not work once opened", async () => {
      const { session } = await start();
      const foreign = await start();
      const bills = { collection: "bills" };
      for (const [args, message] of [
        [{ html: "ü".repeat(256 * 1024 + 1) }, "at most 512 KB"],
        [{ html: `<p>users/${"A".repeat(59)}</p>` }, "did not issue"],
        [{ title: foreign.handleOf("users/member1") }, "did not issue"],
        [{ data: { a: { ...bills, filters: [{ field: "email", op: "empty" }] } } }, "hidden"],
        [{ data: { a: { ...bills, fields: ["amuont"] } } }, "unknown field"],
        [{ data: { a: { ...bills, filter: [] } } }, "filter"],
        [{ data: { "a b": bills } }, ""],
        [{ data: { a: { collection: "audit_log" } } }, ""],
        [{ data: { a: { collection: "overdue_bills" } } }, ""],
        [
          { data: Object.fromEntries([...Array(11)].map((_, i) => [`q${i}`, bills])) },
          "at most 10 queries",
        ],
      ] as [Args, string][]) {
        const result = await save(session, args);
        expect(result.isError, message).to.equal(true);
        expect(result.text).to.contain(message);
      }
      expect((await mcpCollections(db).pages.get()).size).to.equal(0);
      const largest = await save(session, { html: "x".repeat(512 * 1024) });
      expect(largest.isError, largest.text).to.equal(false);
    });

    it("shows no part of the page if a query fails", async () => {
      const { session } = await start();
      const people = { collection: "users" };
      const { data } = await save(session, { data: { people, bills: { collection: "bills" } } });
      // As after a deploy that hides a field a stored query filters by.
      const queries = {
        people,
        bills: { collection: "bills", filters: [{ field: "email", op: "empty" }] },
      };
      await mcpCollections(db)
        .pages.doc(data.page)
        .update({ queries: JSON.stringify(queries) });
      expect(await refusal(get(data.page))).to.equal("failed-precondition");
    });
  });

  // The promise of the whole design: no hidden value, no document id.
  describe("leaks", () => {
    const MARK = "GeheimXq7";
    /** Every value here must stay hidden, whatever shape it comes in. */
    const secrets = (where: string): Args => ({
      firstName: `${MARK}Vor${where}`,
      lastName: `${MARK}Nach${where}`,
      name2: `${MARK}Name${where}`,
      email: `${MARK}@${where}.example`,
      phone: `+41${MARK}`,
      notes: `${MARK} Notiz`,
      message: `${MARK} Text`,
      reporterName: MARK,
      cancellationReason: `Wegen ${MARK}`,
      cancelledBy: `${MARK}uid`,
      modifiedBy: `${MARK}uid`,
      billingAddress: { company: MARK, street: MARK, zip: MARK, city: MARK, future: MARK },
      savedPersons: MARK,
      firebaseUid: MARK,
      // Unknown fields, in every nesting, with keys that are data themselves.
      futureText: MARK,
      futureNumber: 77345512,
      futureList: [MARK, { deep: MARK }, 77345512],
      futureMap: { [`${MARK}Key`]: { [`${MARK}Inner`]: MARK } },
      futureDate: Timestamp.fromMillis(Date.UTC(1931, 3, 5)),
      futureRef: db.doc(`tokens/${MARK}Token`),
      futureRefs: [db.doc(`tokens/${MARK}Token`), db.doc(`users/${MARK}User`)],
    });
    const id = (kind: string) => `${MARK}Id${kind}`;

    async function seed(): Promise<void> {
      const user = db.doc(`users/${id("Person")}`);
      const at = daysAgo(50);
      // Approved fields hold a wrong type or an unknown value on purpose.
      const docs: Record<string, Args> = {
        [user.path]: {
          ...secrets("p"),
          created: at,
          userType: MARK,
          roles: [MARK, "admin"],
          usageGroups: { [MARK]: MARK },
          activeMembership: db.doc(`memberships/${id("Member")}`),
          permissions: {
            [id("Perm")]: {
              permission: db.doc(`permission/${id("Perm")}`),
              source: MARK,
              grantedAt: at,
              grantedBy: user,
              course: { offerId: MARK },
              [`${MARK}x`.toLowerCase().replace("geheimxq7", "extra")]: MARK,
            },
          },
        },
        [`memberships/${id("Member")}`]: {
          ...secrets("m"),
          type: "single",
          status: MARK,
          validUntil: at,
          ownerUserId: user,
          members: [user, MARK],
          created: at,
        },
        [`bills/${id("Bill")}`]: {
          ...secrets("b"),
          userId: user,
          checkouts: [db.doc(`checkouts/${id("Visit")}`)],
          referenceNumber: 42000010,
          amount: 5,
          created: at,
          paidAt: null,
          paidVia: MARK,
          source: MARK,
          paymentMethod: "rechnung",
          document: "rechnung",
          storagePath: `invoices/${id("Bill")}.pdf`,
          walleeReceiptText: MARK,
        },
        [`checkouts/${id("Visit")}`]: {
          ...secrets("c"),
          userId: user,
          status: "closed",
          created: at,
          usageType: MARK,
          workshopsVisited: ["holz", MARK],
          summary: { totalPrice: MARK, tip: 1, future: MARK },
          persons: [
            {
              name: MARK,
              email: MARK,
              userType: MARK,
              userRef: user,
              billingAddress: { city: MARK },
            },
          ],
          terminalAttempts: { 1: { items: { [id("Line")]: { description: MARK } } } },
          paymentMethod: MARK,
        },
        [`checkouts/${id("Visit")}/items/${id("Line")}`]: {
          ...secrets("i"),
          description: MARK,
          workshop: MARK,
          quantity: 1,
          catalogId: db.doc(`catalog/${id("Item")}`),
          tokenId: MARK,
        },
        [`usage_machine/${id("Usage")}`]: {
          ...secrets("u"),
          userId: user,
          machine: db.doc(`machine/${id("Machine")}`),
          authenticationId: db.doc(`authentications/${id("Auth")}`),
          startTime: at,
          endTime: at,
          endReason: JSON.stringify({ by: MARK }),
          notBilledReason: MARK,
          checkoutItemRef: db.doc(`checkouts/${id("Visit")}/items/${id("Line")}`),
        },
        [`machine/${id("Machine")}`]: {
          ...secrets("ma"),
          name: "Laser",
          workshop: MARK,
          requiredPermission: [db.doc(`permission/${id("Perm")}`)],
          maco: db.doc(`maco/${id("Maco")}`),
          control: { type: "gateway_sensing", host: MARK },
          blocked: { kind: "problem", note: MARK, byName: MARK, at },
        },
        [`machine_reports/${id("Report")}`]: {
          ...secrets("r"),
          machine: db.doc(`machine/${id("Machine")}`),
          userId: user,
          status: "open",
          created: at,
        },
        [`permission/${id("Perm")}`]: { ...secrets("pe"), name: "Laser" },
        [`catalog/${id("Item")}`]: {
          ...secrets("k"),
          code: "3000",
          name: "Ahorn",
          workshops: ["holz"],
          category: ["Holz"],
          active: true,
          variants: [{ id: "default", unitPrice: { default: 1, future: MARK }, future: MARK }],
        },
        [`price_lists/${id("List")}`]: {
          ...secrets("l"),
          name: "Holz",
          items: [id("Item")],
          active: true,
        },
        [`greeting_rules/${id("Rule")}`]: {
          ...secrets("g"),
          name: "Samstag",
          when: { situation: MARK, weather: MARK, future: MARK },
          rank: 7,
          layout: MARK,
          illustration: id("Picture"),
          texts: [{ title: "Hoi!", line: "", future: MARK }],
          active: true,
        },
        [`greeting_illustrations/${id("Picture")}`]: { ...secrets("gi"), name: "Säge", svg: "<svg/>" },
        // Not queryable at all.
        [`tokens/${id("Token")}`]: { userId: user, label: MARK },
        [`audit_log/${id("Log")}`]: { collection: "users", docId: user.id, after: secrets("a") },
      };
      for (const [path, data] of Object.entries(docs)) await db.doc(path).set(data);
    }

    it("shows no personal value and no document id in any result, error or log", async () => {
      await seed();
      const outputs: string[] = [];
      const logs: string[] = [];
      const streams = [process.stdout, process.stderr] as const;
      const writes = streams.map((s) => s.write);
      streams.forEach((s, i) => {
        s.write = ((chunk: unknown, ...rest: never[]) => {
          logs.push(String(chunk));
          return (writes[i] as (...a: unknown[]) => boolean).call(s, chunk, ...rest);
        }) as typeof s.write;
      });
      try {
        const run = async (name: string, args: Args = {}) => {
          const result = await call(name, args);
          outputs.push(result.text);
          return result;
        };
        const first = await run("query_data", { collection: "checkouts", fields: ["*"] });
        const { session } = first.data;
        const parent = records(first)[0].id;

        await run("describe_data");
        await run("overdue_bills", { session });
        await run("search_catalog", { session, text: "ahorn", fields: ["*"] });
        for (const collection of COLLECTION_NAMES) {
          const base = {
            collection,
            session,
            ...(collection === "checkouts/items" ? { parent } : {}),
          };
          const fields = Object.keys(COLLECTIONS[collection].fields);
          const all = await run("query_data", { ...base, fields: ["*"] });
          expect(all.isError, collection).to.equal(false);
          expect(all.data.rows, collection).not.to.have.length(0);
          // Not even that there is such a field.
          expect(all.text).not.to.match(/future|savedPersons|firebaseUid/);

          await run("query_data", base);
          expect((await run("query_data", { ...base, fields })).isError).to.equal(false);
          for (const field of ["futureText", "futureMap.x", "billingAddress.future"]) {
            expect((await run("query_data", { ...base, fields: [field] })).isError).to.equal(true);
          }
          for (const field of [...fields, "_synthetic.number", "id", "futureText", `x${MARK}`]) {
            const value = field === `x${MARK}` ? "x" : id("Person");
            await run("query_data", { ...base, filters: [{ field, op: "==", value }] });
            await run("query_data", { ...base, sort: { field } });
          }
        }

        const question = { session, title: "Wer?", collection: "bills", person_field: "userId" };
        const asked = await run("ask_for_person", question);
        const { query } = asked.data;
        await run("get_person_query", { query });
        const filled = await mcpQueryHandlers.mcpFillQuery(
          page("admin1", { queryId: query, userId: id("Person") })
        );
        expect(filled.result!.filledWith).to.contain(MARK);
        const answered = await run("get_person_query", { query });
        expect(answered.data.rows).to.have.length(1);

        const client = await connect(async () => "accept");
        outputs.push((await call("ask_for_person", { ...question, fields: ["*"] }, client)).text);

        const text = records(first)
          .flatMap((row) => Object.values(row))
          .filter((v) => typeof v === "string")
          .join(" ");
        const everything = { fields: ["*"] };
        const saved = await run("save_page", {
          session,
          title: "t",
          html: `<p>${text}</p>`,
          data: {
            bills: { collection: "bills", ...everything },
            people: { collection: "users", ...everything },
            visits: { collection: "checkouts", ...everything },
            lines: { collection: "checkouts/items", parent, ...everything },
          },
        });
        const { page: pageId } = saved.data;
        await run("get_selection", { page: pageId });
        const shown = await mcpQueryHandlers.mcpGetPage(page("admin1", { pageId }));
        // The page has it all; what comes back from it has not.
        expect(JSON.stringify(shown.labels)).to.contain(MARK);
        for (const table of Object.values(shown.data)) {
          expect(JSON.stringify(table)).to.contain(MARK);
        }
        const select = (handles: string[]) =>
          mcpQueryHandlers.mcpSendSelection(page("admin1", { pageId, handles }));
        const handles = Object.keys(shown.labels).filter((l) => !l.startsWith("hidden_"));
        await select(handles);
        const selected = await run("get_selection", { page: pageId });
        expect(selected.data.handles).to.have.length(handles.length);
        expect(await refusal(select([id("Person")]))).to.equal("invalid-argument");
        expect(await refusal(select(Object.values(shown.labels)))).to.equal("invalid-argument");
        await run("get_selection", { page: id("Person") });
        await run("save_page", {
          session,
          title: "t",
          html: `users/${id("Person")}${id("Person")}`,
          data: {},
        });
        for (const query of [
          { collection: "bills", fields: [`x${MARK}`] },
          { collection: "bills", filters: [{ field: "userId", op: "==", value: id("Person") }] },
        ]) {
          await run("save_page", { session, title: "t", html: "x", data: { bills: query } });
        }
        await run("get_person_query", { query: id("Person") });
        await run("query_data", { collection: "audit_log", session });
        await run("query_data", { collection: "bills", session: id("Person") });
      } finally {
        streams.forEach((s, i) => (s.write = writes[i]));
      }

      expect(outputs.length).to.be.greaterThan(150);
      for (const output of [...outputs, ...logs]) {
        // Any case, and also the hidden numbers and dates.
        expect(output.toLowerCase()).not.to.contain(MARK.toLowerCase());
        expect(output).not.to.match(/77345512|1931-04-0|05\.04\.1931/);
      }
    });

    it("hands on no database error", async () => {
      await seed();
      const { data } = await call("query_data", { collection: "bills" });
      // A broken key makes the server fail inside, with the record in hand.
      await mcpCollections(db).sessions.doc(data.session).update({ key: "a2V5" });
      const result = await call("query_data", { collection: "bills", session: data.session });
      expect(result.isError).to.equal(true);
      expect(result.text).to.equal("Something went wrong on the server. Trying once more is fine.");
    });
  });
});
