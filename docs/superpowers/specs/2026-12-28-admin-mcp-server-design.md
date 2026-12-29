# Admin MCP server — design

Date: 2026-12-28
Status: draft for approval

## 1. Intent

NK Securities admins (HR, mostly) do repetitive dashboard work: find people, check who has not finished onboarding, email a person or a group, reply in an earlier thread, manage groups. The click path is long (the user called the group-reply flow "very complex"). The organisation already uses a hosted AI assistant. A **remote MCP server** lets that assistant do this work on an admin's behalf, from a plain request such as "email every intern in the Jan'27 group who hasn't submitted onboarding and remind them".

Success: an admin adds one connector, approves access once, and can then ask the AI to look things up and send emails, with the same permissions they have in the dashboard, every action visible in the audit log, and nothing irreversible happening without them seeing it first.

## 2. Goals, non-goals, anti-goals

Goals
- Remote MCP server reachable at `https://<site>/api/mcp`, compliant with MCP protocol `2025-11-25` (and the older versions the SDK supports), Streamable HTTP transport.
- Standard MCP authorization (OAuth 2.1 + PKCE + dynamic client registration) so any compliant hosted client (Claude, ChatGPT, Cursor, VS Code, MCP Inspector) can connect without per-client work.
- The AI acts **as the signed-in admin**: their permission group is checked on every tool call, using the same permissions the dashboard uses.
- Read tools: users, groups, onboarding status and progress, sent emails and delivery, conversations, templates, notifications, audit logs.
- Action tools: email a person or a group (new, reply, per-member CC, scheduled), cancel scheduled emails, enable replies on old group emails, create and edit groups, add plain (non-admin) users, send onboarding invites and reminders.
- Every action is previewed before it happens and is written to the audit log as done "via AI".
- Admins can see and revoke their connected AI apps in the dashboard; there is a global off switch.

Non-goals (v1)
- Attachments through the AI. Binary upload through MCP clients is unreliable and Vercel caps request bodies at 4.5 MB. The AI tells the admin to add attachments in the dashboard. (Revisit in v2.)
- MCP resources and sampling. Tools and a few prompts only.
- A separate deployment. It ships inside the existing Vercel project.
- Client ID Metadata Documents (CIMD). Dynamic client registration is enough for current clients; CIMD is a v2 item.

Anti-goals (would make it a failure even if it works)
- The AI can do something the admin could not do in the dashboard.
- Onboarding form answers, uploaded documents, ID numbers, bank details or exports reach the AI.
- An email, invite or reminder goes out that the admin never saw.
- Deleting users, changing permissions, creating admins, expiring onboardings, changing passwords, or Sheets/Drive/Slack settings become possible through the AI.
- The existing dashboard or REST API changes behaviour.
- Tokens are stored in plain text, or a leaked token works forever.

## 3. Constraints (from the project)

- Express 5 + Mongoose 9 TypeScript app (`backend/src/app.ts`), deployed as one Vercel function `api/index.ts`, `maxDuration` 30 s, request body ≤ 4.5 MB. Rewrites send `/api/(.*)` to the function (`vercel.json`).
- Node 22 locally; Vercel default runtime.
- Admin login today: email + password, then emailed OTP, then a `admin-auth` httpOnly cookie, `SameSite=strict` by default, session 7 days (`lib/admin-session.ts`, `/api/admin/login`, `/api/admin/verify-login-otp`).
- Permissions: 15 values in `permission-group.model.ts`; each admin has one permission group. Route guards: `requireAdminAuth`, `requirePermission(...)` (`middleware/admin-auth.middleware.ts`).
- Most admin logic lives inline in route handlers in `routes/admin.router.ts` (~4,200 lines); some is in services (`scheduled-email.service.ts`, `audit-log.service.ts`, `email-recovery.service.ts`, `admin-attachment.service.ts`, `onboarding*.service.ts`).
- Global rate limiter: 100 requests/minute **per IP** (`app.ts`). Hosted AI clients call from shared egress IPs, so MCP traffic must not use that limiter.
- Global CORS allows only `CORS_ORIGINS`. Browser-based MCP clients need permissive CORS on MCP/OAuth endpoints.
- Email sending: `ScheduledEmail` records, claim lock, in-request send budget 15 s, cron at `/api/cron/scheduled-emails` every 5 minutes as a fallback. Every send is also recorded in `EmailLog`.
- Audit log: `AuditLog` model with categories/actions enums, 180-day TTL, `recordAudit()`.
- House rules: no code comments; frontend commits use relative `/api/...` (`API_BASE` swap when staging); exact-version pins for new dependencies; asset cache-busting via `frontend/bump-asset-version.sh`.
- Personal data: onboarding answers and documents are sensitive and must stay out of AI context.

## 4. Approaches considered

**How tools reach the admin logic**

