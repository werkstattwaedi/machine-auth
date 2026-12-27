---
phase: before-functions
---

# MCP server for Claude: publish its mail, leave it switched off or set it up (#896)

This release contains the MCP server (ADR-0055): the function `mcp`, and a web
app of its own on a Hosting target of the same name. It is **off**
until `web.mcpOrigin` is set in the operations config. Deploying it switched
off needs only part 1.

**1. Publish the mail templates (both environments).** The mail contract has a
new mail, `mcp-connected`, sent after each approval. Publish from the
operations repo, which must contain its template:

```bash
npm run email:publish -- --env <staging|prod>
```

**2. Switch it on. Staging only for now.** Production waits for the security
review and the staging checks listed in ADR-0055, and for the owner's
decision. Skip this part if `web.mcpOrigin` is not wanted yet.

It changes the operations config, so it can't be done in the middle of a
deploy: answer *no* to the question that follows, do this, commit and push
the operations repo, then start the deploy again.

1. Create the site and tell this clone about it:

   ```bash
   firebase hosting:sites:create <project-id>-mcp --project <project-id>
   firebase target:apply hosting mcp <project-id>-mcp --project <project-id>
   ```

   For production, `generate-env` writes the second line's result by itself.
   Other clones that deploy staging need it once too.
2. Staging can use the site's own address. For a custom domain, connect it to
   the site in the Firebase console and wait for its certificate.
3. Let people sign in there: in the Firebase console under Authentication →
   Settings → Authorized domains add the address without `https://`, also when
   it is the site's own `<project-id>-mcp.web.app`. If the browser API key is
   limited to certain websites (Google Cloud console → Credentials), add it
   there, too.
4. In the operations repo set `web.mcpOrigin` to the address, without a path
   and without a slash at the end, for example
   `https://oww-maco-staging-mcp.web.app`. Staging's value goes into
   `config.staging.jsonc`. When `config.jsonc` (production) gets a value,
   `config.staging.jsonc` and `config.local.jsonc` must have their own, or
   they inherit production's; the same goes for `web.mcpAccountDomains`, the
   mail domains whose accounts may use it (empty lets every admin in; check
   `MCP_ACCOUNT_DOMAINS` in `functions/.env.<project-id>` before the deploy).
   `web.adminDomain` is where the sign-in page sends
   an admin whose account has no Google sign-in yet.

**Check:** `deploy.sh` says "Hosting (hosting:checkout,hosting:admin,hosting:mcp)"
when it is switched on, and "Leaving out the MCP site" when not. After the
deploy, switched on:

```bash
curl -s <web.mcpOrigin>/.well-known/oauth-protected-resource/mcp   # names <web.mcpOrigin>/mcp
curl -si -X POST <web.mcpOrigin>/mcp | head -1                     # 401
curl -s <web.mcpOrigin>/version.json                               # the release just deployed
```

Then open the address in a browser and sign in with Google as an admin: the
list of connected apps appears. An error that names an unauthorized domain
means step 3 is missing. The browser console must show no refused content
(content security policy): Google's real window can't be tested locally.

Switched off, the function's own address answers 503. The TTL policies on the
`mcp*` collections ship with the indexes:
`gcloud firestore fields ttls list --project <project-id>`.

**Already done?** Part 1: the template `<env>-mcp-connected` exists in Resend.
Part 2: the `curl` calls answer as above.

**Without it:** without part 1 nobody is told about a new connection, which is
one of the safeguards of the approval; don't switch it on. Without part 2 the
server stays off and nothing else changes.
