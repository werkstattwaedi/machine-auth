// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

process.env.FUNCTIONS_EMULATOR = "true";

import { expect } from "chai";
import * as sinon from "sinon";
import type { CallableRequest } from "firebase-functions/v2/https";
import { DEFAULT_GREETING_SETTINGS, type GreetingRule } from "@oww/shared";
import {
  setupEmulator,
  clearFirestore,
  teardownEmulator,
  getFirestore,
} from "../emulator-helper";
import {
  deleteGreetingIllustrationHandler,
  deleteGreetingRuleHandler,
  saveGreetingIllustrationHandler,
  saveGreetingRuleHandler,
  saveGreetingSettingsHandler,
} from "../../src/greetings/admin_handlers";
import {
  NO_GREETING_CONTENT,
  loadGreetingContent,
  resetGreetingContentCache,
} from "../../src/greetings/content";
import * as greetingContent from "../../src/greetings/content";
import { auditGreetingIllustrations } from "../../src/audit/audit-trigger";
import { loadGreetingMaterial } from "../../src/greetings/choose_greeting";
import {
  loadGreetingWeather,
  setGreetingWeatherSourceForTest,
} from "../../src/greetings/weather";

const RULE: GreetingRule = {
  name: "Alltag",
  when: {},
  rank: 7,
  layout: "standard",
  illustration: null,
  texts: [{ title: "Hoi {name}!", line: "Los gaht's!" }],
  active: true,
};
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240"/>';

type Handler<T> = (request: CallableRequest<unknown>) => Promise<T>;

function call<T>(handler: Handler<T>, data: unknown, token: object | null = { admin: true }) {
  const auth = token && { uid: "admin-1", token };
  return handler({ data, auth } as unknown as CallableRequest<unknown>);
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; details?: any; message: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error("expected a refusal");
}

const db = () => getFirestore();
const version = async () => (await db().doc("config/greetingsVersion").get()).get("version") ?? 0;

/** Straight into the database: what an upload may contain is svg_validate's test. */
async function seedPicture(id = "holz") {
  await db().doc(`greeting_illustrations/${id}`).set({ name: "Holz", svg: SVG, tint: "#ffde80" });
}