| | Approach | Trade-off |
|---|---|---|
| A (picked) | **Shared services.** Move the logic of each endpoint a tool needs out of `admin.router.ts` into service functions (`services/admin/*.service.ts`) that take `(actor, input)` and return plain data or throw typed errors. Both the REST route and the MCP tool call the same function. | Some refactoring of the router, guarded by the existing regression suites. One source of truth: the AI can never drift from the dashboard. Fast, in-process, no extra function invocations. |
| B | **Loopback HTTP.** MCP tools call the existing REST endpoints over HTTP with the MCP token as a bearer. | No refactor, but every tool call becomes two Vercel invocations (double cost, double latency, both inside 30 s), needs a self-URL, and response shapes are tuned for the UI rather than the AI. |
| C | **Separate MCP service** (own project) calling the REST API. | New deployment, new secrets, same double-hop problem; nothing gained. |

Picked **A**, because the user handed over the how ("follow all recommended steps") and A is the only option that keeps one source of truth without doubling cost. The refactor is limited to the endpoints listed in §7.

**Who issues tokens**

| | Approach | Trade-off |
|---|---|---|
| A (picked) | **The site is its own OAuth authorization server**, built on the MCP SDK's `mcpAuthRouter` with a Mongo-backed `OAuthServerProvider`. The sign-in step reuses the existing admin login (password + emailed code). | All in one place, works with dynamic registration, which hosted clients require. |
| B | Google Workspace as the identity provider. | Google does not support dynamic client registration, so a proxy authorization server is needed anyway; admin accounts are app accounts with their own passwords, not Google identities. |
| C | Personal access tokens pasted into the client. | Hosted clients (Claude organisation connectors) expect OAuth; tokens get copied around; no consent screen. |

## 5. Architecture

```
AI client ──HTTPS──> /api/mcp                (Streamable HTTP, stateless, JSON responses)
            │             └─ bearer token check → McpContext {admin, permissions, scopes, grant, client}
            │                   └─ tool handler → services/admin/*.service.ts → Mongo / email engine
            ├──> /.well-known/oauth-protected-resource/api/mcp
            ├──> /.well-known/oauth-authorization-server
            └──> /api/mcp/oauth/{register,authorize,token,revoke}
browser  ──> /mcp-authorize.html  (login if needed + consent) ──> /api/mcp/oauth/decision
```

New backend files (names are a guide; the builder may adjust):
- `src/mcp/server.ts` — builds an `McpServer` per request, registers tools and prompts for the given `McpContext`.
- `src/mcp/router.ts` — Express router: CORS, MCP rate limiter, bearer auth, POST `/api/mcp` handler; GET/DELETE return 405 (stateless).
- `src/mcp/auth/provider.ts` — `OAuthServerProvider` implementation on Mongo.
- `src/mcp/auth/clients-store.ts` — `OAuthRegisteredClientsStore` on Mongo with redirect-URI allowlist.
- `src/mcp/auth/decision.router.ts` — consent endpoints used by `mcp-authorize.html`.
- `src/mcp/tools/*.ts` — one file per area: `identity`, `users`, `groups`, `onboarding`, `emails`, `audit`, `notifications`.
- `src/mcp/prompts.ts`.
- `src/mcp/confirmations.ts` — preview/confirm tokens.
- `src/mcp/errors.ts` — maps service errors to MCP tool errors.
- `src/db/models/mcp-client.model.ts`, `mcp-auth-request.model.ts`, `mcp-auth-code.model.ts`, `mcp-token.model.ts`, `mcp-confirmation.model.ts`.
- `src/services/admin/*.service.ts` — extracted logic (§7).

New frontend files:
- `frontend/mcp-authorize.html` + `frontend/js/mcp-authorize.js`.
- A "Connected AI apps" card on `administrator.html` (+ `js/admin.js`).

New dependencies, exact pins: `@modelcontextprotocol/sdk` `1.32.3` (latest, 2026-12-17) and `zod` at the exact current version compatible with the SDK's peer range (`^3.25 || ^4.0`).

## 6. Authorization (OAuth 2.1)

### 6.1 Discovery
- `GET /.well-known/oauth-protected-resource/api/mcp` (and `/.well-known/oauth-protected-resource`) → RFC 9728 metadata: `resource` = `${PUBLIC_BASE_URL}/api/mcp`, `authorization_servers` = [`${PUBLIC_BASE_URL}`], `scopes_supported` = `["admin.read","admin.write"]`, `resource_name` = "NK Securities Admin".
- `GET /.well-known/oauth-authorization-server` → RFC 8414 metadata from `mcpAuthRouter`: endpoints under `/api/mcp/oauth/*`, `code_challenge_methods_supported: ["S256"]`, `grant_types_supported: ["authorization_code","refresh_token"]`, `token_endpoint_auth_methods_supported: ["none"]`. Only public clients with PKCE are registered (no client secrets are issued or stored), so `none` is the only method advertised.
- Unauthenticated calls to `/api/mcp` return 401 with `WWW-Authenticate: Bearer resource_metadata="<url>", scope="admin.read admin.write"`. Both scopes are asked for so one sign-in covers the write tools without a step-up; the admin can still untick write on the consent page. Calls whose token lacks a needed scope return 403 with `error="insufficient_scope"`.
- `vercel.json`: add rewrite `{"source": "/.well-known/(oauth-.*)", "destination": "/api"}` before the `/api/(.*)` rule; the Express app serves those paths.
- New env: `PUBLIC_BASE_URL` (e.g. `https://www.nksecurities.com`), required when `MCP_ENABLED=true`.

