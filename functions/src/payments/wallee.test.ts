// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import {
  WALLEE_WEB_PAID_STATES,
  WalleeKeyUnavailableError,
  customerReceiptText,
  judgeSignatureError,
  paidTransactionsQuery,
  parseWebhookPayload,
  toWalleeTransaction,
  walleeApi,
  walleeConfig,
  webTransactionCreate,
} from "./wallee";
import { classifyTransaction } from "../invoice/terminal_payment";

// Shapes from the A35 spike (2026-10-16), ids replaced.
const RECEIPT_LINES = [
  "       Offene Werkstatt Wädenswil       ",
  "                                        ",
  "           *** Kundenbeleg ***          ",
  "Debit Mastercard contactless            ",
  "XXXXXXXXXXXX0000                        ",
  "Trm-Id:                         00000000",
  "Total-EFT CHF:                      3.00",
  "                                        ",
  "",
];

function receipt(typeId: number, enName: string, lines: string[]) {
  return {
    mimeType: "text/plain",
    receiptType: { id: typeId, name: { "de-DE": "x", "en-US": enName } },
    data: Buffer.from(lines.join("\r\n"), "utf8").toString("base64"),
  };
}

describe("judgeSignatureError", () => {
  it("takes what the SDK can't read as a bad signature, not as a failure", async () => {
    const { WebhookEncryptionKeysService, Configuration, HttpBearerAuth } = await import("wallee");
    const keys = new WebhookEncryptionKeysService(
      new Configuration({ httpBearerAuth: new HttpBearerAuth(1, "a2V5") }),
    );
    // The real SDK on a made-up header: it throws before any request.
    const err = await keys.isContentValid("foo", "{}").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).to.be.instanceOf(Error);
    expect(judgeSignatureError(err)).to.equal(false);
    // And as the webhook calls it.
    const env = { WALLEE_SPACE_ID: "1", WALLEE_USER_ID: "1", WALLEE_REFERENCE_PREFIX: "S", WALLEE_AUTH_KEY: "a2V5" };
    const saved = Object.keys(env).map((k) => [k, process.env[k]] as const);
    Object.assign(process.env, env);
    try {
      expect(await (await walleeApi()).isSignatureValid("foo", "{}")).to.equal(false);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    for (const code of ["invalid_content_signature", "signature_verification_failure"]) {
      expect(judgeSignatureError(Object.assign(new Error("x"), { code }))).to.equal(false);
    }
  }).timeout(20000);

  it("passes on an unknown key and anything else", () => {
    const unknownKey = Object.assign(new Error("x"), { code: "unknown_public_key" });
    expect(() => judgeSignatureError(unknownKey)).to.throw(WalleeKeyUnavailableError);
    const other = new Error("offline");
    expect(() => judgeSignatureError(other)).to.throw(other);
  });
});

describe("customerReceiptText", () => {
  it("picks the cardholder receipt, decodes it and trims padding", () => {
    const text = customerReceiptText([
      receipt(1562577969856, "Merchant", ["Händlerbeleg"]),
      receipt(1562577925136, "Customer", RECEIPT_LINES),
    ]);
    expect(text).to.equal(
      [
        "       Offene Werkstatt Wädenswil",
        "",
        "           *** Kundenbeleg ***",
        "Debit Mastercard contactless",
        "XXXXXXXXXXXX0000",
        "Trm-Id:                         00000000",
        "Total-EFT CHF:                      3.00",
      ].join("\n"),
    );
  });

  it("is null without a cardholder receipt", () => {
    expect(customerReceiptText([receipt(1562577969856, "Merchant", ["x"])])).to.equal(null);
    expect(customerReceiptText([])).to.equal(null);
  });
});

// The fields the settlement reads, as the API returned them for the
// approved CHF 3.00 spike payment.
const RAW_TRANSACTION = {
  id: 600000001,
  state: "AUTHORIZED",
  authorizationAmount: 3,
  currency: "CHF",
  authorizedOn: "2026-10-16T09:39:04.865+02:00",
  merchantReference: "P-abcDEF0123456789wxyz-1",
  userInterfaceType: "TERMINAL",
  terminal: { id: 300 },
  environment: "LIVE",
  authorizationEnvironment: "PRODUCTION",
  paymentConnectorConfiguration: {
    name: "Test - Visa",
    connector: { paymentMethodBrand: { id: 1461144365052, name: { "en-US": "Visa" } } },
    paymentMethodConfiguration: { name: "Credit / Debit Card" },
  },
};

