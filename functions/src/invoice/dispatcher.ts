// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * `billingCall` — grouped callable for the invoice/checkout/payment domain
 * (#277). Routes getInvoiceDownloadUrl /
 * closeCheckoutAndGetPayment and the admin billing tools.
 */

import { onCall } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { dispatchRpc, type RpcHandler } from "../rpc/dispatch";
import { getSameDayVisitsHandler } from "./same_day_visits";
import { getInvoiceDownloadUrlHandler } from "./get_invoice_download_url";
import { closeCheckoutAndGetPaymentHandler } from "./close_checkout_and_get_payment";
import { prepareTerminalPaymentHandler, reportTerminalApprovalHandler } from "./terminal_payment";
import {
  checkWebPaymentHandler,
  prepareBillPaymentHandler,
  prepareWebPaymentHandler,
} from "./web_payment";
import { adminMarkBillsPaidHandler } from "./mark_bills_paid";
import { adminRecordStatementImportHandler } from "./record_statement_import";
import { correctCheckoutsHandler } from "./correct_checkouts";
import { cancelVisitHandler } from "../checkout/cancel_visit";
import { addBadgeToCheckoutHandler } from "../badge/purchase";
import { diversificationMasterKey } from "../config/tag-secrets";
import { walleeAuthKey } from "../payments/wallee";

// correctCheckouts (ADR-0042) mails the corrected documents inline, like
// monthlyBillRun does — pre-acked bills never see the ack transition that
// drives the trigger-based send.
const resendApiKey = defineSecret("RESEND_API_KEY");

const HANDLERS: Record<string, RpcHandler> = {
  getInvoiceDownloadUrl: getInvoiceDownloadUrlHandler,
  closeCheckoutAndGetPayment: closeCheckoutAndGetPaymentHandler,
  // Prices a Wallee terminal attempt; reads params only, no Wallee secret.
  prepareTerminalPayment: prepareTerminalPaymentHandler,
  // The terminal approved: parks the checkout until Wallee confirms (#812).
  reportTerminalApproval: reportTerminalApprovalHandler,
  // Wallee's payment page on a person's own device (ADR-0056).
  prepareWebPayment: prepareWebPaymentHandler,
  prepareBillPayment: prepareBillPaymentHandler,
  checkWebPayment: checkWebPaymentHandler,
  // The person cancels their own visit with nothing recorded (#872).
  cancelVisit: cancelVisitHandler,
  adminMarkBillsPaid: adminMarkBillsPaidHandler,
  adminRecordStatementImport: adminRecordStatementImportHandler,
  correctCheckouts: correctCheckoutsHandler,

  addBadgeToCheckout: addBadgeToCheckoutHandler,
  // Same-day waiver preview for a kiosk badge session (#854).
  getSameDayVisits: getSameDayVisitsHandler,
};

export const billingCall = onCall(
  {
    // diversificationMasterKey: addBadgeToCheckout verifies the signed
    // badge voucher (HMAC key derived from it).
    // walleeAuthKey: the online payment callables, and the close and cancel
    // of a visit with an online payment, ask Wallee.
    secrets: [diversificationMasterKey, resendApiKey, walleeAuthKey],

    memory: "512MiB",
  },
  (request) => dispatchRpc("billing", HANDLERS, request)
);