### 6.2 Client registration
- Dynamic client registration (RFC 7591) at `/api/mcp/oauth/register` via the SDK handler, backed by `McpClient` collection (`clientId`, optional hashed secret, `clientName`, `redirectUris`, `createdAt`, `lastUsedAt`).
- Redirect URIs must match `MCP_REDIRECT_ALLOWLIST` (comma-separated exact URIs or `https://host/` prefixes). The user chose Claude, ChatGPT and local tools. Production allowlist: Claude (`https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`), ChatGPT (`https://chatgpt.com/connector_platform_oauth_redirect`, and the `https://chatgpt.com/` redirect prefix ChatGPT documents at build time), and loopback redirects `http://localhost:<any port>/…` and `http://127.0.0.1:<any port>/…` (Claude Code, Cursor, VS Code, MCP Inspector) with `MCP_ALLOW_LOCALHOST_REDIRECTS=true` in production. Registration with any other redirect is rejected `invalid_redirect_uri`. The builder verifies each vendor's current callback URL against its documentation before release.
- Registration is rate-limited (10/hour/IP) and unregistered clients older than 30 days with no grant are deleted by a TTL index.

### 6.3 Authorization flow
1. Client → `GET /api/mcp/oauth/authorize?response_type=code&client_id&redirect_uri&code_challenge&code_challenge_method=S256&scope&state&resource`. The SDK validates client, redirect and PKCE parameters and calls `provider.authorize()`.
2. `provider.authorize()` stores an `McpAuthRequest` (random 32-byte id, client, redirect, challenge, requested scopes, state, resource, expires in 10 minutes) and redirects to `/mcp-authorize.html?request=<id>`.
3. `mcp-authorize.html`:
   - calls `GET /api/mcp/oauth/requests/:id` (public fields: client name, redirect host, requested scopes, expiry; 404 if missing/expired/used);
   - calls `GET /api/admin/auth`; if this browser already has a valid dashboard session, uses it;
   - otherwise shows the same two-step login (email + password, then emailed code) but through new endpoints `/api/mcp/oauth/login` and `/api/mcp/oauth/verify-otp`, which reuse the existing password and OTP checks, limits and audit entries, and on success attach the verified admin to the `McpAuthRequest` (10-minute consent session cookie scoped to `/api/mcp/oauth`) **without** touching `user.authKey`. Reason: the dashboard login replaces `authKey`, so reusing it would sign the admin out of the dashboard on their other devices;
   - shows the consent screen (below).
4. Consent screen shows: app name, "will be sent back to <redirect host>", the signed-in admin's name/email, the admin's permission group, and two choices:
   - **Allow read-only** (`admin.read`)
   - **Allow read and actions** (`admin.read admin.write`) — only shown if the client requested `admin.write` or no scope.
   - **Deny**
   plus a fixed list of what is never available (deleting users, permissions, onboarding answers and documents).
5. `POST /api/mcp/oauth/decision` `{requestId, decision: "allow"|"deny", scopes}` with either the dashboard cookie or the consent session. Checks: the admin is authenticated by one of the two; the admin's permission group includes `use_ai_connector` (new permission, §6.6); request exists, not expired, not used; `Origin` header equals `PUBLIC_BASE_URL` origin. On allow: marks request used, creates or updates the `McpGrant` (admin + client, granted scopes), creates an `McpAuthCode` (random, stored hashed, 60 s TTL, single use, bound to client, redirect, challenge, resource, scopes, grant), audits `mcp.connected`, returns `{redirect: "<redirect_uri>?code=…&state=…"}`. On deny: returns redirect with `error=access_denied`.
6. Client → `POST /api/mcp/oauth/token` (`authorization_code` + `code_verifier`). The SDK verifies PKCE using `challengeForAuthorizationCode`; the provider exchanges the code: single use (deleted atomically), client and redirect must match, `resource` (if sent) must equal the MCP resource URL.

