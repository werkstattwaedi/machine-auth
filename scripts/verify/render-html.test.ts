// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EMAIL_CONTRACT } from "@oww/shared";
import { parseCliArgs } from "./cli.ts";
import {
  assertLoopbackEmulatorEnv,
  buildMailCardHtml,
  computeBillEmailContractPreview,
  formatZurichCheckoutDate,
} from "./deliverables.ts";
import { buildWalkthroughHtml, pairSteps, renderWalkthroughPage } from "./render-html.ts";
import { deliverableShots, locatableShots, locateShot } from "./report-parts.ts";
import type {
  DossierBillArtifact,
  DossierDomainVerdict,
  RecordedRunManifest,
  RecordedStep,
} from "./types.ts";

const step = (caption: string, index = 1): RecordedStep => ({
  index,
  caption,
  stills: [`stills/0${index}.png`],
});

test("pairSteps aligns matching captions and preserves version-only steps in order", () => {
  const rows = pairSteps(
    [step("Open checkout", 1), step("Old modal", 2), step("Confirm", 3)],
    [step("Open checkout", 1), step("New inline summary", 2), step("Confirm", 3)],
  );
  assert.deepEqual(
    rows.map((r) => [r.caption, Boolean(r.before), Boolean(r.after)]),
    [
      ["Open checkout", true, true],
      ["New inline summary", false, true],
      ["Old modal", true, false],
      ["Confirm", true, true],
    ],
  );
});