describe("toWalleeTransaction", () => {
  it("normalizes the API shape", () => {
    const t = toWalleeTransaction(RAW_TRANSACTION);
    expect(t).to.deep.equal({
      id: 600000001,
      state: "AUTHORIZED",
      authorizationAmount: 3,
      currency: "CHF",
      authorizedOn: new Date("2026-10-16T07:39:04.865Z"),
      merchantReference: "P-abcDEF0123456789wxyz-1",
      userInterfaceType: "TERMINAL",
      terminalId: 300,
      authorizationEnvironment: "PRODUCTION",
      paymentBrand: "Visa",
    });
  });

  it("tells simulated money by authorizationEnvironment, not by environment", () => {
    // What the test space returned for a simulated payment.
    const simulated = { ...RAW_TRANSACTION, environment: "LIVE", authorizationEnvironment: "TEST" };
    expect(toWalleeTransaction(simulated).authorizationEnvironment).to.equal("TEST");
  });

  it("maps a payment page transaction nobody has paid yet", () => {
    const t = toWalleeTransaction({
      id: 600000002,
      state: "PENDING",
      currency: "CHF",
      merchantReference: "P-web-abcDEF0123456789wxyz-1",
    });
    expect(t).to.deep.equal({
      id: 600000002,
      state: "PENDING",
      authorizationAmount: null,
      currency: "CHF",
      authorizedOn: null,
      merchantReference: "P-web-abcDEF0123456789wxyz-1",
      userInterfaceType: null,
      terminalId: null,
      authorizationEnvironment: null,
      paymentBrand: null,
    });
  });

  it("names TWINT by its payment method, which has no brand", () => {
    const t = toWalleeTransaction({
      ...RAW_TRANSACTION,
      paymentConnectorConfiguration: {
        name: "Test - Twint",
        connector: {},
        paymentMethodConfiguration: { name: "TWINT" },
      },
    });
    expect(t.paymentBrand).to.equal("TWINT");
  });

  it("doesn't call a card without a resolved brand \"Credit / Debit Card\"", () => {
    const t = toWalleeTransaction({
      ...RAW_TRANSACTION,
      paymentConnectorConfiguration: {
        connector: {},
        paymentMethodConfiguration: { name: "Credit / Debit Card" },
      },
    });
    expect(t.paymentBrand).to.equal(null);
  });

  it("leaves the brand out when Wallee didn't resolve it", () => {
    const { paymentConnectorConfiguration: _, ...bare } = RAW_TRANSACTION;
    expect(toWalleeTransaction(bare).paymentBrand).to.equal(null);
  });
});

describe("webTransactionCreate", () => {
  const visit = {
    reference: "P-web-abcDEF0123456789wxyz-1",
    amount: 24.95,
    lineItemName: "Werkstattbesuch",
    returnUrl: "https://checkout.example.test/checkout?payment=return",
  };

  it("takes only real money in production", () => {
    expect(webTransactionCreate(visit, "P").environmentSelectionStrategy).to.equal(
      "FORCE_PRODUCTION_ENVIRONMENT",
    );
  });

  it("takes only simulated money everywhere else", () => {
    const staging = { ...visit, reference: "S-web-abcDEF0123456789wxyz-1" };
    expect(webTransactionCreate(staging, "S").environmentSelectionStrategy).to.equal(
      "FORCE_TEST_ENVIRONMENT",
    );
  });

  it("refuses a reference of another environment, or none of ours", () => {
    expect(() => webTransactionCreate(visit, "S")).to.throw();
    expect(() =>
      webTransactionCreate({ ...visit, reference: "P-abcDEF0123456789wxyz-1" }, "P"),
    ).to.throw();
  });

  it("charges exactly the amount and returns to one address", () => {
    const create = webTransactionCreate(visit, "P");
    expect(create.currency).to.equal("CHF");
    expect(create.merchantReference).to.equal(visit.reference);
    expect(create.lineItems).to.have.length(1);
    expect(create.lineItems[0].quantity).to.equal(1);
    expect(create.lineItems[0].amountIncludingTax).to.equal(24.95);
    expect(create.successUrl).to.equal(visit.returnUrl);
    expect(create.failedUrl).to.equal(visit.returnUrl);
    expect(create.completionBehavior).to.equal("COMPLETE_IMMEDIATELY");
    expect(create.emailsDisabled).to.equal(true);
  });

  it("sends enum values the SDK knows", async () => {
    const sdk = await import("wallee");
    const strategies: string[] = Object.values(sdk.TransactionEnvironmentSelectionStrategy);
    expect(strategies).to.include.members([
      "FORCE_PRODUCTION_ENVIRONMENT",
      "FORCE_TEST_ENVIRONMENT",
    ]);
    // The search filters by these; a renamed value would find nothing.
    const interfaces: string[] = Object.values(sdk.TransactionUserInterfaceType);
    expect(interfaces).to.include.members(["PAYMENT_PAGE", "TERMINAL"]);
    const states: string[] = Object.values(sdk.TransactionState);
    expect(states).to.include.members([...WALLEE_WEB_PAID_STATES]);
  });
});