### 6.4 Tokens
- Opaque random tokens (32 bytes, base64url), prefixed `nksa_` (access) and `nksr_` (refresh) so leaks are recognisable. Stored only as SHA-256 hashes in `McpToken` (`hash`, `kind`, `grant`, `admin`, `client`, `scopes`, `expiresAt`, `revokedAt`, `lastUsedAt`, `familyId`). TTL index on `expiresAt`.
- Access token: 1 hour. Refresh token: 30 days, rotated on every use; reuse of an already-rotated refresh token revokes the whole family (theft detection).
- A token is valid only while: not expired, not revoked, its grant is active, the admin still exists, is still an admin, and still has `use_ai_connector`. Permissions are **not** copied into the token; they are read fresh on every call.
- `audience`: tokens are bound to the MCP resource URL; the bearer check rejects tokens issued for another resource.
- Revocation endpoint (RFC 7009) via SDK handler.
- Connection lifetime: the consent page asks "Keep connected for" (1 hour, 1 day, 7 days, 30 days; 1 day preselected) and the decision POST sends `duration: '1h'|'1d'|'7d'|'30d'` (missing means `1d`, anything else is `400 invalid_duration`). On allow the grant stores `duration` and `expiresAt = now + duration`; re-approval sets a fresh value. Issued tokens never outlive the grant (access `min(now+1h, grant.expiresAt)`, refresh `min(now+30d, grant.expiresAt)`, `expires_in` reflects the capped access lifetime). After `expiresAt` the bearer check answers 401 `invalid_token` and refresh or code exchange fails with `invalid_grant`, so the admin must reconnect. Grants without `expiresAt` (older records) never expire. `ai.connected` meta records `duration`, `whoami` returns `connectionExpiresAt`, and the dashboard card shows an Expires column (IST, or "Expired"; expired grants stay listed and can still be disconnected).
- Grants end when: the connection reaches its chosen `expiresAt`; the admin revokes in the dashboard; another admin with `manage_permissions` revokes it; the admin is deleted or loses admin; `MCP_ENABLED` is false (all calls refused, data kept).

### 6.5 Bearer check on `/api/mcp`
Looks up the token hash, loads admin + permission group, builds `McpContext {admin, permissions, scopes, grantId, clientId, clientName, requestId}`, updates `lastUsedAt` at most once per minute (throttled write). Uses the SDK's `requireBearerAuth` with a custom verifier or an equivalent middleware.

### 6.6 New permission
Add `Permission.UseAiConnector = 'use_ai_connector'`, label "Use AI connector". Existing groups do not get it automatically; an admin with Manage Permissions turns it on per group in the existing Permissions page. This is the org-level opt-in.

## 7. Shared services to extract

Each function signature: `(actor: AdminActor, input) => Promise<result>`, where `AdminActor = {admin: IUser, permissions: Permission[], via?: {kind: 'mcp', clientName, grantId}}`. Services check permissions themselves (`assertPermission(actor, ...)`) using the **same** permission sets the routes use today, throw `ServiceError(status, message, reason)` and return plain objects. The REST route becomes: parse request → call service → `res.status().json()`. Response shapes of existing REST endpoints must not change.

| Service function | Extracted from route (permissions unchanged) |
|---|---|
| `users.searchUsers` | `GET /user-directory` (ManageUsers or EmailUsers) |
| `users.getUser` | `GET /users` + per-user lookups (ManageUsers or ManagePermissions for the full list; EmailUsers sees directory fields only) |
| `users.createPlainUser` | `POST /create-user` with `isAdmin=false` only (ManageUsers) |
| `groups.list/get/create/update/addMembers/removeMember/setFields/setMemberValues` | `/user-groups*` (as today; `PUT /user-groups/:id/fields` is ManageUsers or EmailUsers). `setMemberValues` is a merge on top of the same validation the PUT uses |
| `emails.listForUser/getForUser/threadsForUser/cancelForUser` | `/users/:id/emails*`, `/users/:id/threads` (EmailUsers) |
| `emails.sendToUser` | `POST /users/:id/send-email` (EmailUsers) |
| `emails.sendToGroup/listForGroup/cancelForGroup/recoverForGroup` | `/user-groups/:id/send-email`, `/emails`, `/cancel`, `/recover` (EmailUsers) |
| `emails.cancelBatch` | `POST /email-batches/:batchId/cancel` (EmailUsers) |
| `templates.list` | `GET /message-templates` |
| `onboarding.list` | `GET /onboardings` (ViewOnboardingList / ViewOnboardingResults / ManageOnboardings) |
| `onboarding.progress` | `GET /onboardings/:id/progress` — **section completion only**, no answers |
| `onboarding.invite` | `POST /register-onboarding` without attachments (ManageOnboardings) |
| `onboarding.remind` | `POST /onboardings/:id/remind` (ManageOnboardings) |
| `notifications.list/markRead` | `/notifications*` (ViewNotifications) |
| `audit.list/meta` | `/audit-logs*` (ViewAuditLogs) — already in `audit-log.service.ts` |

Not extracted and not exposed: `/onboardings/:id/data`, `/docs/*/download`, `/export`, `/register-data`, `/expire`, `/users/:id` DELETE, `/users/:id/permission-group`, `/permission-groups*`, `/sheets*`, `/drive*`, `/slack*`, `/change-password`, `/create-user` with `isAdmin=true`, `/users/bulk-send-email` (groups cover it), `/attachments*`.

### 7.1 Field visibility mirrors the dashboard
Services return a field only if the actor's permissions would show it in the dashboard:
- Onboarding fields (status, department, location, employment type, dates) on users and group members are included only when the actor has ViewOnboardingList, ViewOnboardingResults or ManageOnboardings. Otherwise they are omitted (not null), and `outputSchema` marks them optional.
- `onboardingKey`, onboarding URLs, OTPs, auth keys and password fields never leave a service through MCP. They are stripped in the MCP layer by an explicit allowlist per output schema, not by deny-listing.

