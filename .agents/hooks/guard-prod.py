#!/usr/bin/env python3
"""Antigravity PreToolUse guardrail for oww-maco production commands.

Mirrors Claude Code autoMode soft_deny rules: forces explicit confirmation
before running Firebase production deploys or gcloud secrets writes against
the oww-maco production project. Staging (oww-maco-staging) is unaffected.
"""

import json
import re
import sys

PROD_PROJECT_RE = re.compile(r"(?<![a-zA-Z0-9_-])oww-maco(?![a-zA-Z0-9_-])")
STAGING_PROJECT_RE = re.compile(r"(?<![a-zA-Z0-9_-])oww-maco-staging(?![a-zA-Z0-9_-])")

FIREBASE_DEPLOY_RE = re.compile(r"\bfirebase\b[^;&|\n]*\bdeploy\b")
DEPLOY_SCRIPT_PROD_RE = re.compile(
    r"(?:\bdeploy\.sh\b|\bdeploy-functions\.ts\b|\bdeploy-gateway\.ts\b|"
    r"\bdeploy-kiosk\.ts\b|\bset-min-client-version\.ts\b)[^;&|\n]*\bprod\b"
)
GCLOUD_SECRETS_WRITE_RE = re.compile(
    r"\bgcloud\b[^;&|\n]*\bsecrets\b[^;&|\n]*\b"
    r"(?:create|delete|destroy|disable|enable|update|add|"
    r"add-iam-policy-binding|remove-iam-policy-binding|set-iam-policy)\b"
)


def check_command(cmd: str) -> str | None:
    if not cmd:
        return None

    has_prod = bool(PROD_PROJECT_RE.search(cmd))
    has_staging_only = bool(STAGING_PROJECT_RE.search(cmd)) and not has_prod

    if has_staging_only:
        return None

    if FIREBASE_DEPLOY_RE.search(cmd) and has_prod:
        return (
            "Production guardrail: `firebase deploy` targets the `oww-maco` "
            "production project. Confirm before deploying."
        )

    if DEPLOY_SCRIPT_PROD_RE.search(cmd):
        return (
            "Production guardrail: deploy script targets production (`prod`). "
            "Confirm before proceeding."
        )

    if GCLOUD_SECRETS_WRITE_RE.search(cmd) and (
        has_prod or "--project" not in cmd
    ):
        return (
            "Production guardrail: `gcloud secrets` write command may target "
            "the `oww-maco` production project. Confirm before modifying secrets."
        )

    return None


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        print(json.dumps({"decision": "ask"}))
        return 0

    tool_call = payload.get("toolCall") or {}
    args = tool_call.get("args") or {}
    cmd = args.get("CommandLine") or ""

    reason = check_command(str(cmd))
    if reason:
        print(json.dumps({"decision": "force_ask", "reason": reason}))
    else:
        print(json.dumps({"decision": "ask"}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