describe("paidTransactionsQuery", () => {
  it("finds paid payment page transactions since a date", () => {
    expect(
      paidTransactionsQuery(
        "PAYMENT_PAGE",
        WALLEE_WEB_PAID_STATES,
        new Date("2026-12-20T03:30:00.000Z"),
      ),
    ).to.equal(
      'userInterfaceType:PAYMENT_PAGE authorizedOn:>="2026-12-20T03:30:00.000Z" ' +
        "(state:COMPLETED OR state:FULFILL)",
    );
  });
});

describe("walleeConfig", () => {
  const NAMES = [
    "WALLEE_SPACE_ID",
    "WALLEE_USER_ID",
    "WALLEE_TERMINAL_ID",
    "WALLEE_REFERENCE_PREFIX",
  ] as const;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of NAMES) saved.set(name, process.env[name]);
    process.env.WALLEE_SPACE_ID = "100";
    process.env.WALLEE_USER_ID = "200";
    process.env.WALLEE_TERMINAL_ID = "300";
    process.env.WALLEE_REFERENCE_PREFIX = "S";
  });

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("works without a terminal", () => {
    process.env.WALLEE_TERMINAL_ID = "";
    expect(walleeConfig()).to.deep.equal({
      spaceId: 100,
      userId: 200,
      terminalId: null,
      referenceEnv: "S",
    });
  });

  it("is off without the space, the user or the prefix", () => {
    for (const name of ["WALLEE_SPACE_ID", "WALLEE_USER_ID", "WALLEE_REFERENCE_PREFIX"]) {
      const value = process.env[name];
      process.env[name] = "";
      expect(walleeConfig(), name).to.equal(null);
      process.env[name] = value;
    }
  });
});

describe("parseWebhookPayload", () => {
  it("reads a delivery's ids", () => {
    const body =
      '{"entityId":600000001,"eventId":1,"listenerEntityId":1472041829003,' +
      '"listenerEntityTechnicalName":"Transaction","spaceId":100,"state":"AUTHORIZED",' +
      '"timestamp":"2026-10-16T07:39:05+0000","webhookListenerId":2}';
    expect(parseWebhookPayload(body)).to.deep.equal({
      entityId: 600000001,
      listenerEntityId: 1472041829003,
      spaceId: 100,
      state: "AUTHORIZED",
      eventId: 1,
    });
  });

  it("refuses what isn't one", () => {
    expect(parseWebhookPayload("not json")).to.equal(null);
    expect(parseWebhookPayload('{"entityId":"1"}')).to.equal(null);
    expect(parseWebhookPayload("null")).to.equal(null);
  });
});

describe("classifyTransaction", () => {
  const config = { spaceId: 100, userId: 200, terminalId: 300, referenceEnv: "P" as const };
  const base = toWalleeTransaction(RAW_TRANSACTION);

  it("lets a paid terminal payment of ours through", () => {
    expect(classifyTransaction(base, config)).to.deep.include({ env: "P", attempt: 1 });
    // The daily closing moves it on; still the same money.
    expect(classifyTransaction({ ...base, state: "COMPLETED" }, config)).to.deep.include({ env: "P", attempt: 1 });
    expect(classifyTransaction({ ...base, state: "FULFILL" }, config)).to.deep.include({ env: "P", attempt: 1 });
  });

  it("ignores what isn't a paid payment of our terminal", () => {
    for (const state of ["PROCESSING", "CONFIRMED", "FAILED", "VOIDED", "PENDING"]) {
      expect(classifyTransaction({ ...base, state }, config), state).to.equal("ignored");
    }
    expect(classifyTransaction({ ...base, terminalId: 999 }, config)).to.equal("ignored");
    expect(classifyTransaction({ ...base, userInterfaceType: "IFRAME" }, config)).to.equal(
      "ignored",
    );
    // No terminal configured: not even a transaction without a terminal id.
    expect(
      classifyTransaction({ ...base, terminalId: null }, { ...config, terminalId: null }),
    ).to.equal("ignored");
  });

  it("sorts references", () => {
    expect(
      classifyTransaction({ ...base, merchantReference: "S-abcDEF0123456789wxyz-1" }, config),
    ).to.equal("other-environment");
    // A sale started on the terminal itself carries Wallee's own id.
    expect(classifyTransaction({ ...base, merchantReference: "000000001" }, config)).to.equal(
      "unmatched",
    );
  });

  it("refuses a foreign currency", () => {
    expect(classifyTransaction({ ...base, currency: "EUR" }, config)).to.equal(
      "amount-mismatch",
    );
  });
});
