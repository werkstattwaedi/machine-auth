// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * `catalogCall` — grouped callable for the catalog / price-list domain (#277).
 * Routes upsertCatalogItem / getPriceListPdfUrl / previewCatalogImport /
 * applyCatalogImport, previewCatalogUpload / applyCatalogUpload and the kiosk greetings' admin methods (#872).
 */

import { onCall } from "firebase-functions/v2/https";
import { dispatchRpc, type RpcHandler } from "../rpc/dispatch";
import { upsertCatalogItemHandler } from "./upsert_catalog_item";
import { getPriceListPdfUrlHandler } from "../price_list/get_price_list_pdf_url";
import {
  previewCatalogImportHandler,
  applyCatalogImportHandler,
} from "./import_catalog";
import { applyCatalogUploadHandler, previewCatalogUploadHandler } from "./upload_catalog";
import {
  deleteGreetingIllustrationHandler,
  deleteGreetingRuleHandler,
  saveGreetingIllustrationHandler,
  saveGreetingRuleHandler,
  saveGreetingSettingsHandler,
} from "../greetings/admin_handlers";

const HANDLERS: Record<string, RpcHandler> = {
  upsertCatalogItem: upsertCatalogItemHandler,
  getPriceListPdfUrl: getPriceListPdfUrlHandler,
  previewCatalogImport: previewCatalogImportHandler,
  applyCatalogImport: applyCatalogImportHandler,
  previewCatalogUpload: previewCatalogUploadHandler,
  applyCatalogUpload: applyCatalogUploadHandler,
  saveGreetingRule: saveGreetingRuleHandler,
  deleteGreetingRule: deleteGreetingRuleHandler,
  saveGreetingIllustration: saveGreetingIllustrationHandler,
  deleteGreetingIllustration: deleteGreetingIllustrationHandler,
  saveGreetingSettings: saveGreetingSettingsHandler,
};

// 1 GiB + longer timeout: a full-catalog import parses an xlsx in memory and
// may write a few hundred docs in one call.
export const catalogCall = onCall({ memory: "1GiB", timeoutSeconds: 120 }, (request) =>
  dispatchRpc("catalog", HANDLERS, request)
);