describe("greetings (Integration)", () => {
  before(async function () {
    this.timeout(10000);
    await setupEmulator();
  });

  after(async () => {
    setGreetingWeatherSourceForTest(null);
    await teardownEmulator();
  });

  beforeEach(async () => {
    await clearFirestore();
    resetGreetingContentCache();
    setGreetingWeatherSourceForTest(null);
  });

  describe("admin methods", () => {
    it("are for admins only", async () => {
      const handlers: Handler<unknown>[] = [
        saveGreetingRuleHandler,
        deleteGreetingRuleHandler,
        saveGreetingIllustrationHandler,
        deleteGreetingIllustrationHandler,
        saveGreetingSettingsHandler,
      ];
      for (const handler of handlers) {
        expect((await refusal(call(handler, {}, null))).code).to.equal("unauthenticated");
        for (const token of [{}, { admin: "true" }, { actsAs: "admin-1", tagCheckout: true }]) {
          expect((await refusal(call(handler, {}, token))).code).to.equal("permission-denied");
        }
      }
    });

    it("create, replace and delete a rule, each bumping the version", async () => {
      const { id } = await call(saveGreetingRuleHandler, { rule: { ...RULE, weight: 2 } });
      const ref = db().doc(`greeting_rules/${id}`);
      const created = (await ref.get()).data()!;
      expect(created).to.include({ name: "Alltag", weight: 2, modifiedBy: "admin-1" });
      expect(created.modifiedAt.toMillis()).to.be.closeTo(Date.now(), 60_000);
      expect(await version()).to.equal(1);

      await call(saveGreetingRuleHandler, { id, rule: RULE });
      // Replaced, not merged: a field taken out of a rule is gone.
      expect((await ref.get()).data()).to.not.have.property("weight");
      expect(await version()).to.equal(2);

      expect(await call(deleteGreetingRuleHandler, { id })).to.deep.equal({ id });
      expect((await ref.get()).exists).to.equal(false);
      expect(await version()).to.equal(3);
    });

    it("refuse an invalid rule in German, naming every problem", async () => {
      const error = await refusal(
        call(saveGreetingRuleHandler, { rule: { ...RULE, name: "", layout: "hologram" } })
      );
      expect(error.code).to.equal("invalid-argument");
      expect(error.message).to.equal("Name fehlt. Dieses Layout gibt es nicht");
      expect(error.details.problems.map((p: { path: string }) => p.path)).to.deep.equal([
        "name",
        "layout",
      ]);
      expect(await version()).to.equal(0);
    });

    it("refuse ids that are gone or aren't ids, without a version bump", async () => {
      const refused = async (promise: Promise<unknown>) => (await refusal(promise)).code;
      expect(await refused(call(saveGreetingRuleHandler, { id: "gone", rule: RULE }))).to.equal("not-found");
      expect(await refused(call(deleteGreetingRuleHandler, { id: "gone" }))).to.equal("not-found");
      expect(await refused(call(deleteGreetingIllustrationHandler, { id: "gone" }))).to.equal("not-found");
      expect(
        await refused(call(saveGreetingIllustrationHandler, { id: "gone", name: "Holz" }))
      ).to.equal("not-found");
      for (const id of ["../users/x", "a/b/c", "", 7]) {
        expect(await refused(call(deleteGreetingRuleHandler, { id }))).to.equal("invalid-argument");
        expect(await refused(call(saveGreetingRuleHandler, { id, rule: RULE }))).to.equal(
          "invalid-argument"
        );
      }
      expect(await version()).to.equal(0);
    });

    it("refuse a rule whose picture doesn't exist", async () => {
      const rule = { ...RULE, illustration: "holz" };
      expect((await refusal(call(saveGreetingRuleHandler, { rule }))).code).to.equal(
        "failed-precondition"
      );
      await seedPicture();
      await call(saveGreetingRuleHandler, { rule });
    });

    it("rename a picture without touching its drawing, and require one for a new picture", async () => {
      await seedPicture();
      await call(saveGreetingIllustrationHandler, { id: "holz", name: "Säge" });
      expect((await db().doc("greeting_illustrations/holz").get()).data()).to.include({
        name: "Säge",
        svg: SVG,
        tint: "#ffde80",
        modifiedBy: "admin-1",
      });
      expect((await refusal(call(saveGreetingIllustrationHandler, { name: "Neu" }))).code).to.equal(
        "invalid-argument"
      );
    });

    it("store a picture without what the drawing program noted in it", async () => {
      const svg = SVG.replace("/>", "><title>/home/mira/holz.svg</title></svg>");
      const { id } = (await call(saveGreetingIllustrationHandler, { name: "Holz", svg })) as {
        id: string;
      };
      const stored = (await db().collection("greeting_illustrations").doc(id).get()).get("svg");
      expect(stored).to.equal(SVG.replace("/>", "></svg>"));
    });

    it("refuse an upload the SVG check refuses", async () => {
      const svg = SVG.replace("/>", "><script>alert(1)</script></svg>");
      expect(
        (await refusal(call(saveGreetingIllustrationHandler, { name: "Böse", svg }))).code
      ).to.equal("invalid-argument");
      expect((await db().collection("greeting_illustrations").get()).empty).to.equal(true);
    });

    it("delete a picture only once no rule uses it, not even an inactive one", async () => {
      await seedPicture();
      const { id } = await call(saveGreetingRuleHandler, {
        rule: { ...RULE, illustration: "holz", active: false },
      });
      const error = await refusal(call(deleteGreetingIllustrationHandler, { id: "holz" }));
      expect(error.code).to.equal("failed-precondition");
      expect(error.details).to.deep.equal({ rules: ["Alltag"] });

      await call(deleteGreetingRuleHandler, { id });
      await call(deleteGreetingIllustrationHandler, { id: "holz" });
      expect((await db().doc("greeting_illustrations/holz").get()).exists).to.equal(false);
    });

    it("never leave a rule with a picture deleted at the same moment", async function () {
      this.timeout(60_000);
      for (let round = 0; round < 2; round++) {
        await clearFirestore();
        await seedPicture();
        const outcomes = await Promise.allSettled([
          call(saveGreetingRuleHandler, { rule: { ...RULE, illustration: "holz" } }),
          call(deleteGreetingIllustrationHandler, { id: "holz" }),
        ]);
        expect(outcomes.filter((o) => o.status === "fulfilled")).to.have.length(1);
        const picture = await db().doc("greeting_illustrations/holz").get();
        const rules = await db().collection("greeting_rules").get();
        expect(rules.empty).to.equal(!picture.exists);
        expect(await version()).to.equal(1);
      }
    });

    it("log who deleted, which the audit entry can't tell", async () => {
      // The logger's own functions can't be stubbed.
      const written = sinon.stub(process.stdout, "write").returns(true);
      try {
        await seedPicture();
        const { id } = await call(saveGreetingRuleHandler, { rule: RULE });
        await call(deleteGreetingRuleHandler, { id });
        await call(deleteGreetingIllustrationHandler, { id: "holz" });
        const entries = written.args
          .map(([line]) => String(line))
          .filter((line) => line.includes("greeting content deleted"))
          .map((line) => JSON.parse(line));
        expect(entries).to.have.length(2);
        expect(entries[0]).to.include({ collection: "greeting_rules", id, uid: "admin-1" });
        expect(entries[1]).to.include({
          collection: "greeting_illustrations",
          id: "holz",
          uid: "admin-1",
        });
      } finally {
        written.restore();
      }
    });

    it("take no more than 500 rules and 200 pictures, but still changes", async function () {
      this.timeout(30_000);
      const fill = async (collection: string, count: number, data: object) => {
        const batch = db().batch();
        for (let i = 0; i < count; i++) batch.set(db().doc(`${collection}/d${i}`), data);
        await batch.commit();
      };
      await fill("greeting_rules", 499, RULE);
      await call(saveGreetingRuleHandler, { rule: RULE });
      const rule = await refusal(call(saveGreetingRuleHandler, { rule: RULE }));
      expect(rule.code).to.equal("failed-precondition");
      expect(rule.message).to.contain("500 Grüsse");
      await call(saveGreetingRuleHandler, { id: "d0", rule: RULE });

      const svg = SVG.replace("/>", '><path d="M0 0H9"/></svg>');
      await fill("greeting_illustrations", 199, { name: "Holz", svg, tint: "#ffde80" });
      await call(saveGreetingIllustrationHandler, { name: "Neu", svg });
      const picture = await refusal(call(saveGreetingIllustrationHandler, { name: "Neu", svg }));
      expect(picture.code).to.equal("failed-precondition");
      expect(picture.message).to.contain("200 Bilder");
      await call(saveGreetingIllustrationHandler, { id: "d0", name: "Neu", svg });
    });

    it("leave the drawing out of the audit log", async () => {
      const ref = db().doc("greeting_illustrations/holz");
      const missing = await ref.get();
      await seedPicture();
      await auditGreetingIllustrations.run({
        params: { docId: "holz" },
        data: { before: missing, after: await ref.get() },
      } as unknown as Parameters<typeof auditGreetingIllustrations.run>[0]);
      const entry = (await db().collection("audit_log").get()).docs[0].data();
      expect(entry).to.include({ operation: "create", docId: "holz", before: null });
      expect(entry.after.name).to.equal("Holz");
      expect(entry.after.svg).to.match(new RegExp(`^${SVG.length} bytes, sha256 [0-9a-f]{12}$`));
    });

    it("save the settings", async () => {
      const settings = { ...DEFAULT_GREETING_SETTINGS, howto: "Badgen, werken, badgen." };
      expect(await call(saveGreetingSettingsHandler, settings)).to.deep.equal({ ok: true });
      expect((await db().doc("config/greetings").get()).data()).to.include({
        howto: "Badgen, werken, badgen.",
        modifiedBy: "admin-1",
      });
      expect((await refusal(call(saveGreetingSettingsHandler, { howto: "" }))).code).to.equal(
        "invalid-argument"
      );
    });
  });

  describe("content cache", () => {
    it("reloads only when the version changed", async () => {
      const { id } = await call(saveGreetingRuleHandler, { rule: RULE });
      const first = await loadGreetingContent();
      expect(first.rules.map((rule) => rule.id)).to.deep.equal([id]);

      // Behind the callables' back: not noticed, which proves the cache.
      await db().doc(`greeting_rules/${id}`).update({ name: "Heimlich" });
      expect(await loadGreetingContent()).to.equal(first);

      await call(saveGreetingRuleHandler, { id, rule: { ...RULE, name: "Neu" } });
      expect((await loadGreetingContent()).rules[0].name).to.equal("Neu");
    });

    it("gives a tap that joins a running load what it already knows of", async () => {
      const { id } = await call(saveGreetingRuleHandler, { rule: RULE });
      const running = loadGreetingContent();
      await call(saveGreetingRuleHandler, { id, rule: { ...RULE, name: "Neu" } });
      const joined = await loadGreetingContent();
      await running;
      expect(joined.rules[0].name).to.equal("Neu");
      expect((await loadGreetingContent()).rules[0].name).to.equal("Neu");
    });

    it("leaves out what this build doesn't know", async () => {
      await db().doc("greeting_rules/newer").set({ ...RULE, when: { moon: "full" } });
      await db().doc("greeting_rules/ok").set({ ...RULE });
      await db().doc("greeting_illustrations/empty").set({ name: "Leer" });
      await db().doc("config/greetings").set({ weather: { heatC: 28 } });
      const { rules, illustrations, settings } = await loadGreetingContent();
      expect(rules.map((rule) => rule.id)).to.deep.equal(["ok"]);
      expect(illustrations.size).to.equal(0);
      expect(settings.howto).to.equal(DEFAULT_GREETING_SETTINGS.howto);
      expect(settings.weather.heatC).to.equal(28);
    });

    it("doesn't let a tap wait for slow content", async () => {
      let finish: (content: greetingContent.GreetingContent) => void = () => undefined;
      const load = sinon
        .stub(greetingContent, "loadGreetingContent")
        .returns(new Promise((resolve) => (finish = resolve)));
      try {
        const start = Date.now();
        const { content } = await loadGreetingMaterial();
        expect(content).to.equal(NO_GREETING_CONTENT);
        expect(Date.now() - start).to.be.within(900, 2500);
      } finally {
        finish(NO_GREETING_CONTENT);
        load.restore();
      }
    });

    it("works on an empty database", async () => {
      const { content, weather } = await loadGreetingMaterial();
      expect(content.rules).to.deep.equal([]);
      expect(content.settings).to.deep.equal(DEFAULT_GREETING_SETTINGS);
      expect(weather).to.equal(null);
    });
  });

  describe("weather cache", () => {
    const NOW = new Date("2026-07-06T14:05:00Z");
    const minutesLater = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    const stored = async () => (await db().doc("config/greetingWeather").get()).data();

    /** A station that counts its requests. */
    function station(answer: () => Promise<string>) {
      const calls = { count: 0 };
      setGreetingWeatherSourceForTest(() => {
        calls.count++;
        return answer();
      });
      return calls;
    }
    const file = (time: string, temperature: string) =>
      `reference_timestamp;tre200s0;rre150z0\r\n06.07.2026 ${time};${temperature};0\r\n`;

    it("fetches at most every 10 minutes, for all instances", async () => {
      const calls = station(async () => file("14:00", "21"));
      expect((await loadGreetingWeather(NOW))?.temperatureC).to.equal(21);
      expect(await stored()).to.deep.equal({
        measuredAt: Date.UTC(2026, 6, 6, 14, 0),
        temperatureC: 21,
        maxTodayC: 21,
        rain60Mm: 0,
        fetchedAt: NOW.getTime(),
        attemptedAt: NOW.getTime(),
      });
      expect((await loadGreetingWeather(minutesLater(9)))?.temperatureC).to.equal(21);
      expect(calls.count).to.equal(1);
      await loadGreetingWeather(minutesLater(10));
      expect(calls.count).to.equal(2);
    });

    it("shares one request between taps at the same moment", async () => {
      const calls = station(async () => file("14:00", "21"));
      await Promise.all([loadGreetingWeather(NOW), loadGreetingWeather(NOW)]);
      expect(calls.count).to.equal(1);
    });

    it("keeps the last measurement when the station fails, for an hour at most", async () => {
      station(async () => file("14:00", "21"));
      await loadGreetingWeather(NOW);
      const calls = station(async () => {
        throw new Error("down");
      });
      expect((await loadGreetingWeather(minutesLater(20)))?.temperatureC).to.equal(21);
      expect((await stored())?.fetchedAt).to.equal(NOW.getTime());
      // The failure is remembered, so the next tap doesn't wait again …
      await loadGreetingWeather(minutesLater(21));
      expect(calls.count).to.equal(1);
      // … and tried again after two minutes.
      await loadGreetingWeather(minutesLater(22));
      expect(calls.count).to.equal(2);
      expect(await loadGreetingWeather(minutesLater(56))).to.equal(null);
    });

    it("doesn't wait for a slow station, but stores its answer", async () => {
      let answer: (csv: string) => void = () => undefined;
      station(() => new Promise((resolve) => (answer = resolve)));
      const start = Date.now();
      expect(await loadGreetingWeather(NOW)).to.equal(null);
      expect(Date.now() - start).to.be.lessThan(2000);
      answer(file("14:00", "21"));
      for (let i = 0; i < 40 && !(await stored())?.fetchedAt; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect((await stored())?.temperatureC).to.equal(21);
    });

    it("notes the attempt before asking, so nobody waits for a hanging station twice", async () => {
      let attemptedAt: unknown;
      const calls = station(async () => {
        attemptedAt = (await stored())?.attemptedAt;
        return new Promise(() => undefined);
      });
      expect(await loadGreetingWeather(NOW)).to.equal(null);
      expect(attemptedAt).to.equal(NOW.getTime());

      // Another instance: nothing of the first one's request in its memory.
      const other = station(async () => file("14:00", "21"));
      const start = Date.now();
      expect(await loadGreetingWeather(minutesLater(1))).to.equal(null);
      expect(Date.now() - start).to.be.lessThan(500);
      expect([calls.count, other.count]).to.deep.equal([1, 0]);
      expect((await loadGreetingWeather(minutesLater(2)))?.temperatureC).to.equal(21);
    });

    it("keeps the later measurement when the station's file is behind", async () => {
      station(async () => file("14:00", "21"));
      await loadGreetingWeather(NOW);
      station(async () => file("13:50", "25"));
      expect((await loadGreetingWeather(minutesLater(10)))?.temperatureC).to.equal(21);
      expect(await stored()).to.include({
        temperatureC: 21,
        fetchedAt: minutesLater(10).getTime(),
      });
    });

    it("never asks the real station from the emulator", async () => {
      expect(await loadGreetingWeather(NOW)).to.equal(null);
      expect(await stored()).to.equal(undefined);
    });
  });
});