### 7.2 Onboarding status vocabulary
Same as the dashboard: `pending`, `completed`, `expired` (computed as in `GET /onboardings`), plus a boolean `started` (true when `lastActivityAt` is set, as the reminder email already uses). Progress is reported as the filled-field count and the list of field labels done/missing that `GET /onboardings/:id/progress` already returns. There are no server-side "sections"; the earlier "sections done/total" wording is replaced by this.

## 8. MCP server behaviour

- Stateless Streamable HTTP: per request, new `McpServer` + `StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true})`; `await server.connect(transport); await transport.handleRequest(req, res, req.body)`; close both on `res` close. GET and DELETE → 405 with JSON-RPC error.
- Server info: name `nks-admin`, title "NK Securities Admin", version from `package.json`; `instructions` string (below).
- Only tools the caller can use are registered: a tool appears in `tools/list` only if the token has its scope **and** the admin has at least one of its permissions. Each call re-checks both (permissions can change mid-session).
- Every tool has: `title`, a description written for a model (what it does, when to use it, what it returns, related tools), zod `inputSchema` with `.describe()` on every field, `outputSchema` + `structuredContent` for read tools, and annotations: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` (true for anything that sends email).
- Results: `structuredContent` plus a short text summary in `content` (for clients that ignore structured output). Lists are paginated with `limit` (default 25, max 100) and an opaque `cursor`; results include `nextCursor` and `total` where cheap.
- IDs: every entity is returned with its id; inputs accept the id, and person lookups also accept an email address.
- Dates in ISO 8601 UTC plus a `displayIST` string (the team is in India).
- Errors: service errors become tool results with `isError: true` and a plain message plus `reason` code, never stack traces. Authorization failures inside a tool return `isError` with "Your permission group does not allow this. Ask an admin with Manage Permissions." Protocol-level errors only for malformed requests.
- Time budget: each tool call is aborted at 20 s (Vercel limit is 30 s). Group sends rely on the existing 15 s in-request budget and the cron fallback; the result says how many went out now and how many will follow within ~5 minutes.

Server `instructions` (sent at initialize), in substance:
- You are acting for <admin name>; actions are logged under their name.
- Before any email, invite or reminder: call the matching `preview_*` tool, show the preview to the user, and only call the send tool after the user explicitly agrees. Never invent the confirmation.
- Onboarding answers and documents are not available here; send the user to the dashboard for them.
- Attachments must be added in the dashboard.
- Use `search_users` or `get_user_group` to resolve names to ids before acting.

## 9. Tools

Legend: scope R = `admin.read`, W = `admin.write`. Permission column lists "any of".

### 9.1 Identity
| Tool | Scope | Permission | Input | Returns |
|---|---|---|---|---|
| `whoami` | R | none | — | admin name/email, permission group, permissions (labels), granted scopes, which tools are available and why others are not |

### 9.2 Users
| Tool | Scope | Permission | Input | Returns |
|---|---|---|---|---|
| `search_users` | R | ManageUsers, EmailUsers | `query` (name/email substring), `isAdmin?`, `groupId?`, `limit`, `cursor` | id, name, email, isAdmin, groups (id, name), latest onboarding status |
| `get_user` | R | ManageUsers, EmailUsers | `userId` or `email` | profile, groups, onboardings (id, status, department, location, employment type, created, expires, submitted), counts of sent/scheduled emails |
| `create_user` | W | ManageUsers | `email`, `firstName`, `lastName` | new user (non-admin only; `isAdmin` not accepted). Not previewed (no email is sent); `destructiveHint:false`, `idempotentHint:false`; duplicate email → error with existing user id |

### 9.3 Groups
| Tool | Scope | Permission | Input | Returns |
|---|---|---|---|---|
| `list_user_groups` | R | ManageUsers, EmailUsers | `query?`, `limit`, `cursor` | id, name, description, member count, created |
| `get_user_group` | R | ManageUsers, EmailUsers | `groupId` | group + members (id, name, email, onboarding status if permitted per §7.1) + custom fields (key, label) + each member's field values |
| `create_user_group` | W | ManageUsers | `name`, `description?`, `memberIds?` / `memberEmails?` | group |
| `update_user_group` | W | ManageUsers | `groupId`, `name?`, `description?` | group |
| `add_group_members` | W | ManageUsers | `groupId`, `userIds?` / `emails?` | added, alreadyMembers, notFound |
| `set_group_fields` | W | ManageUsers, EmailUsers | `groupId`, `fields` (full list of {key?, label}; same limits and validation as the dashboard) | fields. Removing a field also removes its values: `destructiveHint:true` |
| `set_member_values` | W | ManageUsers, EmailUsers | `groupId`, `values` ({userId or email: {fieldKey or label: value}}), merged into existing values (only the given cells change; empty string clears a cell) | updated cells count, unknown members/fields |
| `remove_group_member` | W | ManageUsers | `groupId`, `userId` | ok (`destructiveHint:true`, reversible by re-adding) |

### 9.4 Onboarding
| Tool | Scope | Permission | Input | Returns |
|---|---|---|---|---|
| `list_onboardings` | R | ViewOnboardingList, ViewOnboardingResults, ManageOnboardings | `status?` (pending / completed / expired), `started?`, `department?`, `location?`, `employmentType?`, `groupId?`, `createdAfter?`, `createdBefore?`, `limit`, `cursor` | id, person, status, started, filled fields count, last activity, expires, submitted |
| `get_onboarding_progress` | R | ViewOnboardingList, ViewOnboardingResults | `onboardingId` | field labels filled / missing (as the dashboard progress view), last activity, expiry, reminders sent. **No answers.** |
| `preview_onboarding_invite` | W | ManageOnboardings | `userId`/`email`, `department`, `location`, `employmentType`, `company`, `expirationDate`, `title?`, `extraContent?`, `cc?`, `bcc?` | rendered subject/text summary with the personal link shown as `[personal onboarding link]` (the key is created only at send), recipients, `confirmationToken` |
| `send_onboarding_invite` | W | ManageOnboardings | `confirmationToken` | onboarding id, sent status |
| `preview_onboarding_reminder` | W | ManageOnboardings | `onboardingId` | rendered reminder, recipients, `confirmationToken` |
| `send_onboarding_reminder` | W | ManageOnboardings | `confirmationToken` | sent status |

### 9.5 Emails
| Tool | Scope | Permission | Input | Returns |
|---|---|---|---|---|
| `list_email_templates` | R | ManageOnboardings, ManageUsers, EmailUsers | — | id, name, title, body |
| `list_conversations` | R | EmailUsers | `userId`/`email` | earlier emails and onboarding invites that can be replied to (kind, id, subject, date) |
| `list_sent_emails` | R | EmailUsers | `userId`/`email` **or** `groupId`, `status?` (scheduled / sent / failed / cancelled), `limit`, `cursor` | id/batchId, subject, recipients summary, status, scheduled/sent time, isReply, attachment count, replyable, missingThread |
| `get_sent_email` | R | EmailUsers | `emailId` (+ `userId` or `groupId`) | full detail incl. rendered body, CC/BCC, attachments (names), in-reply-to, delivery (accepted/refused/server reply) |
| `preview_email_to_user` | W | EmailUsers | `userId`/`email`, `title`, `body` (see 9.7), `subtitle?`, `cc?`, `bcc?`, `templateId?`, `replyToEmailId?` / `replyToOnboardingId?`, `sendAt?` | rendered subject (incl. "Re:"), recipients, body preview with `{{placeholders}}` filled, schedule, `confirmationToken` |
| `send_email_to_user` | W | EmailUsers | `confirmationToken` | email id, status (sent / scheduled / failed + reason) |
| `preview_group_email` | W | EmailUsers | `groupId`, `mode` (separate / combined), `addressing` (to / bcc, combined only), `title`, `body`, `subtitle?`, `cc?`, `bcc?`, `memberCc?` ({userId: [emails or userIds]}), `templateId?`, `replyToId?`, `onlyMembers?` (subset of userIds, e.g. "only those who haven't submitted"), `sendAt?` | recipient count, one rendered sample per mode (for separate: first member's rendering and list of all recipients with their CC), threaded/unthreaded counts for replies, `confirmationToken` |
| `send_group_email` | W | EmailUsers | `confirmationToken` | batch id or email id, sent now, queued, failed, unthreaded |
| `cancel_scheduled_email` | W | EmailUsers | `emailId` (+ `userId`) or `batchId` or (`groupId` + `emailId`) | cancelled count. `destructiveHint:true`. No confirmation token (it prevents a send, not causes one), but described as "ask the user first". |
| `enable_replies` | W | EmailUsers | `groupId`, `entryId` | total, recovered, notFound, mailbox; mailbox errors explained (IMAP not enabled) |

`onlyMembers` requires adding an optional member subset to `emails.sendToGroup`; the dashboard does not send it, so REST behaviour is unchanged.

### 9.6 Notifications and audit
| Tool | Scope | Permission | Input | Returns |
|---|---|---|---|---|
| `list_notifications` | R | ViewNotifications | `unreadOnly?`, `limit`, `cursor` | id, type, message, link, created, read |
| `mark_notifications_read` | W | ViewNotifications | `ids` (required, 1–100; notifications are shared by all admins, so there is no mark-all through the AI) | count |
| `search_audit_logs` | R | ViewAuditLogs | `category?`, `action?`, `actorEmail?`, `targetId?`, `outcome?`, `since?`, `until?`, `viaAi?`, `limit`, `cursor` | entries with labels |

### 9.7 Email body input
- `body` is Markdown, handled exactly like the dashboard composer: the server converts it with `marked` (pinned exact version, `{breaks: true, gfm: true}`, same as `frontend/js/markdown-email.js`), runs the same `sanitize-html` options the send endpoints use, and stores both `content` and `contentMarkdown`, so AI-sent emails look and display the same as dashboard ones.
- `{{firstName}}` and the other placeholders the dashboard supports work the same way.
- `templateId` loads a template's title/body; explicit `title`/`body` override it.

### 9.8 Preview / confirm
- `preview_*` validates everything the send would validate (recipients exist, thread is replyable, CC addresses valid, limits), renders the email exactly as it will go out (using the same email class), and stores an `McpConfirmation`: random token (returned once, stored hashed), `admin`, `grant`, `tool` (the matching send tool), the fully resolved input, a SHA-256 of the canonical input, `expiresAt` = 15 minutes, `usedAt`.
- `send_*` accepts **only** the token. It must be unused, unexpired, same admin, same grant, and for the matching tool; it is marked used atomically before sending (so a retry can't double send). The input is taken from the stored record, so the AI cannot change content between preview and send.
- If permissions changed in between, the send re-checks and fails cleanly.
- The text summary of a preview ends with: "Show this preview to the user and send only after they confirm."

## 10. Prompts

- `onboarding_status_report` (args: `groupId?`, `department?`) — produces a summary of who has not started / is in progress / submitted, using `list_onboardings`.
- `email_group` (args: `groupId`) — guides: look at the group, ask what to send, preview, confirm, send.
- `reply_to_group_email` (args: `groupId`) — finds the last replyable group email, runs `enable_replies` if needed, previews a reply, confirms.
- `remind_pending_onboardings` (args: `groupId?`) — lists pending onboardings, previews reminders one by one or a group email to just those people.

## 11. Audit, logging, observability

- New `AuditCategory.Ai = 'ai'` and actions: `ai.connected`, `ai.revoked`, `ai.token_reuse_detected`, `ai.tool_called`. Labels added to `AUDIT_ACTION_LABELS` and the audit-log page filter.
- `ai.tool_called` for **every write tool** (success and failure) and for read tools that return personal data lists (`search_users`, `get_user`, `list_onboardings`, `get_user_group`). `meta`: tool name, client name, grant id, outcome, duration, target ids, counts. Never email bodies or full argument dumps.
- Existing audit entries produced by services (e.g. `onboarding.created`, `onboarding.reminded`, `user.created`) get actor label `"<Name> (via <client name>)"` and `meta.via = 'ai'` when the actor came from MCP.
- `EmailLog` gets an optional `via` field (`'ai'`) and `mcpClient` name, set through `EmailLogContext`; `ScheduledEmail` gets optional `createdVia: 'dashboard' | 'ai'`. Sent Emails detail shows "Sent via AI (<client>)".
- `console` logs: one line per MCP request `[mcp] <tool> <adminId> <outcome> <ms>`; no tokens, no bodies.

## 12. Rate limits and abuse controls

- MCP and OAuth routes are mounted **before** the global per-IP limiter and excluded from it.
- `/api/mcp`: 120 requests/minute and 2,000/day **per grant** (keyed by token's grant id), plus a per-IP cap of 600/minute against unauthenticated floods.
- Send tools: max 20 confirmed sends per admin per hour (group sends count as one), on top of the existing group size limits.
- OAuth: `/authorize` 30/min/IP, `/token` 60/min/IP, `/register` 10/hour/IP, `/decision` 20/min/admin.
- Body limit for `/api/mcp`: 1 MB.
- Rate-limit store: the existing in-memory store is per instance on Vercel; acceptable for v1. Daily and send caps are counted in Mongo so they hold across instances.

## 13. Dashboard changes

- **Connected AI apps** card on `administrator.html` (visible to admins with `use_ai_connector`): app name, scopes ("Read only" / "Read and actions"), connected date, last used, Disconnect button (revokes grant + all tokens, audits `ai.revoked`). Copyable connector URL with one-line setup instructions.
- Admins with Manage Permissions see an "All connected AI apps" list (admin, app, last used) with Disconnect.
- Permissions page shows the new "Use AI connector" permission.
- Audit logs page: "AI" category and "via AI" filter.
- Sent Emails detail (single and group): "Sent via AI (<client>)".
- `mcp-authorize.html`: same look as `administrator.html` login; works on mobile; keyboard accessible; meets the site's WCAG fixes (labels, focus order, contrast, error announcements via `aria-live`).

## 14. Infrastructure and configuration

- `app.ts`: mount `/.well-known/oauth-*`, `/api/mcp/oauth/*` and `/api/mcp` with their own CORS (`origin: *`, no credentials, `Authorization` and `Mcp-Protocol-Version` allowed, `WWW-Authenticate` and `Mcp-Session-Id` exposed) **before** global CORS and the global limiter. `/api/mcp/oauth/decision` and `/requests/:id` keep the strict site CORS and require same-origin.
- Helmet CSP is unaffected (JSON endpoints); `mcp-authorize.html` uses only `'self'` scripts.
- `vercel.json`: `.well-known/oauth-*` rewrite; no change to `maxDuration`.
- Env: `MCP_ENABLED` (default false), `PUBLIC_BASE_URL`, `MCP_REDIRECT_ALLOWLIST`, `MCP_ALLOW_LOCALHOST_REDIRECTS` (default false). `.env.example` updated.
- Kill switch: `MCP_ENABLED=false` → `/api/mcp` and `/api/mcp/oauth/*` return 503 `{error: "AI connector is turned off"}`; discovery documents still served so clients show a clear error.
- Mongo indexes: token `hash` unique, `expiresAt` TTL on tokens, codes, requests, confirmations; `grant`+`revokedAt`.

## 15. Testing

Using the existing throwaway stack (in-memory Mongo, fake SMTP, s3rver, hoodiecrow; backend on :3100 from `dist`). Never the real mailbox, R2 or database.

- **Unit:** provider (code single-use, PKCE, resource binding, refresh rotation and reuse detection, expiry), confirmations (hash binding, single use, expiry, wrong admin/grant/tool), markdown-lite → sanitized HTML, permission/scope filtering of `tools/list`.
- **OAuth end-to-end:** register → authorize → scripted login + consent → token → call tool → refresh → revoke; allowlist rejection; deny path; expired request; admin without `use_ai_connector`; admin loses permission mid-session; admin deleted; `MCP_ENABLED=false`.
- **MCP end-to-end** with the SDK `Client` over Streamable HTTP: every tool's happy path and main failure; output matches `outputSchema`; read-only grant sees no write tools; EmailUsers-only admin sees no onboarding tools; preview → send delivers exactly the previewed email (subject, recipients, CC, thread headers) to the fake SMTP; a reused or tampered token fails; `onlyMembers` subset; replies thread correctly; group send reports queued counts; `enable_replies` against hoodiecrow.
- **Privacy tests:** no tool response (any tool, any input) contains onboarding answers, document names/URLs, or the OTP — checked by seeding recognisable sentinel strings in OnboardingData and docs and grepping every response.
- **Audit tests:** each write tool produces `ai.tool_called` with `via` and client name; tokens never appear in logs or audit entries.
- **Regression:** all existing suites (regression 45, replies 40, recover 14, invite attachments, email log 18, page smoke 30, browser flows) must still pass unchanged after the service extraction — this is the main guard for approach A.
- **Browser:** `mcp-authorize.html` login + consent + deny, and the Connected AI apps card, headless Chrome, no console errors.
- **Manual before release:** MCP Inspector against a preview deployment; then connect the real organisation AI client to a Vercel preview deployment with a test admin, before enabling in production.

## 16. Rollout

1. Ship with `MCP_ENABLED=false`.
2. Enable on a Vercel preview deployment; connect the organisation AI client with a test admin; run the manual checklist.
3. Enable in production; give `use_ai_connector` to one permission group (HR) first.
4. Add the connector in the organisation's AI admin settings using `https://<site>/api/mcp`.

## 17. Decided by the user

- Remote MCP server (not local), inside the existing site.
- Sign-in approves access as the admin, with their permissions; actions audited as via AI.
- Read tools and action tools as listed; preview-then-confirm for anything that sends.
- Deleting users and changing permissions stay dashboard-only; onboarding documents and ID numbers are never exposed.
- "Highly detailed": full tool coverage above in one release (the earlier idea of read-only first, actions second is folded into one build, with actions gated by the `admin.write` scope).

- Group custom fields and per-member values: the AI can see and edit them (`set_group_fields`, `set_member_values`).
- Clients: Claude, ChatGPT and local tools (loopback redirects allowed in production).

## 18. Calls made by the designer (check these)

- Approach A (shared services) over loopback HTTP.
- Own OAuth server via the SDK, dynamic client registration, redirect allowlist; CIMD deferred.
- New `use_ai_connector` permission as the opt-in; nobody has it by default.
- Two scopes: read-only vs read-and-actions chosen on the consent screen.
- Token lifetimes: 1 h access, 30 day rotating refresh.
- Attachments, onboarding expiry, bulk-send endpoint excluded in v1.
- Email bodies use the same Markdown pipeline as the dashboard (`marked` + sanitizer, `contentMarkdown` stored).
- Field visibility mirrors the dashboard per permission; onboarding keys/links never exposed; preview shows a placeholder link.
- Statuses use the dashboard's pending/completed/expired + started; no server-side sections.
- `mark_notifications_read` requires ids (notifications are shared).
- Consent sign-in uses its own short session so it never logs the admin out of the dashboard elsewhere.
- Confirmation tokens valid 15 minutes; send caps 20 per admin per hour.
- Read access to the email body of sent emails is allowed (admins wrote them); onboarding answers are not.

## 19. Left to the builder

- Exact file split inside `src/mcp/` and `src/services/admin/`.
- Pagination cursor format.
- Zod schema details beyond what is listed.
- Wording of tool descriptions (must state when to use, what it returns, and related tools).
- How the shared `marked` options are kept in one place between frontend and backend.
