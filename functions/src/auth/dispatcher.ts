// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * `authCall` — grouped callable for the auth/account domain (#277).
 * Routes to createUser / requestLoginCode / verifyLoginCode / verifyMagicLink.
 */

import { onCall } from "firebase-functions/v2/https";
import { dispatchRpc, type RpcHandler } from "../rpc/dispatch";
import { resendApiKey } from "../util/resend_template";
import {
  terminalKey,
  diversificationMasterKey,
  kioskBearerKey,
} from "../config/tag-secrets";
import { createUserHandler } from "./create-user";
import { updateUserEmailHandler } from "./update-user-email";
import { grantPermissionHandler, revokePermissionHandler } from "./permission-grants";
import {
  checkAccountExistsHandler,
  checkPhoneAccountExistsHandler,
} from "./check-account-exists";
import { requestLoginCodeHandler } from "./login-code/request";
import { verifyLoginCodeHandler } from "./login-code/verify-code";
import { verifyMagicLinkHandler } from "./login-code/verify-link";
import { resolveTagHandler } from "./resolve-tag";
import { verifyTagCheckoutHandler } from "../checkout/verify_tag";
import { verifyLoginCodeKioskHandler } from "../checkout/verify_login_code_kiosk";
import { signupKioskHandler } from "../checkout/signup_kiosk";
import { sendAccountInstructionsHandler } from "../checkout/account_instructions";
import { completeOnboardingKioskHandler } from "../checkout/complete_onboarding_kiosk";
import { exchangeKioskSessionHandler } from "../checkout/exchange_kiosk_session";
import {
  getKioskElevationOptionsHandler,
  requestKioskElevationHandler,
  verifyKioskElevationHandler,
} from "../checkout/kiosk_elevation";
import { probeTagHandler } from "../checkout/probe_tag";
import { reportKioskStatusHandler } from "../device_status/handle_device_status";
import { privacyReportHandler } from "../privacy/privacy_report";
import { privacyEraseHandler } from "../privacy/erase_subject";
import { privacyTrimHandler } from "../privacy/trim";
import { statsSubjectSalt } from "../privacy/subject_key";
import { auditIdentityHandler } from "./identity-audit";
import {
  setFeatureFlagHandler,
  setUserFeatureFlagHandler,
} from "../feature_flags/feature_flags";
import { syncUsageGroupsHandler } from "../usage_groups/sync_usage_groups";
import { mcpOauthHandlers } from "../mcp/oauth/page_handlers";
import { mcpChangeHandlers } from "../mcp/change/page_handlers";
import { mcpQueryHandlers } from "../mcp/query/page_handlers";

const HANDLERS: Record<string, RpcHandler> = {
  createUser: createUserHandler,
  // Admin-only: the login e-mail moves on Auth and the doc together (ADR-0043).
  updateUserEmail: updateUserEmailHandler,
  grantPermission: grantPermissionHandler,
  revokePermission: revokePermissionHandler,
  checkAccountExists: checkAccountExistsHandler,
  checkPhoneAccountExists: checkPhoneAccountExistsHandler,
  requestLoginCode: requestLoginCodeHandler,
  verifyLoginCode: verifyLoginCodeHandler,
  verifyLoginCodeKiosk: verifyLoginCodeKioskHandler,
  signupKiosk: signupKioskHandler,
  sendAccountInstructions: sendAccountInstructionsHandler,
  completeOnboardingKiosk: completeOnboardingKioskHandler,
  exchangeKioskSession: exchangeKioskSessionHandler,
  // Kiosk step-up (ADR-0041): elevate an actsAs session for the member area.
  getKioskElevationOptions: getKioskElevationOptionsHandler,
  requestKioskElevation: requestKioskElevationHandler,
  verifyKioskElevation: verifyKioskElevationHandler,
  verifyMagicLink: verifyMagicLinkHandler,
  resolveTag: resolveTagHandler,
  verifyTagCheckout: verifyTagCheckoutHandler,
  probeTag: probeTagHandler,
  // Kiosk build version report (ADR-0045, phase 2c), kiosk-bearer gated.
  reportKioskStatus: reportKioskStatusHandler,
  // Admin-only DSAR tooling (ADR-0038). Deliberately grouped here rather
  // than a fifth dispatcher: traffic is rare, and sharing authCall's warm
  // instance beats a dedicated cold container.
  privacyReport: privacyReportHandler,
  privacyErase: privacyEraseHandler,
  privacyTrim: privacyTrimHandler,
  // Admin-only doc↔Auth consistency check + backfill (ADR-0043), driven by
  // `privacy-cli.ts audit-identity` like the DSAR tooling above.
  auditIdentity: auditIdentityHandler,
  // Admin-only: the sync report runs the Workspace group sync now (ADR-0053).
  syncUsageGroups: syncUsageGroupsHandler,
  // Admin-only: feature flags for everyone and for one account (ADR-0058).
  setFeatureFlag: setFeatureFlagHandler,
  setUserFeatureFlag: setUserFeatureFlagHandler,
  // Web app of the MCP server (ADR-0055): approval, connected apps and
  // the pages with real names. Grouped here like the DSAR tooling: rare, and
  // the approval mail needs the Resend key this function already holds.
  ...mcpOauthHandlers,
  ...mcpQueryHandlers,
  ...mcpChangeHandlers,
};

export const authCall = onCall(
  {
    // resendApiKey: login-code emails. terminalKey + master key: resolveTag +
    // verifyTagCheckout decrypt the tapped tag's PICC. kioskBearerKey: soft
    // gate for verifyTagCheckout. statsSubjectSalt: privacyErase's
    // flush-before-delete builds stats rows (ADR-0038/0039).
    // DIVERSIFICATION_SYSTEM_NAME is a defineString param (not a secret),
    // so it needs no entry here.
    secrets: [
      resendApiKey,
      terminalKey,
      diversificationMasterKey,
      kioskBearerKey,
      statsSubjectSalt,
    ],
    memory: "512MiB",
    // privacyErase/privacyTrim scan + batch-delete a subject's whole graph;
    // the callable default of 60s is too tight for a heavy subject. Login
    // traffic is unaffected by a higher cap.
    timeoutSeconds: 300,
  },
  (request) => dispatchRpc("auth", HANDLERS, request)
);
