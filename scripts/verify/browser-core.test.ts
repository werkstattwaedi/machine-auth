// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { chromium, type Browser } from "@playwright/test";

import {
  BatchStepError,
  createBrowserCore,
  kioskBridgeScript,
  kioskPath,
  locate,
  parsePrNumbers,
  parseStepTokens,
  tokenizeStep,
} from "./browser-core.ts";
import { computeEffectiveSpeeds, computeHeaderHeight, findPlaywrightFfmpeg } from "./recorder.ts";
import { timeline } from "./timeline.ts";

const SKIP_MISSING_BINARIES_MSG =
  "Playwright Chromium/ffmpeg binary not installed in this environment";

function hasChromiumBinary(): boolean {
  try {
    const execPath = chromium.executablePath();
    return Boolean(execPath && existsSync(execPath));
  } catch {
    return false;
  }
}

const HAS_CHROMIUM = hasChromiumBinary();
const HAS_FFMPEG = Boolean(findPlaywrightFfmpeg());

test("tokenizeStep and parseStepTokens handle quotes, escapes, and boolean vs valued flags", () => {
  const tokens = tokenizeStep(
    'fill member "Vorname *" "Anna \\"Test\\"" --timeout 5000 --kiosk',
  );
  assert.deepEqual(tokens, [
    "fill",
    "member",
    "Vorname *",
    'Anna "Test"',
    "--timeout",
    "5000",
    "--kiosk",
  ]);

  const parsed = parseStepTokens(
    tokenizeStep("open kiosk --kiosk --mobile --app admin --record"),
  );
  assert.equal(parsed.cmd, "open");
  assert.deepEqual(parsed.args, ["kiosk"]);
  assert.deepEqual(parsed.flags, {
    kiosk: true,
    mobile: true,
    app: "admin",
    record: true,
  });

  const eqParsed = parseStepTokens(
    tokenizeStep("open adm --app=admin --kiosk=true --mobile=false"),
  );
  assert.equal(eqParsed.cmd, "open");
  assert.deepEqual(eqParsed.args, ["adm"]);
  assert.deepEqual(eqParsed.flags, {
    app: "admin",
    kiosk: true,
    mobile: false,
  });

  // Boolean flags before positional arguments never swallow the positional argument.
  const stillParsed = parseStepTokens(tokenizeStep("still member --scrolled receipt"));
  assert.equal(stillParsed.cmd, "still");
  assert.deepEqual(stillParsed.args, ["member", "receipt"]);
  assert.deepEqual(stillParsed.flags, { scrolled: true });

  // Empty quoted argument stays an empty string token (e.g. clearing an input).
  assert.deepEqual(tokenizeStep('fill member Vorname ""'), ["fill", "member", "Vorname", ""]);
  assert.throws(() => tokenizeStep('click member "unclosed'), /Unclosed "/);

  // Step PR number parsing (`--prs 926,927` / `#926 #927`).
  assert.equal(parsePrNumbers(undefined), undefined);
  assert.deepEqual(parsePrNumbers("926,927,926"), [926, 927]);
  assert.deepEqual(parsePrNumbers("#912 #930"), [912, 930]);
  assert.throws(() => parsePrNumbers(true), /requires one or more PR numbers/);
  assert.throws(() => parsePrNumbers("abc"), /Invalid PR number/);
});

test("kioskPath appends ?kiosk on relative paths without duplicating or breaking hashes", () => {
  assert.equal(kioskPath(false, "/checkin"), "/checkin");
  assert.equal(kioskPath(true, "/checkin"), "/checkin?kiosk");
  assert.equal(kioskPath(true, "/checkin?picc=abc&cmac=def"), "/checkin?picc=abc&cmac=def&kiosk");
  assert.equal(kioskPath(true, "/checkin?kiosk"), "/checkin?kiosk");
  assert.equal(kioskPath(true, "/checkin?kiosk=1&foo=bar"), "/checkin?kiosk=1&foo=bar");
  assert.equal(kioskPath(true, "/account/bills#open"), "/account/bills?kiosk#open");
  assert.equal(
    kioskPath(true, "https://wallee.invalid/pay/123"),
    "https://wallee.invalid/pay/123",
  );
});

test("kioskBridgeScript evaluates cleanly in an isolated VM without __name errors", async () => {
  // 1. NFC-only bridge (staging smoke default)
  const nfcWindow: Record<string, any> = { location: { href: "https://checkout.test/?kiosk" } };
  vm.runInNewContext(kioskBridgeScript({ bearer: "secret-bearer-token" }), {
    window: nfcWindow,
  });
  assert.equal(nfcWindow.bridge.mode, "kiosk");
  assert.deepEqual([...nfcWindow.bridge.features], ["nfc"]);
  assert.equal(await nfcWindow.bridge.bearer(), "secret-bearer-token");
  assert.equal(nfcWindow.__approveTerminalTap, undefined);

  const tapped: unknown[] = [];
  const unsub = nfcWindow.bridge.onNfcTag((ev: unknown) => tapped.push(ev));
  assert.equal(nfcWindow.__smokeNfcTap({ physicalUid: "04AABB", url: "https://x" }), 1);
  assert.equal(tapped.length, 1);
  unsub();
  assert.equal(nfcWindow.__smokeNfcTap({ physicalUid: "04AABB", url: "https://x" }), 0);
  assert.deepEqual(
    { ...(await nfcWindow.bridge.terminalPay({ amountRappen: 1500, reference: "P-1-1" })) },
    {
      outcome: "unavailable",
      reference: "P-1-1",
    },
  );

  // 2. NFC + LTI payment-terminal bridge (BIL-J3 emulator seam)
  const termWindow: Record<string, any> = { location: { href: "https://checkout.test/?kiosk" } };
  vm.runInNewContext(kioskBridgeScript({ bearer: null, enableTerminal: true }), {
    window: termWindow,
  });
  assert.deepEqual([...termWindow.bridge.features], ["nfc", "payment-terminal"]);
  assert.equal(await termWindow.bridge.bearer(), null);
  assert.equal(termWindow.__terminalPayReady, false);

  const events: unknown[] = [];
  termWindow.bridge.onTerminalEvent((e: unknown) => events.push(e));

  const pay1 = termWindow.bridge.terminalPay({ amountRappen: 2100, reference: "P-visit1-1" });
  assert.equal(termWindow.__terminalPayReady, true);
  termWindow.__approveTerminalTap();
  assert.deepEqual(
    { ...(await pay1) },
    {
      outcome: "approved",
      reference: "P-visit1-1",
      amountAuthRappen: 2100,
    },
  );
  assert.equal(termWindow.__terminalPayReady, false);

  const pay2 = termWindow.bridge.terminalPay({ amountRappen: 950, reference: "P-visit1-2" });
  termWindow.__declineTerminalTap();
  assert.deepEqual(
    { ...(await pay2) },
    {
      outcome: "declined",
      reference: "P-visit1-2",
    },
  );
  assert.equal(events.length, 2);
});

test("computeHeaderHeight expands dynamically so 3+ line captions never overlap the speed badge", () => {
  assert.equal(computeHeaderHeight(1, false), 110);
  const desktop3 = computeHeaderHeight(3, false);
  // 3 desktop lines end at y = 20 + 2 * 31.2 + 24 = 106.4; badge top is head - 28.
  assert.ok(desktop3 - 28 >= 120, `expected desktop 3-line head (${desktop3}) to clear y=107`);
  assert.equal(desktop3 % 2, 0);

  assert.equal(computeHeaderHeight(2, true), 200);
  const phone4 = computeHeaderHeight(4, true);
  assert.ok(phone4 > 200);
  assert.equal(phone4 % 2, 0);
});

test("computeEffectiveSpeeds preserves next step frames on same-millisecond step transitions", () => {
  // Step 1 ([1000, 2000]) captured stills only (including internal shootStill Infinity marks);
  // Step 2 starts at exact t=2000 and records `{ t: 2000, v: 1 }` at the very same ms!
  const speeds = [
    { t: 900, v: Infinity },
    { t: 1000, v: Infinity },
    { t: 1250, v: Infinity },
    { t: 2000, v: 1 },
    { t: 3000, v: Infinity },
  ];
  const steps = [
    { t: 1000, hasStills: true },
    { t: 2000, hasStills: false },
  ];
  const effective = computeEffectiveSpeeds(speeds, steps, 3200);
  const ticks = [...timeline(effective, 3200, 25)];
  const step1Ticks = ticks.filter((x) => x.t >= 1000 && x.t < 2000);
  const step2Ticks = ticks.filter((x) => x.t >= 2000 && x.t < 3200);

  assert.ok(
    step1Ticks.length >= 29 && step1Ticks.length <= 31,
    `expected ~30 frames for Step 1 still-only stretch, got ${step1Ticks.length}`,
  );
  assert.ok(
    step2Ticks.length >= 24 && step2Ticks.length <= 26,
    `expected ~25 frames for Step 2 active stretch at same ms t=2000, got ${step2Ticks.length}`,
  );
});

test("enableRecorder: false blocks step, still, --record, and --video without creating recorder artifacts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "browser-core-norec-"));
  const core = createBrowserCore({
    appUrls: { checkout: "about:blank" },
    outDir: dir,
    enableRecorder: false,
  });

  try {
    await assert.rejects(
      () => core.handle("open", ["s"], { record: true }),
      /Recorder commands \(step\/still\/--record\/--video\) are disabled in this driver mode/,
    );
    await assert.rejects(
      () => core.handle("open", ["s"], { video: true }),
      /Recorder commands \(step\/still\/--record\/--video\) are disabled in this driver mode/,
    );
    await assert.rejects(
      () => core.handle("step", ["s", "Should fail"], {}),
      /Recorder commands \(step\/still\/--record\/--video\) are disabled in this driver mode/,
    );
    await assert.rejects(
      () => core.handle("still", ["s", "blocked"], {}),
      /Recorder commands \(step\/still\/--record\/--video\) are disabled in this driver mode/,
    );
    await assert.rejects(
      () => core.handle("batch", ['step s "Inside batch"'], {}),
      (err: unknown) =>
        err instanceof BatchStepError &&
        err.message.includes(
          "Recorder commands (step/still/--record/--video) are disabled in this driver mode",
        ),
    );

    const manifests = await core.finishRecorders();
    assert.deepEqual(manifests, {});
    assert.equal(existsSync(join(dir, "steps.json")), false);
    assert.equal(existsSync(join(dir, "stills")), false);
  } finally {
    await core.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

let sharedBrowser: Browser | undefined;
async function getSharedBrowser(): Promise<Browser> {
  sharedBrowser ??= await chromium.launch();
  return sharedBrowser;
}

after(async () => {
  await sharedBrowser?.close();
});

test("locate resolves asterisk-suffixed labels, prioritizes buttons over headings, and scopes to open dialogs", async (t) => {
  if (!HAS_CHROMIUM) {
    t.skip(SKIP_MISSING_BINARIES_MSG);
    return;
  }

  const browser = await getSharedBrowser();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();

  try {
    await page.setContent(`
      <!doctype html>
      <main>
        <h1>Anmelden</h1>
        <label for="bg-first">Vorname <span>*</span></label>
        <input id="bg-first" name="bgFirst" type="text" />
        <button id="bg-login" type="button">Anmelden</button>
        <button id="bg-next" type="button">Weiter</button>
      </main>
      <div id="modal" role="dialog" aria-label="Bestätigung" style="display:none">
        <h2>Weiter</h2>
        <label for="dlg-first">Vorname <span>*</span></label>
        <input id="dlg-first" name="dlgFirst" type="text" />
        <button id="dlg-next" type="button">Weiter</button>
      </div>
    `);

    // Heading `<h1>Anmelden</h1>` must never shadow `<button>Anmelden</button>` on click/action.
    const loginBtn = await locate(page, "Anmelden", "action");
    assert.equal(await loginBtn.getAttribute("id"), "bg-login");

    // Required-field `"Vorname *"` matches `"Vorname"` or `"Vorname *"` cleanly in fill & label= modes.
    const firstInput = await locate(page, "Vorname *", "fill");
    assert.equal(await firstInput.getAttribute("id"), "bg-first");
    const firstByClean = await locate(page, "label=Vorname", "fill");
    assert.equal(await firstByClean.getAttribute("id"), "bg-first");

    // When a dialog opens, bare targets and explicit kinds scope inside the open dialog first,
    // while targets absent from the dialog still fall back to the underlying page!
    await page.evaluate(() => {
      document.getElementById("modal")!.style.display = "block";
    });

    const dlgNext = await locate(page, "Weiter", "action");
    assert.equal(await dlgNext.getAttribute("id"), "dlg-next");

    const dlgFirst = await locate(page, "Vorname", "fill");
    assert.equal(await dlgFirst.getAttribute("id"), "dlg-first");

    const fallbackLogin = await locate(page, "Anmelden", "action");
    assert.equal(await fallbackLogin.getAttribute("id"), "bg-login");
  } finally {
    await ctx.close();
  }
});

test("createBrowserCore runs batch, hover, hidden file upload, batch-safe onStep/onStill hooks, and custom commands", async (t) => {
  if (!HAS_CHROMIUM) {
    t.skip(SKIP_MISSING_BINARIES_MSG);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "browser-core-test-"));
  const sampleXml = join(dir, "sample.xml");
  writeFileSync(sampleXml, "<Document/>");
  const hookEvents: string[] = [];

  const core = createBrowserCore({
    appUrls: { checkout: "about:blank" },
    outDir: dir,
    enableRecorder: true,
    enableKioskTerminal: true,
    chromium,
    onStep: (s, step) => {
      hookEvents.push(`step:${s.name}:${step.index}:${step.caption}`);
    },
    onStill: (s, saved, flags) => {
      hookEvents.push(`still:${s.name}:${saved.length}:${String(flags.title ?? "")}`);
    },
    onCustomCommand: async (cmd, args) => {
      if (cmd === "echo-seam") return `seam:${args.join(",")}`;
      return undefined;
    },
  });

  try {
    const opened = await core.handle("open", ["s"], { kiosk: true });
    assert.match(opened, /kiosk bridge installed/);

    const s = core.session("s");
    await s.page.setContent(`
      <!doctype html>
      <div onmouseenter="document.getElementById('tip').style.display='block'">
        <button id="pay" disabled style="pointer-events:none">Jetzt bezahlen</button>
      </div>
      <div id="tip" role="tooltip" style="display:none">Bitte zuerst Werkstatt wählen</div>
      <input id="camt" type="file" style="display:none" onchange="document.getElementById('uploaded').textContent = this.files[0]?.name || ''" />
      <div id="uploaded"></div>
    `);

    const batchOut = await core.handle(
      "batch",
      [
        'step s "Hover disabled button and upload camt.053"',
        'hover s "Jetzt bezahlen" --as tooltip',
        `upload s 'css=input[type="file"]' "${sampleXml}" --as uploaded`,
        "echo-seam ok 123",
        'still s final --title "Batch Still"',
      ],
      {},
    );
    assert.match(batchOut, /Bitte zuerst Werkstatt wählen/);
    assert.match(batchOut, /sample\.xml/);
    assert.match(batchOut, /seam:ok,123/);
    assert.deepEqual(hookEvents, [
      "step:s:1:Hover disabled button and upload camt.053",
      "still:s:1:Batch Still",
    ]);

    await assert.rejects(
      () => core.handle("batch", ["echo-seam first", "nonexistent-cmd boom"], {}),
      (err: unknown) =>
        err instanceof BatchStepError &&
        err.message.includes("[1/2] echo-seam first") &&
        err.message.includes("[2/2] nonexistent-cmd boom FAILED"),
    );

    const manifests = await core.finishRecorders();
    assert.equal(manifests.s.filmed, false);
    assert.deepEqual(manifests.s.viewport, { width: 1280, height: 900, mobile: false });
    assert.equal(manifests.s.steps.length, 1);
    assert.equal(manifests.s.steps[0].stills.length, 1);
    assert.ok(existsSync(join(dir, manifests.s.steps[0].stills[0])));
    const diskManifest = JSON.parse(readFileSync(join(dir, "steps.json"), "utf8"));
    assert.equal(diskManifest.steps[0].caption, "Hover disabled button and upload camt.053");
  } finally {
    await core.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-session and re-opened sessions merge chronologically into steps.json without overwriting stills", async (t) => {
  if (!HAS_CHROMIUM) {
    t.skip(SKIP_MISSING_BINARIES_MSG);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "browser-core-multisess-"));
  const core = createBrowserCore({
    appUrls: { checkout: "about:blank", admin: "about:blank" },
    outDir: dir,
    enableRecorder: true,
    chromium,
  });

  try {
    await core.handle("open", ["s1"], { app: "checkout" });
    await core.session("s1").page.setContent("<!doctype html><h1>Member Checkout 1</h1>");
    await core.handle("step", ["s1", "1. Member opens checkout"], {});
    await core.handle("still", ["s1", "checkout-open"], {});

    await core.handle("open", ["s2"], { app: "admin" });
    await core.session("s2").page.setContent("<!doctype html><h1>Admin View</h1>");
    await core.handle("step", ["s2", "2. Admin checks member"], {});
    await core.handle("still", ["s2", "admin-check"], {});

    // Re-open `s1`: must NOT reset still counter or overwrite `01-*.png` / `steps.json`!
    await core.handle("open", ["s1"], { app: "checkout" });
    await core.session("s1").page.setContent("<!doctype html><h1>Member Checkout Reopened</h1>");
    await core.handle("step", ["s1", "3. Member returns in fresh session"], {});
    await core.handle("still", ["s1", "checkout-reopened"], {});

    const manifests = await core.finishRecorders();
    assert.deepEqual(
      manifests.s1.steps.map((s) => s.index),
      [1, 3],
    );
    assert.deepEqual(
      manifests.s2.steps.map((s) => s.index),
      [2],
    );

    const unified = JSON.parse(readFileSync(join(dir, "steps.json"), "utf8"));
    assert.deepEqual(
      unified.steps.map((s: { index: number; caption: string }) => [s.index, s.caption]),
      [
        [1, "1. Member opens checkout"],
        [2, "2. Admin checks member"],
        [3, "3. Member returns in fresh session"],
      ],
    );
    assert.deepEqual(
      unified.steps.flatMap((s: { stills: string[] }) => s.stills),
      [
        "stills/01-checkout-open.png",
        "stills/02-admin-check.png",
        "stills/03-checkout-reopened.png",
      ],
    );
    assert.deepEqual(readdirSync(join(dir, "stills")).sort(), [
      "01-checkout-open.png",
      "02-admin-check.png",
      "03-checkout-reopened.png",
    ]);
  } finally {
    await core.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Recorder in filmed mode encodes video.webm, per-step clips, scrolled stills, and image page overlays", async (t) => {
  if (!HAS_CHROMIUM || !HAS_FFMPEG) {
    t.skip(SKIP_MISSING_BINARIES_MSG);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "browser-core-video-"));
  const core = createBrowserCore({
    appUrls: { checkout: "about:blank" },
    outDir: dir,
    enableRecorder: true,
    recordVideo: true,
    chromium,
  });

  try {
    await core.handle("open", ["v"], { mobile: true });
    const s = core.session("v");
    await s.page.setContent(`
      <!doctype html>
      <head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
      <body style="margin:0; font-family:sans-serif">
        <div style="height:1600px; padding:24px; background:linear-gradient(#fff, #dbeafe)">
          <button id="go" type="button" onclick="this.textContent='Bezahlt'">Auf Rechnung bezahlen</button>
        </div>
      </body>
    `);

    const longCaption =
      "1. Member taps Auf Rechnung bezahlen on a tall mobile checkout screen and inspects the two-page invoice PDF and mail preview card.";
    await core.handle("step", ["v", longCaption], { prs: "926,930" });
    await core.handle("click", ["v", "Auf Rechnung bezahlen"], {});
    const stillOut = await core.handle("still", ["v", "confirmation"], { scrolled: true });
    const stillPaths = stillOut.trim().split("\n");
    assert.equal(stillPaths.length, 2);

    // Overlay two PNG pages (simulating multi-page PDF / EMAIL_CONTRACT card) + attach deliverable.
    const overlaySaved = await s.recorder!.showImagePages(stillPaths, "invoice-pdf");
    assert.equal(overlaySaved.length, 2);
    assert.match(overlaySaved[0], /-p1\.png$/);
    assert.match(overlaySaved[1], /-p2\.png$/);

    s.recorder!.attachDeliverable({
      label: "Invoice RE-42000001",
      billId: "bill-1",
      reference: "RE-42000001",
      document: "rechnung",
      documentLabel: "Rechnung",
      paymentMethod: "rechnung",
      paidVia: null,
      amountChf: "15.00",
      paid: false,
      pdfPageFiles: ["stills/03-invoice-pdf-p1.png", "stills/04-invoice-pdf-p2.png"],
      mail: null,
    });

    const manifests = await core.finishRecorders();
    assert.equal(manifests.v.filmed, true);
    assert.equal(manifests.v.webpVideo, "video.webp");
    assert.deepEqual(manifests.v.viewport, { width: 390, height: 844, mobile: true });
    assert.equal(manifests.v.steps.length, 1);
    assert.deepEqual(manifests.v.steps[0].prs, [926, 930]);
    assert.equal(manifests.v.steps[0].stills.length, 4);
    assert.equal(manifests.v.steps[0].deliverables?.length, 1);
    assert.ok(manifests.v.steps[0].clip);
    assert.ok(manifests.v.steps[0].webpClip);
    assert.ok(existsSync(join(dir, "video.webm")));
    assert.ok(existsSync(join(dir, "video.webp")));
    assert.ok(existsSync(join(dir, manifests.v.steps[0].clip!)));
    assert.ok(existsSync(join(dir, manifests.v.steps[0].webpClip!)));

    // Verify our muxed Animated WebP contains >= 2 ANMF frames and renders cleanly inside Chromium <img>!
    const webpBuf = readFileSync(join(dir, "video.webp"));
    let anmfCount = 0;
    for (let pos = 12; pos + 8 <= webpBuf.length; ) {
      const cc = webpBuf.toString("ascii", pos, pos + 4);
      const sz = webpBuf.readUInt32LE(pos + 4);
      if (cc === "ANMF") anmfCount++;
      pos += 8 + sz + (sz & 1);
    }
    assert.ok(anmfCount >= 2, `expected >= 2 animated WebP ANMF frames, got ${anmfCount}`);

    const browser = await getSharedBrowser();
    const decodePage = await browser.newPage();
    try {
      const webpB64 = webpBuf.toString("base64");
      const decodedInfo = await decodePage.evaluate(async (b64) => {
        const img = new Image();
        img.src = `data:image/webp;base64,${b64}`;
        await img.decode();
        return {
          width: img.naturalWidth,
          height: img.naturalHeight,
        };
      }, webpB64);
      assert.equal(decodedInfo.width, 720);
      assert.ok(decodedInfo.height > 1500);
    } finally {
      await decodePage.close();
    }
  } finally {
    await core.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