test("renderWalkthroughPage renders stills-only mode using manifest.viewport.width with zero external URLs", () => {
  const tmp = mkdtempSync(join(tmpdir(), "verify-html-stills-"));
  try {
    mkdirSync(join(tmp, "after/stills"), { recursive: true });
    mkdirSync(join(tmp, "after/assets"), { recursive: true });
    // Deliberately write dummy non-PNG bytes to prove renderWalkthroughPage
    // reads `manifest.viewport.width` instead of parsing PNG header bytes!
    writeFileSync(join(tmp, "after/stills/01-checkout.png"), "dummy-image-bytes");
    writeFileSync(join(tmp, "after/assets/pdf-bill1-p1.png"), "dummy-pdf-p1");
    writeFileSync(join(tmp, "after/assets/pdf-bill1-p2.png"), "dummy-pdf-p2");
    writeFileSync(join(tmp, "after/assets/mail-bill1.png"), "dummy-mail-png");

    const deliverable: DossierBillArtifact = {
      label: "Terminal Quittung",
      billId: "bill1",
      reference: "RE-430010",
      document: "quittung",
      documentLabel: "Quittung",
      paymentMethod: "wallee_terminal",
      paidVia: "wallee_terminal",
      amountChf: "CHF 21.00",
      paid: true,
      pdfPageFiles: ["assets/pdf-bill1-p1.png", "assets/pdf-bill1-p2.png"],
      mail: {
        to: "e2e-test@werkstattwaedi.ch",
        templateAlias: "test-bill-receipt-visit",
        subjectSummary: "Quittung RE-430010 (TWINT bezahlt) — CHF 21.00",
        attachments: ["Quittung-RE-430010.pdf"],
        variables: {
          RECIPIENT_NAME: "E2E Testuser",
          INVOICE_NUMBER: "RE-430010",
          AMOUNT: "21.00",
          PAYMENT_LABEL: "TWINT",
        },
        imageFile: "assets/mail-bill1.png",
      },
    };

    const manifest: RecordedRunManifest = {
      viewport: { width: 1280, height: 800, mobile: false },
      filmed: false,
      steps: [
        {
          index: 1,
          caption: "Member settles visit and receives Quittung.",
          stills: ["stills/01-checkout.png"],
          deliverables: [deliverable],
        },
      ],
    };
    writeFileSync(join(tmp, "after/steps.json"), JSON.stringify(manifest, null, 2));

    const outHtmlPath = renderWalkthroughPage({
      dir: tmp,
      title: "Terminal Quittung Flow",
      intro: "Stills-only verification run",
    });
    assert.ok(existsSync(outHtmlPath));
    assert.ok(existsSync(join(tmp, "page/after/stills/01-checkout.png")));
    assert.ok(existsSync(join(tmp, "page/after/assets/pdf-bill1-p2.png")));
    assert.ok(existsSync(join(tmp, "page/after/assets/mail-bill1.png")));

    const html = readFileSync(outHtmlPath, "utf-8");
    // Desktop viewport (1280 > 600) gets `class="wide"` from manifest.viewport.width.
    assert.match(html, /<body class="wide">/);
    // Stills-only mode renders zero <video> elements.
    assert.equal(html.includes("<video"), false);
    // Renders multi-page PDF deliverables AND EMAIL_CONTRACT mail preview card.
    assert.match(html, /after\/assets\/pdf-bill1-p1\.png/);
    assert.match(html, /after\/assets\/pdf-bill1-p2\.png/);
    // The email appears once: as text, not a second time as its picture.
    assert.equal(html.split("test-bill-receipt-visit").length - 1, 1);
    assert.equal(html.includes("mail-bill1.png"), false);
    // Without a verdict the page says so instead of staying silent.
    assert.match(html, /Not reviewed/);
    assert.match(html, /test-bill-receipt-visit/);
    assert.match(html, /Quittung-RE-430010\.pdf/);
    assert.match(html, /PAYMENT_<wbr>LABEL/);
    // Strictly offline: zero external URLs, stylesheets, or CDNs.
    assert.equal(/https?:\/\//i.test(html), false);
    assert.doesNotMatch(html, /<link\b[^>]*rel=["']?stylesheet/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("renderWalkthroughPage renders filmed side-by-side before/after videos and copies clips", () => {
  const tmp = mkdtempSync(join(tmpdir(), "verify-html-filmed-"));
  try {
    for (const v of ["before", "after"] as const) {
      mkdirSync(join(tmp, v, "stills"), { recursive: true });
      mkdirSync(join(tmp, v, "clips"), { recursive: true });
      writeFileSync(join(tmp, v, "video.webm"), `full-${v}`);
      writeFileSync(join(tmp, v, "clips/01-menu.webm"), `clip-${v}`);
      writeFileSync(join(tmp, v, "stills/01-menu.png"), `still-${v}`);
      const m: RecordedRunManifest = {
        viewport: { width: 390, height: 844, mobile: true },
        filmed: true,
        steps: [
          {
            index: 1,
            caption: "They open the menu.",
            clip: "clips/01-menu.webm",
            stills: ["stills/01-menu.png"],
          },
        ],
      };
      writeFileSync(join(tmp, v, "steps.json"), JSON.stringify(m, null, 2));
    }
    const verdict: DossierDomainVerdict = {
      domainId: "walkthrough",
      commit: "abc1234",
      auditedAt: "2026-12-26T12:00:00Z",
      verdict: "OK with remarks",
      journeyResults: [{ id: "menu", result: "REMARK", note: "Minor spacing" }],
      findings: [
        {
          severity: "minor",
          isNew: false,
          step: "after/stills/01-menu.png",
          summary: "Minor spacing on small phones",
        },
      ],
      noticedAlongTheWay: [],
      notCovered: ["Landscape orientation not shown"],
    };
    writeFileSync(join(tmp, "verdict.json"), JSON.stringify(verdict, null, 2));

    const outHtmlPath = renderWalkthroughPage({
      dir: tmp,
      title: "Menu transition",
    });
    const html = readFileSync(outHtmlPath, "utf-8");
    // Mobile viewport (390 <= 600) omits `class="wide"`.
    assert.match(html, /<body>/);
    // Same order as the release report: verdict, findings, then the recording.
    const order = ["OK with remarks", "Needs your attention", "What changed", "Not covered"];
    const at = order.map((t) => html.indexOf(t));
    assert.ok(at.every((n) => n > 0), `missing one of ${order.join()}: ${at.join()}`);
    assert.deepEqual([...at].sort((a, b) => a - b), at);
    // The finding stands beside the screenshot it is about.
    const attention = html.slice(at[1], at[2]);
    assert.match(attention, /after\/stills\/01-menu\.png/);
    assert.match(attention, /there before/);
    assert.match(html, /Play both from the start/);
    assert.match(html, /before\/video\.webm/);
    assert.match(html, /after\/video\.webm/);
    assert.match(html, /before\/clips\/01-menu\.webm/);
    assert.match(html, /after\/clips\/01-menu\.webm/);
    assert.match(html, /Landscape orientation not shown/);
    assert.ok(existsSync(join(tmp, "page/before/video.webm")));
    assert.ok(existsSync(join(tmp, "page/after/clips/01-menu.webm")));
    assert.equal(/https?:\/\//i.test(html), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("escapeHtml neutralizes untrusted HTML and eliminates inline onclick JS interpolation", () => {
  const evil = `<img src=x onerror="alert(1)"> Anna's step ');alert(1);//`;
  const deliverable: DossierBillArtifact = {
    label: "Test ');alert(1);//",
    billId: "b1",
    reference: "RE-430010",
    document: "rechnung",
    documentLabel: "Rechnung",
    paymentMethod: "rechnung",
    paidVia: null,
    amountChf: "CHF 15.00",
    paid: false,
    pdfPageFiles: ["assets/pdf-b1-p1.png"],
    mail: {
      to: "anna@werkstattwaedi.ch",
      templateAlias: "test-bill-invoice-visit",
      subjectSummary: "Subject ');alert(1);//",
      attachments: ["Rechnung-RE-430010.pdf"],
      variables: { INVOICE_NUMBER: "RE-430010" },
      imageFile: "assets/mail-b1.png",
    },
  };
  const html = buildWalkthroughHtml({
    title: evil,
    intro: evil,
    after: {
      viewport: { width: 390, height: 844, mobile: true },
      filmed: false,
      steps: [
        {
          index: 1,
          caption: evil,
          stills: ["stills/01.png"],
          deliverables: [deliverable],
        },
      ],
    },
  });
  assert.equal(html.includes("<img src=x"), false);
  assert.equal(/\bonclick=/i.test(html), false);
  assert.equal(html.includes("');alert(1);//"), false);
  assert.match(html, /src="after\/stills\/01\.png"/);
  assert.match(html, /data-zoom="&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; Anna&#39;s step &#39;\);alert\(1\);\/\/"/);
});

test("renderWalkthroughPage opens with who and setup from walkthrough.md and stays light", () => {
  const tmp = mkdtempSync(join(tmpdir(), "verify-html-who-"));
  try {
    mkdirSync(join(tmp, "after"), { recursive: true });
    writeFileSync(
      join(tmp, "after/steps.json"),
      JSON.stringify({ viewport: { width: 390, height: 844, mobile: true }, steps: [] }),
    );
    writeFileSync(
      join(tmp, "walkthrough.md"),
      "## Walkthrough\n\n**Who:** a member on their phone.\n**Setup:** an open visit & more.\n\n1. They pay.\n\n**Domain journeys:** BIL-J4\n",
    );
    const html = readFileSync(renderWalkthroughPage({ dir: tmp, title: "Paying" }), "utf-8");
    assert.match(html, /a member on their phone\./);
    assert.match(html, /an open visit &amp; more\./);
    assert.match(html, /BIL-J4/);
    assert.ok(html.indexOf("a member on their phone") < html.indexOf("What changed"));
    assert.match(html, /color-scheme:light;/);
    assert.doesNotMatch(html, /prefers-color-scheme|light-dark\(/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a review older than the recording doesn't count, and unknown journeys aren't called none", () => {
  const tmp = mkdtempSync(join(tmpdir(), "verify-html-stale-"));
  try {
    mkdirSync(join(tmp, "after"), { recursive: true });
    writeFileSync(join(tmp, "after/steps.json"), JSON.stringify({ steps: [] }));
    const verdictPath = join(tmp, "verdict.json");
    writeFileSync(
      verdictPath,
      JSON.stringify({ commit: "abc1234", auditedAt: "x", verdict: "OK to deploy", findings: [] }),
    );
    const page = () => readFileSync(renderWalkthroughPage({ dir: tmp, title: "T" }), "utf-8");
    assert.match(page(), /<p class="verdict ok">OK</);
    assert.match(page(), /Domain journeys: not stated/);
    const longAgo = new Date("2026-01-01");
    utimesSync(verdictPath, longAgo, longAgo);
    assert.match(page(), /<p class="verdict open">Not reviewed</);
    assert.match(page(), /older than the recording/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("the PR page is never headed better than its findings and journey results", () => {
  const page = (over: Partial<DossierDomainVerdict>) =>
    buildWalkthroughHtml({
      title: "T",
      after: { viewport: { width: 390, height: 844, mobile: true }, filmed: false, steps: [] },
      verdict: {
        domainId: "t",
        commit: "abc1234",
        auditedAt: "x",
        verdict: "OK to deploy",
        journeyResults: [],
        findings: [],
        noticedAlongTheWay: [],
        notCovered: [],
        ...over,
      },
    });
  assert.match(page({}), /<p class="verdict ok">/);
  const failed = page({ journeyResults: [{ id: "BIL-J1", result: "FAIL", note: "Stuck <b>" }] });
  assert.match(failed, /<p class="verdict bad">/);
  assert.match(failed, /BIL-J1[^<]*Stuck &lt;b&gt;/);
  const blocked = page({ findings: [{ severity: "blocker", isNew: true, summary: "Broken" }] });
  assert.match(blocked, /<p class="verdict bad">/);
});

test("a finding about the email or a copied journey still shows its picture", () => {
  const shot = { rel: "assets/bil-j4-03-paid.png", src: "x", caption: "Paid", narrow: false };
  const journeyShots = [{ ...shot, aliases: ["stills/03-status.png"] }];
  assert.equal(locateShot("stills/03-status.png", journeyShots)?.caption, "Paid");
  const d = {
    label: "L",
    reference: "RE-1",
    documentLabel: "Rechnung",
    pdfPageFiles: ["assets/pdf-1-p1.png"],
    mail: { imageFile: "assets/mail-1.png" },
  } as unknown as DossierBillArtifact;
  const toShot = (rel: string, caption: string) => ({ rel, src: rel, caption, narrow: false });
  assert.equal(
    locateShot("after/assets/mail-1.png", locatableShots(d, toShot))?.caption,
    "Rechnung RE-1, email",
  );
  assert.equal(deliverableShots(d, toShot).length, 1);
});

test("locateShot finds a finding's screenshot by path or file name, and nothing for prose", () => {
  const shots = ["after/stills/03-status.png", "before/stills/03-status.png", "assets/a-p1.png"].map(
    (rel) => ({ rel, src: rel, caption: rel, narrow: false }),
  );
  assert.equal(locateShot("before/stills/03-status.png", shots)?.rel, "before/stills/03-status.png");
  assert.equal(locateShot(".verify/x/after/stills/03-status.png", shots)?.rel, shots[0].rel);
  assert.equal(locateShot("03-status (footer)", shots)?.rel, shots[0].rel);
  assert.equal(locateShot("See after/stills/03-status.png.", shots)?.rel, shots[0].rel);
  assert.equal(locateShot('"03-status.png": footer', shots)?.rel, shots[0].rel);
  assert.equal(locateShot("a-p1.png", shots)?.rel, "assets/a-p1.png");
  assert.equal(locateShot("the last screen", shots), undefined);
  assert.equal(locateShot(undefined, shots), undefined);
});

test("the mail card picture uses the reports' light look", () => {
  const html = buildMailCardHtml({
    to: "a@example.ch",
    templateAlias: "test-bill-free-visit",
    subjectSummary: "Dein <Beleg>",
    attachments: [],
    variables: { AMOUNT: "1" },
  });
  assert.match(html, /color-scheme:light;/);
  assert.match(html, /id="mail-card"/);
  assert.match(html, /Dein &lt;Beleg&gt;/);
  assert.doesNotMatch(html, /#0f172a|#1e293b|#0b1120/);
});

test("deliverables EMAIL_CONTRACT preview matches declared variable sets and suppression rules", () => {
  const baseDate = formatZurichCheckoutDate(new Date("2026-11-15T10:00:00Z"));
  assert.equal(baseDate, "15.11.2026");

  // 1. bill-invoice (no KASSE_EMAIL, no PAYMENT_LABEL)
  const invoice = computeBillEmailContractPreview({
    expectMail: true,
    recipientEmail: "anna@werkstattwaedi.ch",
    recipientName: "Anna Architektin",
    checkoutDate: baseDate,
    checkoutKind: "visit",
    document: "rechnung",
    method: "rechnung",
    reference: "RE-430001",
    amount: 43,
    currency: "CHF",
    hasSupersedesBillRef: false,
    hasAggregatedIntoBillRef: false,
  });
  assert.ok(invoice);
  assert.equal(invoice.mailName, "bill-invoice");
  assert.equal(invoice.mail.templateAlias, "test-bill-invoice-visit");
  assert.deepEqual(Object.keys(invoice.mail.variables), [
    ...EMAIL_CONTRACT["bill-invoice"].variables,
  ]);
  assert.equal(invoice.mail.variables.CHECKOUT_DATE, "15.11.2026");

  // 2. bill-receipt (includes KASSE_EMAIL and PAYMENT_LABEL)
  const receipt = computeBillEmailContractPreview({
    expectMail: true,
    recipientEmail: "anna@werkstattwaedi.ch",
    recipientName: "Anna Architektin",
    checkoutDate: baseDate,
    checkoutKind: "membership",
    document: "quittung",
    method: "wallee_web",
    reference: "RE-430002",
    amount: 80,
    currency: "CHF",
    paidVia: "wallee_web",
    walleeTransactionId: 99123,
    walleePaymentBrand: "TWINT",
    hasSupersedesBillRef: false,
    hasAggregatedIntoBillRef: false,
    kasseEmail: "kasse@werkstattwaedi.ch",
  });
  assert.ok(receipt);
  assert.equal(receipt.mailName, "bill-receipt");
  assert.equal(receipt.mail.templateAlias, "test-bill-receipt-membership");
  assert.deepEqual(Object.keys(receipt.mail.variables), [
    ...EMAIL_CONTRACT["bill-receipt"].variables,
  ]);
  assert.equal(receipt.mail.variables.PAYMENT_LABEL, "TWINT");
  assert.equal(receipt.mail.variables.KASSE_EMAIL, "kasse@werkstattwaedi.ch");

  // 3. bill-free (strictly RECIPIENT_NAME, CHECKOUT_DATE, INVOICE_NUMBER — NO AMOUNT/CURRENCY/PAYMENT_LABEL)
  const freeBeleg = computeBillEmailContractPreview({
    expectMail: true,
    recipientEmail: "anna@werkstattwaedi.ch",
    recipientName: "Anna Architektin",
    checkoutDate: baseDate,
    checkoutKind: "purchase",
    document: "beleg",
    method: null,
    reference: "BL-430003",
    amount: 0,
    currency: "CHF",
    paidVia: "free",
    hasSupersedesBillRef: false,
    hasAggregatedIntoBillRef: false,
  });
  assert.ok(freeBeleg);
  assert.equal(freeBeleg.mailName, "bill-free");
  assert.equal(freeBeleg.mail.templateAlias, "test-bill-free-purchase");
  assert.deepEqual(Object.keys(freeBeleg.mail.variables), [
    ...EMAIL_CONTRACT["bill-free"].variables,
  ]);
  assert.equal("AMOUNT" in freeBeleg.mail.variables, false);
  assert.equal("CURRENCY" in freeBeleg.mail.variables, false);
  assert.equal("PAYMENT_LABEL" in freeBeleg.mail.variables, false);

  // 4. bill-correction (Sammelrechnung revision with PAYMENT_NOTE, CORRECTION_DETAILS, and extra attachments)
  const correction = computeBillEmailContractPreview({
    expectMail: true,
    recipientEmail: "anna@werkstattwaedi.ch",
    recipientName: "Anna Architektin",
    checkoutDate: baseDate,
    checkoutKind: "visit",
    document: "sammelrechnung",
    method: "rechnung",
    reference: "RE-430004-1",
    amount: 55,
    currency: "CHF",
    hasSupersedesBillRef: true,
    hasAggregatedIntoBillRef: false,
    supersededReference: "RE-430004",
    correctionReason: "Materialmenge korrigiert",
    correctedBills: [{ document: "beleg", reference: "BL-430000-1" }],
    cancelledBelegReferences: ["BL-430001"],
  });
  assert.ok(correction);
  assert.equal(correction.mailName, "bill-correction");
  assert.equal(correction.mail.templateAlias, "test-bill-correction");
  assert.deepEqual(Object.keys(correction.mail.variables), [
    ...EMAIL_CONTRACT["bill-correction"].variables,
  ]);
  assert.match(correction.mail.variables.PAYMENT_NOTE, /RE-430004 ist ungültig/);
  assert.equal(
    correction.mail.variables.CORRECTION_DETAILS,
    "Korrigierte Belege: BL-430000-1 · Stornierte Belege: BL-430001",
  );
  assert.deepEqual(correction.mail.attachments, [
    "Sammelrechnung-RE-430004-1.pdf",
    "Beleg-BL-430000-1.pdf",
  ]);

  // 5. membership-renewal (non-zero mails, CHF 0 suppressed)
  const renewal = computeBillEmailContractPreview({
    expectMail: true,
    recipientEmail: "anna@werkstattwaedi.ch",
    recipientName: "Anna Architektin",
    checkoutDate: baseDate,
    checkoutKind: "membership",
    document: "rechnung",
    method: "rechnung",
    reference: "RE-430005",
    amount: 80,
    currency: "CHF",
    source: "membership-renewal",
    hasSupersedesBillRef: false,
    hasAggregatedIntoBillRef: false,
  });
  assert.ok(renewal);
  assert.equal(renewal.mailName, "membership-renewal");
  assert.equal(renewal.mail.templateAlias, "test-membership-renewal");
  assert.deepEqual(Object.keys(renewal.mail.variables), [
    ...EMAIL_CONTRACT["membership-renewal"].variables,
  ]);

  // Suppressed cases: CHF 0 renewal, CHF 0 Sammelrechnung, replacement collected Beleg
  assert.equal(
    computeBillEmailContractPreview({
      expectMail: true,
      recipientEmail: "anna@werkstattwaedi.ch",
      recipientName: "Anna",
      checkoutDate: baseDate,
      checkoutKind: "membership",
      document: "rechnung",
      method: null,
      reference: "RE-430006",
      amount: 0,
      currency: "CHF",
      paidVia: "free",
      source: "membership-renewal",
      hasSupersedesBillRef: false,
      hasAggregatedIntoBillRef: false,
    }),
    null,
  );
  assert.equal(
    computeBillEmailContractPreview({
      expectMail: true,
      recipientEmail: "anna@werkstattwaedi.ch",
      recipientName: "Anna",
      checkoutDate: baseDate,
      checkoutKind: "visit",
      document: "sammelrechnung",
      method: "rechnung",
      reference: "RE-430007",
      amount: 0,
      currency: "CHF",
      hasSupersedesBillRef: false,
      hasAggregatedIntoBillRef: false,
    }),
    null,
  );
  assert.equal(
    computeBillEmailContractPreview({
      expectMail: true,
      recipientEmail: "anna@werkstattwaedi.ch",
      recipientName: "Anna",
      checkoutDate: baseDate,
      checkoutKind: "visit",
      document: "beleg",
      method: "monthly",
      reference: "BL-430008-1",
      amount: 21,
      currency: "CHF",
      hasSupersedesBillRef: true,
      hasAggregatedIntoBillRef: true,
    }),
    null,
  );

  // Loopback guard rejects remote emulator hosts and accepts 127.0.0.1 / localhost.
  assert.doesNotThrow(() =>
    assertLoopbackEmulatorEnv({
      FIRESTORE_EMULATOR_HOST: "127.0.0.1:18180",
      FIREBASE_AUTH_EMULATOR_HOST: "localhost:19199",
      FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:19299",
    }),
  );
  assert.throws(
    () =>
      assertLoopbackEmulatorEnv({
        FIRESTORE_EMULATOR_HOST: "firestore.googleapis.com:443",
        FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9199",
        FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9299",
      }),
    /non-loopback host/,
  );
});

test("parseCliArgs treats terminal, record, and own-device as boolean flags and coerces --key=true/false", () => {
  const parsed = parseCliArgs([
    "open",
    "kiosk1",
    "--kiosk",
    "--terminal",
    "--record",
    "--video=false",
    "--scrolled=true",
    "--app=checkout",
  ]);
  assert.equal(parsed.cmd, "open");
  assert.deepEqual(parsed.args, ["kiosk1"]);
  assert.deepEqual(parsed.flags, {
    kiosk: true,
    terminal: true,
    record: true,
    video: false,
    scrolled: true,
    app: "checkout",
  });
});
