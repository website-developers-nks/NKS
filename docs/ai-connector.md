# AI connector (admin MCP server)

For admins who connect an AI assistant to the dashboard, and for whoever deploys the site.

## What it is

The site runs a remote [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server at:

```
<PUBLIC_BASE_URL>/api/mcp
```

For example `https://www.nksecurities.com/api/mcp`. An AI assistant that supports remote MCP servers (Claude, ChatGPT, Claude Code, Cursor, VS Code, MCP Inspector) can connect to it and do dashboard work for you: find people, check onboarding progress, read sent emails, manage user groups, and email a person or a group.

The AI always acts **as you**:

- You sign in with your normal admin email, password and emailed code, then approve access on a consent page.
- It has exactly your permission group's permissions, checked fresh on every call. If your permissions change, the AI's change with them on its next call.
- Everything it does is in the audit log as "<your name> (via <AI app>)". Emails it sends show "Sent via AI (<app>)" in Sent Emails.
- Nothing that sends an email happens without a preview first (see [Preview, then confirm](#preview-then-confirm)).

The AI **can never**:

- delete users, change permissions or permission groups, create admins, change passwords, or expire onboardings;
- see onboarding answers, onboarding documents or their names, onboarding links or keys, OTPs or passwords;
- change Google Sheets, Google Drive or Slack settings;
- add attachments (add those in the dashboard).

## What the AI can do

Read (needs the "Read only" or "Read and actions" choice):

| Tool | Needs one of |
|---|---|
| `whoami`: who you are, your permissions, which tools you have | (none) |
| `search_users`, `get_user` | Manage Users, Email Users |
| `list_user_groups`, `get_user_group` | Manage Users, Email Users |
| `list_onboardings` | View Onboarding List, View Onboarding Results, Manage Onboardings |
| `get_onboarding_progress` (field labels filled/missing, never answers) | View Onboarding List, View Onboarding Results |
| `list_email_templates` | Manage Onboardings, Manage Users, Email Users |
| `list_conversations`, `list_sent_emails`, `get_sent_email` | Email Users |
| `list_notifications` | View Notifications |
| `search_audit_logs` | View Audit Logs |

Actions (need "Read and actions"):

| Tool | Needs one of |
|---|---|
| `create_user` (non-admin only), `create_user_group`, `update_user_group`, `add_group_members`, `remove_group_member` | Manage Users |
| `set_group_fields`, `set_member_values` | Manage Users, Email Users |
| `preview_email_to_user` → `send_email_to_user` | Email Users |
| `preview_group_email` → `send_group_email` | Email Users |
| `cancel_scheduled_email`, `enable_replies` | Email Users |
| `preview_onboarding_invite` → `send_onboarding_invite` | Manage Onboardings |
| `preview_onboarding_reminder` → `send_onboarding_reminder` | Manage Onboardings |
| `mark_notifications_read` | View Notifications |

A tool you can't use is not shown to the AI at all. There are also four ready-made prompts: `onboarding_status_report`, `email_group`, `reply_to_group_email`, `remind_pending_onboardings`.

Notes for the AI's answers:

- Times come back in UTC and in India Standard Time (IST). A scheduled send (`sendAt`) must include a time-zone offset, for example `2027-01-05T09:30:00+05:30`.
- The error text of Google Sheets / Drive sync failures is not given to the AI (it can contain document names); open Notifications in the dashboard for the details.
- Audit log entries about documents show only "document", never the file name.

## Permissions

1. An admin with **Manage Permissions** opens the Permissions page and turns on **Use AI connector** for a permission group. No group has it by default. Start with one group (HR).
2. Admins in that group can now connect an AI app. What the AI can do is still limited by the group's other permissions.

When connecting, you choose one of two scopes on the consent page:

- **Allow read-only**: OAuth scope `admin.read`. Only the read tools.
- **Allow read and actions**: scopes `admin.read admin.write`. Read tools plus actions.

## Preview, then confirm

Every email, onboarding invite and reminder is a two-step call:

1. A `preview_*` tool checks everything a send would check, renders the email exactly as it will go out (subject, recipients, CC/BCC, body, schedule in IST, thread), and returns a confirmation token valid for **15 minutes**.
2. The AI must show you the preview and call the matching `send_*` tool with that token only after you agree. The send uses what was previewed; the AI cannot change it in between. A token works once. If a send times out and the AI retries with the same token, it gets the first result back; no second email goes out.

Before a preview the AI asks you about optional items (extra message, subject, CC, BCC, subtitle, schedule). Each preview also lists what will **not** be included (for example "No documents or attachments", "No CC"), and the AI reads that out and waits for your yes.

If the group changed after the preview (someone removed or added), the send refuses and names the people affected. Preview again.

`cancel_scheduled_email` has no token (it stops a send rather than causing one), but the AI is told to ask you first.

## Limits

| What | Limit |
|---|---|
| Calls to `/api/mcp` per connected app | 120 per minute, 2,000 per day |
| Calls to `/api/mcp` per IP address | 600 per minute |
| Confirmed sends per admin | 20 per hour (a group email counts as one) |
| Request body to `/api/mcp` | 1 MB |
| One tool call | stopped after 20 seconds |
| `/api/mcp/oauth/authorize` | 30 per minute per IP |
| `/api/mcp/oauth/token` | 60 per minute per IP |
| `/api/mcp/oauth/register` | 10 per hour per IP |
| `/api/mcp/oauth/revoke` | 60 per minute per IP |
| `/api/mcp/oauth/decision` (consent) | 20 per minute per admin |
| Connection | 1 hour to 30 days, chosen on approval, default 1 day |
| Access token | 1 hour (never past the connection's end) |
| Refresh token | 30 days, replaced on every use (never past the connection's end) |
| Login on the consent page | 10 minutes to finish |

Group emails that don't all go out within the request are sent by the scheduled-email cron within about 5 minutes; the AI's result says how many went now and how many will follow.

## Connecting

Copy the connector URL from **Connected AI apps** on the dashboard home page (`administrator.html`), or use `<PUBLIC_BASE_URL>/api/mcp`.

When the app opens the sign-in page: sign in with your admin email and password, enter the emailed code, check the app name and "will be sent back to …" host, pick how long to **Keep connected for** (1 hour, 1 day, 7 days or 30 days; 1 day is preselected), then choose **Allow read-only**, **Allow read and actions** or **Deny**. If you are already signed in to the dashboard in that browser, you go straight to the consent step. Signing in here does not sign you out of the dashboard on other devices.

### Claude (claude.ai web, desktop and mobile)

Source: [Add a connector that isn't in the directory](https://claude.com/docs/connectors/custom/add-unlisted.md).

- **Team or Enterprise plan:** an Owner opens **Organization settings > Connectors**, chooses **Add** → custom connector (type **Web** if asked), enters the connector URL, keeps the sign-in settings marked **Detected** (OAuth, automatic registration), and clicks **Add**. Each admin then opens their connectors list, finds the custom connector, clicks **Connect** and signs in.
- **Free, Pro, Max or Ultra plan:** open the Connectors directory, **Add** → **Add custom connector**, enter the URL, **Add**, then **Connect**.

Leave the OAuth client ID and secret empty. This server supports Dynamic Client Registration, which Claude uses when the server does not offer Client ID Metadata Documents.

### ChatGPT

Source: [ChatGPT Developer mode](https://developers.openai.com/api/docs/guides/developer-mode.md), [Apps SDK authentication](https://developers.openai.com/apps-sdk/build/auth).

- Users: open ChatGPT Plugins (`chatgpt.com/plugins`), the **+** button, **Add custom MCP server**, enter a name and the connector URL, choose **OAuth**, accept the warning and create it. On older menus this is **Settings → Apps → Advanced settings → Developer mode**, then **Create**.
- Business / Enterprise / Edu workspaces: a workspace admin may first need to allow custom MCP servers (workspace permissions apply), or can add it for everyone under **Plugins → Add → Create MCP plugin**.
- ChatGPT asks you to approve write actions in the chat by default; the tool annotations tell it which tools only read.

Menu names in ChatGPT change often; if they differ, follow the linked OpenAI page.

### Claude Code

```
claude mcp add --transport http nks-admin <PUBLIC_BASE_URL>/api/mcp
```

Then run `/mcp` inside Claude Code, pick `nks-admin` and authenticate. Your browser opens the sign-in page. Claude Code receives the code on a `http://localhost:<port>/callback` address, so production needs `MCP_ALLOW_LOCALHOST_REDIRECTS=true`.

### Other local tools (Cursor, VS Code, MCP Inspector)

Add a remote / HTTP (Streamable HTTP) MCP server with the connector URL. These tools also receive the sign-in result on a `http://localhost` or `http://127.0.0.1` port, so they need `MCP_ALLOW_LOCALHOST_REDIRECTS=true`. To test with MCP Inspector: `npx @modelcontextprotocol/inspector`, transport "Streamable HTTP", URL = connector URL, then "Connect" and follow the OAuth flow.

## Disconnecting

- **Your own apps:** dashboard home → **Connected AI apps** → **Disconnect** on the app's row. The app's access and refresh tokens stop working immediately (its next call gets 401) and `ai.revoked` is written to the audit log. To use it again, connect again.
- **Anyone's apps:** admins with Manage Permissions also see **All connected AI apps** and can disconnect any of them.
- **Deleting or demoting an admin disconnects their AI apps.** When an admin is deleted, stops being an admin, or is moved to a permission group without **Use AI connector**, every app they connected is disconnected at once (tokens revoked, `ai.revoked` written with the reason). Making them an admin again does not bring the old connections back: they must connect again.
- If **Use AI connector** is removed from a group itself, its members' apps are refused while the group lacks it (every call re-reads permissions) but are not disconnected; adding the permission back restores them. Disconnect them on **All connected AI apps** if they should not come back.
- A connection whose admin no longer exists (from before this was automatic) shows as **Deleted admin** on **All connected AI apps** and can be disconnected there.
- **Connections end on their own** at the time chosen on the consent page. After that the app's calls get 401 and its refresh fails with `invalid_grant`; connect again from the app to continue (you pick a new duration). Expired connections stay on **Connected AI apps** marked **Expired** in the **Expires** column until you disconnect them. Reconnecting the same app replaces the old connection and its end time.
- Reusing an old refresh token after it was replaced (outside a 30-second grace window for parallel refreshes) ends that sign-in and writes `ai.token_reuse_detected`.

To see what AI apps did: Audit logs page, category **AI**, or tick **via AI**.

## Kill switch

`MCP_ENABLED=false` (the default) turns the whole connector off: `/api/mcp` and `/api/mcp/oauth/*` answer `503 {"error": "AI connector is turned off"}`. The discovery documents (`/.well-known/oauth-*`) are still served so AI apps can show a clear error. Grants and tokens are kept; setting it back to `true` restores them (tokens that expired meanwhile need a refresh or a new sign-in).

## Configuration

Environment variables (see `backend/.env.example`):

| Variable | Meaning |
|---|---|
| `MCP_ENABLED` | `true` to turn the connector on. Default `false`. |
| `PUBLIC_BASE_URL` | The public site address, e.g. `https://www.nksecurities.com`. Required when `MCP_ENABLED=true`. It becomes the OAuth issuer, the consent page origin and the resource `<PUBLIC_BASE_URL>/api/mcp`. Use the exact host people reach the site on (with or without `www`), because AI apps compare it exactly. |
| `MCP_REDIRECT_ALLOWLIST` | Comma-separated redirect URIs AI apps may register. An entry is an exact URI, or an `https://host/path/` prefix when it ends with `/`. Any other redirect is refused with `invalid_redirect_uri`. |
| `MCP_ALLOW_LOCALHOST_REDIRECTS` | `true` lets local tools register `http://localhost:<any port>/…` and `http://127.0.0.1:<any port>/…`. Default `false`; production `true` (Claude Code, Cursor, VS Code, MCP Inspector need it). |
| `CORS_ORIGINS` | Must include the origin of `PUBLIC_BASE_URL`; the consent page calls `/api/mcp/oauth/*` (including its own sign-in) from it. |

Default allowlist (in `.env.example`):

```
MCP_REDIRECT_ALLOWLIST=https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback,https://chatgpt.com/connector_platform_oauth_redirect,https://chatgpt.com/connector/oauth/
```

Where each value comes from (checked 2026-12-29):

| Value | Source | Status |
|---|---|---|
| `https://claude.ai/api/mcp/auth_callback` | [Claude: Authentication for connectors, "Callback URLs"](https://claude.com/docs/connectors/building/authentication.md): "For the hosted Claude apps, which are claude.ai on the web, Desktop, mobile, and Cowork, register exactly this redirect URI". | Verified. |
| `https://claude.com/api/mcp/auth_callback` | Anthropic's earlier help-center article said the callback "may change to https://claude.com/api/mcp/auth_callback in the future". The current connector docs list only the claude.ai URL. | Kept so a future move does not break sign-in. **Confirm before production.** |
| `https://chatgpt.com/connector_platform_oauth_redirect` | [OpenAI Apps SDK: Authentication](https://developers.openai.com/apps-sdk/build/auth): the stable redirect URI, used when the authorization server supports RFC 9207 issuer identification, and still used by older connections. | Verified. |
| `https://chatgpt.com/connector/oauth/` (prefix) | Same page: when the authorization server does not return RFC 9207 `iss` in its authorization responses, ChatGPT uses `https://chatgpt.com/connector/oauth/{callback_id}`. This server does not return `iss` yet, so ChatGPT will use this form. | Verified. The prefix allows any callback id on chatgpt.com under that path only. |
| Loopback (`http://localhost:<port>/callback`, `http://127.0.0.1:<port>/callback`) | Same Claude page: Claude Code "uses an RFC 8252 loopback redirect on an ephemeral port"; match both hosts with the port ignored. | Covered by `MCP_ALLOW_LOCALHOST_REDIRECTS=true`. |

## Deployment notes

- **Node 22.12 or later.** `marked` (the Markdown converter for email bodies) is an ES module loaded with `require()`, which works without flags from Node 22.12. Vercel's default Node 22.x runtime meets this; do not pin an older version.
- **Public clients only.** Clients register with `token_endpoint_auth_method: none` and must use PKCE with `S256`. No client secrets are issued.
- **Routing.** `vercel.json` rewrites `/.well-known/(oauth-.*)` and `/api/(.*)` to the Express function. `mcp-authorize.html` is served as a static page with `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'` and `Referrer-Policy: no-referrer`; the other pages keep their headers through a negative-lookahead rule.
- **Rate-limit store** is in memory per Vercel instance; the daily and send caps are counted in Mongo so they hold across instances.
- **Clients create registrations.** Claude registers a new client on each fresh connection. Registrations with no grant are deleted after 30 days.

## Release checklist

Ship with `MCP_ENABLED=false`, then:

1. **Vercel preview, MCP Inspector:** set `MCP_ENABLED=true`, `PUBLIC_BASE_URL=<preview URL>`, the allowlist and `MCP_ALLOW_LOCALHOST_REDIRECTS=true` on a preview deployment; add the preview origin to `CORS_ORIGINS`. Give a test admin's group **Use AI connector**. Connect MCP Inspector, sign in, list tools, call `whoami`.
2. **Vercel preview, real clients with the test admin:** connect Claude, ChatGPT and Claude Code; run a preview → send to a test address; disconnect in the dashboard and check the next call fails.
3. **Production:** set the same variables with the production `PUBLIC_BASE_URL`, enable **Use AI connector** for HR only, then add the connector in the organisation's AI admin settings.

### Post-deploy checks (only possible on a Vercel deployment)

These were not tested locally; check each on the first preview:

- [ ] `curl -I <preview>/mcp-authorize.html` shows `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'` and `Referrer-Policy: no-referrer`, and not the site-wide `SAMEORIGIN` header.
- [ ] `curl -I <preview>/index.html` still shows `X-Frame-Options: SAMEORIGIN` and `Referrer-Policy: strict-origin-when-cross-origin` (Vercel accepted the negative-lookahead `source` in `vercel.json`).
- [ ] `curl <preview>/.well-known/oauth-protected-resource/api/mcp` and `curl <preview>/.well-known/oauth-authorization-server` return JSON (through the rewrite, not the static 404 page), with `resource` = `<preview>/api/mcp`.
- [ ] `curl -X POST <preview>/api/mcp` returns `401` with `WWW-Authenticate: Bearer resource_metadata="…", scope="admin.read admin.write"`.
- [ ] The issuer in the authorization server metadata and the `authorization_servers` entry in the resource metadata are both `https://<host>/` (with a trailing slash, the same string). Check that Claude, ChatGPT and Claude Code all accept the trailing slash (sign-in completes).
- [ ] Connecting from **Claude**, **ChatGPT** and **Claude Code** each completes sign-in and lists tools (public client, DCR, PKCE). For ChatGPT, check which redirect it registers (look at the `mcpclients` collection) and that it matches the allowlist.
- [ ] The consent page's "Allow read and actions" button appears for each client (each asks for both scopes).
- [ ] The token endpoint answers well under 10 seconds (Claude's limit) on a cold start.
- [ ] With `MCP_ENABLED=false`, `/api/mcp` returns `503` and the discovery documents still load.
