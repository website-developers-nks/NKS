# Admin MCP Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A remote MCP server at `/api/mcp` that lets the organisation's AI assistants (Claude, ChatGPT, local tools) do dashboard work as the signed-in admin, with OAuth sign-in, the admin's own permissions, preview-before-send, and full audit.

**Architecture:** Admin logic used by tools moves from `routes/admin.router.ts` into `services/admin/*.service.ts` (shared by REST and MCP). The site is its own OAuth 2.1 authorization server via the MCP SDK's `mcpAuthRouter` with a Mongo-backed provider. `/api/mcp` is a stateless Streamable HTTP endpoint that builds an `McpServer` per request with only the tools the caller may use.

**Tech Stack:** Express 5, Mongoose 9, TypeScript 6 (CommonJS), `@modelcontextprotocol/sdk` 1.32.3, `zod` 4.6.7, `marked` 18.0.5, Node test runner via `tsx`, `mongodb-memory-server`, `smtp-server` (tests only).

**Spec:** `docs/superpowers/specs/2026-12-28-admin-mcp-server-design.md` — read it first; section numbers below (§) refer to it.

## Global Constraints

- No code comments anywhere (house rule).
- New dependencies pinned to exact versions (no `^`): `@modelcontextprotocol/sdk@1.32.3`, `zod@4.6.7`, `marked@18.0.5` (same as `frontend/js/vendor/marked.js`); dev: `mongodb-memory-server@12.1.0`, `smtp-server` at its current exact version. Add runtime deps to both `backend/package.json` and root `package.json` (Vercel builds from root), update both lock files.
- Existing REST response shapes and dashboard behaviour must not change. All existing scratchpad suites must still pass: regression 45, replies 40, recover 14, invite attachments 1, email log 18, page smoke 30, reply UI 36, recover UI 4.
- Frontend files are staged with relative `API_BASE` (`/api/...`), never `http://localhost:3000` (use the `sed … | git hash-object -w --stdin` + `git update-index --cacheinfo` swap). Run `frontend/bump-asset-version.sh` after frontend changes.
- Never touch the real mailbox, R2 or database; tests use in-memory Mongo, fake SMTP, s3rver, hoodiecrow.
- Commit only when the user asks. "Checkpoint" steps below mean: run the task's tests + `npx tsc --noEmit -p backend` + root `npx tsc --noEmit -p tsconfig.json`, then stop for review. Do not commit.
- Env: `MCP_ENABLED` (default `false`), `PUBLIC_BASE_URL`, `MCP_REDIRECT_ALLOWLIST`, `MCP_ALLOW_LOCALHOST_REDIRECTS` (default `false`; production `true` per user choice).
- Scopes exactly `admin.read`, `admin.write`. Token prefixes `nksa_` (access, 1 h) and `nksr_` (refresh, 30 days, rotating). Codes 60 s, auth requests 10 min, confirmations 15 min, consent session 10 min.
- New permission `use_ai_connector`, label "Use AI connector". New audit category `ai`; actions `ai.connected`, `ai.revoked`, `ai.token_reuse_detected`, `ai.tool_called`.
- Rate limits (§12): `/api/mcp` 120/min and 2,000/day per grant, 600/min per IP; send tools 20 confirmed sends/admin/hour; `/authorize` 30/min/IP, `/token` 60/min/IP, `/register` 10/hour/IP, `/decision` 20/min/admin; `/api/mcp` body ≤ 1 MB; tool call abort at 20 s.
- Never returned through MCP: onboarding answers, document names/URLs, `onboardingKey`, onboarding URLs, OTPs, `authKey`, password fields (§7.1, allowlist per output schema).

## Review Focus

1. **AI client retries a `send_*` call after a timeout** with the same confirmation token → it must get the original result back, never a second email and never a confusing "invalid token". (Test in Task 9.)
2. **Client refreshes twice in parallel** with the same refresh token → both succeed within a 30-second grace window (same successor pair); only reuse after the grace window revokes the family. (Test in Task 6.)
3. **`sendAt` without a timezone or in the past** → rejected with a message asking for a time with offset; previews show the time in IST. (Test in Task 4.)
4. **Group changes between preview and send** (member removed, `onlyMembers` contains a non-member) → send refuses with the names affected rather than emailing a stale list. (Test in Task 11.)
5. **Admin loses `use_ai_connector` or a needed permission mid-session** → next call fails cleanly with the permission message; `tools/list` shrinks; no 500s. (Test in Task 8.)

---

### Task 1: Test runner, dependencies, config, permission, models

**Files:**
- Modify: `backend/package.json`, `package.json`, both lock files, `backend/.env.example` (create if missing). `backend/tsconfig.json` stays unchanged so `dist` is unaffected.
- Create: `backend/tsconfig.test.json`, `backend/test/helpers/db.ts`, `backend/test/helpers/smtp.ts`
- Create: `backend/src/mcp/config.ts`
- Modify: `backend/src/db/models/permission-group.model.ts`, `backend/src/db/models/audit-log.model.ts`, `backend/src/services/audit-log.service.ts` (labels), `backend/src/db/connection.ts` (register models)
- Create models: `backend/src/db/models/mcp-client.model.ts`, `mcp-auth-request.model.ts`, `mcp-auth-code.model.ts`, `mcp-grant.model.ts`, `mcp-token.model.ts`, `mcp-confirmation.model.ts`, `mcp-usage.model.ts`
- Test: `backend/test/mcp/config.test.ts`, `backend/test/mcp/models.test.ts`

**Interfaces:**
- Produces:
  - `npm test` in `backend` = `node --import tsx --test "test/**/*.test.ts"`.
  - `startTestDb(): Promise<{uri: string; stop(): Promise<void>}>` (sets `process.env.MONGODB_URI` and connects mongoose); `startTestSmtp(): Promise<{port: number; mails: CapturedMail[]; stop(): Promise<void>}>` where `CapturedMail = {envelopeTo: string[]; raw: string; subject: string; messageId: string; inReplyTo?: string; references?: string}`.
  - `getMcpConfig(): {enabled: boolean; publicBaseUrl: URL; resourceUrl: URL; redirectAllowlist: string[]; allowLocalhostRedirects: boolean}` — throws if `enabled` and `PUBLIC_BASE_URL` missing/invalid; `resourceUrl = new URL('/api/mcp', publicBaseUrl)`.
  - `Permission.UseAiConnector = 'use_ai_connector'`; `AuditCategory.Ai = 'ai'`; `AuditAction.AiConnected|AiRevoked|AiTokenReuseDetected|AiToolCalled`.
  - Models (all `timestamps: true`):
    - `McpClient {clientId (unique), clientSecretHash?, clientName, redirectUris: string[], tokenEndpointAuthMethod, metadata: object, lastUsedAt?}`; TTL: delete 30 days after `createdAt` when `hasGrant=false` (store `hasGrant` boolean and use partial TTL index `{createdAt:1}, {expireAfterSeconds: 2592000, partialFilterExpression: {hasGrant: false}}`).
    - `McpAuthRequest {requestIdHash (unique), clientId, redirectUri, codeChallenge, scopes: string[], state?, resource?, expiresAt (TTL), usedAt?, consentAdmin?: ObjectId, consentSessionHash?, pendingLoginUser?: ObjectId}`.
    - `McpAuthCode {codeHash (unique), clientId, redirectUri, codeChallenge, resource?, scopes, grant: ObjectId, admin: ObjectId, expiresAt (TTL)}`.
    - `McpGrant {admin, clientId, clientName, scopes, revokedAt?, revokedBy?, lastUsedAt?}` unique `{admin, clientId}`.
    - `McpToken {hash (unique), kind: 'access'|'refresh', grant, admin, clientId, scopes, resource, familyId, expiresAt (TTL), revokedAt?, rotatedAt?, graceResponse?: string, graceUntil?: Date, lastUsedAt?}`. On refresh rotation the old refresh token keeps the issued token response JSON in `graceResponse` until `graceUntil` (30 s), then the field is unset.
    - `McpConfirmation {tokenHash (unique), admin, grant, tool, input: Mixed, inputHash, expiresAt (TTL), usedAt?, result?: Mixed}`.
    - `McpUsage {key (unique, e.g. "grant:<id>:2026-12-28" or "sends:<adminId>:2026-12-28T10"), count, expiresAt (TTL)}`.

- [ ] **Step 1:** Install deps with exact pins in `backend` and root; add `test` script and `tsconfig.test.json` (extends base, `noEmit`, includes `src` and `test`).
- [ ] **Step 2: Verify `marked` loads from CommonJS.** Run `cd backend && node -e "const {marked}=require('marked');console.log(marked.parse('**a**',{breaks:true,gfm:true}))"` and `npx tsc --noEmit` on a scratch file importing `{ marked } from 'marked'`. Expected: `<p><strong>a</strong></p>` and no type errors. If types fail under `module: commonjs`, add `"moduleResolution": "node16"` is NOT allowed (changes whole build); instead declare a local module type in `src/types/marked.d.ts` re-exporting from `marked/lib/marked.d.ts`. Record which path worked in the task notes.
- [ ] **Step 3: Write failing tests.** `config.test.ts`: disabled by default; `enabled` without `PUBLIC_BASE_URL` throws "PUBLIC_BASE_URL"; `resourceUrl.href === 'https://example.com/api/mcp'`; allowlist split/trimmed. `models.test.ts`: unique indexes exist on `McpToken.hash`, `McpGrant{admin,clientId}`, `McpConfirmation.tokenHash`; TTL index on `expiresAt` for tokens/codes/requests/confirmations/usage; `PERMISSION_LABELS[Permission.UseAiConnector] === 'Use AI connector'`; `AUDIT_ACTION_LABELS` has all four AI actions.
- [ ] **Step 4:** Run `npm test` → FAIL (modules missing).
- [ ] **Step 5:** Implement config, enums, labels, models; register models in `connection.ts`; document env vars in `.env.example`.
- [ ] **Step 6:** Run `npm test` → PASS.
- [ ] **Step 7: Checkpoint.**

### Task 2: Service foundation

**Files:**
- Create: `backend/src/services/admin/actor.ts`, `backend/src/routes/service-response.ts`
- Modify: `backend/src/services/audit-log.service.ts` (`adminActor` accepts `via`)
- Test: `backend/test/services/actor.test.ts`

**Interfaces:**
- Produces:
  - `interface AdminActor {admin: IUser; permissions: Permission[]; via?: {kind: 'mcp'; clientName: string; grantId: string}}`
  - `class ServiceError extends Error {status: number; reason?: string; extra?: Record<string, unknown>}`
  - `assertPermission(actor: AdminActor, ...anyOf: Permission[]): void` — throws `ServiceError(403, 'You do not have permission to do this.', 'missing_permission')`, or `'no_permission_group'` message from the existing middleware when `permissions` is empty.
  - `hasAnyPermission(actor, ...anyOf): boolean`
  - `actorFromRequest(req: Request): Promise<AdminActor>` (uses `req.admin` + `getAdminPermissions`).
  - `sendServiceResult(res, status: number, body: unknown): void`; `handleServiceError(res, err, logTag: string): void` → `ServiceError` becomes `res.status(status).json({error: message, reason, ...extra})`, anything else → 500 with the route's existing generic message passed in.
  - `adminActor(admin, via?)` label becomes `"<First Last> (via <clientName>)"` and `meta.via='ai'` when `via` is set.

- [ ] **Step 1: Failing tests:** `assertPermission` passes with any one of several; throws 403 `missing_permission`; empty permissions → `no_permission_group` message identical to the middleware's text; `handleServiceError` writes `{error, reason}` with status; `adminActor` label with via.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 3: Extract users and groups services (+ field values merge)

**Files:**
- Create: `backend/src/services/admin/users.service.ts`, `backend/src/services/admin/groups.service.ts`
- Modify: `backend/src/routes/admin.router.ts` (routes `/user-directory`, `/users` GET, `/create-user`, `/user-groups*` except send/emails/recover/cancel)
- Test: `backend/test/services/users.service.test.ts`, `backend/test/services/groups.service.test.ts`

**Interfaces:**
- Consumes: Task 2 `AdminActor`, `assertPermission`, `ServiceError`.
- Produces (all `(actor, input) => Promise<…>`; permissions exactly as the routes have today, see §7 table):
  - `searchUsers(actor, {query?: string; isAdmin?: boolean; groupId?: string; limit: number; cursor?: string}) → {items: UserSummary[]; nextCursor?: string; total: number}`; `UserSummary = {id, firstName, lastName, email, isAdmin, groups: {id, name}[], latestOnboarding?: OnboardingBrief}`; `latestOnboarding` present only if actor has ViewOnboardingList/ViewOnboardingResults/ManageOnboardings (§7.1).
  - `getUser(actor, {userId?: string; email?: string}) → UserDetail` (`UserSummary` + `onboardings?: OnboardingBrief[]`, `emailCounts: {sent, scheduled}` only with EmailUsers).
  - `OnboardingBrief = {id, status: 'pending'|'completed'|'expired', started: boolean, department, location, employmentType, createdAt, expiresAt, submittedAt?}`.
  - `listUserDirectory(actor)` → today's `/user-directory` payload (route keeps its shape).
  - `createPlainUser(actor, {email, firstName, lastName}) → {id, …}`; duplicate → `ServiceError(409, …, 'duplicate_email', {existingUserId})`. The REST `/create-user` keeps its admin path in the router and calls `createPlainUser` only for `isAdmin !== true`.
  - `listGroups`, `getGroup(actor, {groupId}) → GroupDetail {id, name, description, members: (UserSummary)[], fields: {key, label}[], memberValues: Record<userId, Record<fieldKey, string>>}`, `createGroup`, `updateGroup`, `addMembers(actor, {groupId, userIds?, emails?}) → {added, alreadyMembers, notFound}`, `removeMember`, `setFields(actor, {groupId, fields, values?})` (exact logic of today's PUT), `setMemberValues(actor, {groupId, values: Record<userIdOrEmail, Record<fieldKeyOrLabel, string>>}) → {updated: number; unknownMembers: string[]; unknownFields: string[]}` (merge; `''` clears a cell; same per-value length limit as the PUT).
  - Cursor helpers in `services/admin/pagination.ts`: `encodeCursor({createdAt, id})`, `decodeCursor(s)`; base64url JSON; invalid → `ServiceError(400, 'Invalid cursor.', 'invalid_cursor')`.

- [ ] **Step 1: Failing tests** (in-memory DB, seeded users/groups/permission groups):
  - `searchUsers` by name substring and email; EmailUsers-only actor gets no `latestOnboarding` key; ManageOnboardings actor gets it with `started` true when `lastActivityAt` set.
  - `getUser` by email; unknown → 404 `not_found`.
  - `createPlainUser` duplicate → 409 with `existingUserId`.
  - `setMemberValues` merges one cell without touching others; `''` removes; unknown member/field reported; label lookup works.
  - Actor without permission → 403 for each mutating function.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement services; rewire routes to `actorFromRequest` + service + `sendServiceResult`/`handleServiceError`. **Step 4:** Run unit tests → PASS.
- [ ] **Step 5: Regression.** Build (`npm run build`), start the scratchpad stack, run `regression.js` and the group UI suite. Expected: same pass counts as before (45 / groups 50 / group UI 46).
- [ ] **Step 6: Checkpoint.**

### Task 4: Extract email services, server-side Markdown, "via AI" tracking

**Files:**
- Create: `backend/src/services/admin/emails.service.ts`, `backend/src/services/admin/templates.service.ts`, `backend/src/lib/email-markdown.ts`, `backend/src/lib/send-at.ts`
- Modify: `backend/src/routes/admin.router.ts` (`/users/:id/emails*`, `/threads`, `/send-email`, `/email-batches/:batchId/cancel`, `/user-groups/:id/send-email|emails|recover|cancel`, `/message-templates` GET), `backend/src/db/models/scheduled-email.model.ts` (`createdVia?: 'dashboard'|'ai'`, `mcpClientName?`), `backend/src/db/models/email-log.model.ts` (`via?: 'ai'`, `mcpClientName?`), `backend/src/email/email.engine.ts` (`EmailLogContext` gains `via`, `mcpClientName`), `backend/src/services/scheduled-email.service.ts` (pass them through)
- Test: `backend/test/services/emails.service.test.ts`, `backend/test/lib/email-markdown.test.ts`, `backend/test/lib/send-at.test.ts`

**Interfaces:**
- Produces:
  - `renderEmailMarkdown(markdown: string): {html: string; markdown: string}` — `marked.parse(md.trim(), {breaks: true, gfm: true})` then the same `sanitize-html` options the send routes use (move those options into `lib/email-markdown.ts` as `EMAIL_SANITIZE_OPTIONS` and import them in the router).
  - `parseSendAt(value?: string, now = new Date()): Date | undefined` — requires ISO 8601 **with offset or Z**; naive → `ServiceError(400, 'Give the time with a timezone, e.g. 2026-12-29T10:00:00+05:30.', 'send_at_timezone')`; past (more than 60 s ago) → 400 `send_at_past`; same max-future limit as the dashboard schedule. `formatIST(date): string` (e.g. "29 Dec 2026, 10:00 AM IST").
  - Each sending operation is split in two so MCP can preview:
    - `prepareUserEmail(actor, input: UserEmailInput) → PreparedUserEmail` (validates exactly what `POST /users/:id/send-email` validates; resolves user, thread, CC/BCC, template, attachments; returns a JSON-serialisable object incl. `rendered: {subject, text, html, to, cc, bcc, inReplyTo?, sendAt?}`).
    - `executeUserEmail(actor, prepared: PreparedUserEmail, meta: {via?: 'ai'; mcpClientName?: string}) → {id, sent: boolean, scheduled: boolean, error?}` (re-checks permission, user still exists, thread still replyable; then the existing create + in-request send path).
    - `prepareGroupEmail(actor, input: GroupEmailInput) → PreparedGroupEmail` and `executeGroupEmail(actor, prepared, meta) → {batchId?, id?, sentNow, queued, failed, threaded?, unthreaded?}`. `GroupEmailInput` adds `onlyMembers?: string[]` (subset; non-member → 400 `not_members` with `extra: {userIds}`). `PreparedGroupEmail.recipients: {userId, name, email, cc: string[]}[]`, `sample` = first recipient's rendering.
    - The REST routes call `prepare*` then `execute*` with `{}` meta; response JSON unchanged. Content input to `prepare*`: `{content?: string (sanitized HTML, dashboard path), contentMarkdown?: string}`; when only `markdown` is given (MCP path) the service calls `renderEmailMarkdown`.
  - `listEmailsForUser`, `getEmailForUser`, `threadsForUser`, `cancelForUser`, `listEmailsForGroup`, `cancelForGroup`, `recoverForGroup`, `cancelBatch` — same behaviour and permissions as their routes. `getEmailForUser` result includes `createdVia`, `mcpClientName`.
  - `listTemplates(actor)`.

- [ ] **Step 1: Failing tests:**
  - `renderEmailMarkdown('Hi **{{firstName}}**\nline2')` → html contains `<strong>{{firstName}}</strong>` and `<br>`; `<script>` stripped; output equals what the frontend `markdown-email.js` produces for 3 fixtures (copy the frontend's output strings into the test).
  - `parseSendAt('2026-12-29T10:00:00')` → `send_at_timezone`; one hour ago → `send_at_past`; `'2026-12-29T10:00:00+05:30'` → Date; `formatIST` of `2026-12-29T04:30:00Z` → `"29 Dec 2026, 10:00 AM IST"`.
  - `prepareUserEmail` reply to an email without messageId → 409 `no_thread`; `executeUserEmail` with fake SMTP delivers subject `Re: …` with `In-Reply-To`; stored record has `createdVia: 'ai'` when meta says so, and its `EmailLog` has `via: 'ai'`.
  - `prepareGroupEmail` with `onlyMembers` restricts recipients; non-member → 400 `not_members`.
  - `executeGroupEmail` after a member was removed post-prepare → 409 `recipients_changed` with `extra: {removed: [names]}`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement and rewire. **Step 4:** Run → PASS.
- [ ] **Step 5: Regression:** rebuild, run `regression.js`, `reply-api.js`, `recover-test.js`, `emaillog-test.js`, `reply-ui.js`, `recover-ui.js`. Expected 45 / 40 / 14 / 18 / 36 / 4.
- [ ] **Step 6: Checkpoint.**

### Task 5: Extract onboarding, notifications and audit services

**Files:**
- Create: `backend/src/services/admin/onboarding.service.ts`, `backend/src/services/admin/notifications.service.ts`
- Modify: `backend/src/routes/admin.router.ts` (`/onboardings` GET, `/onboardings/:id/progress`, `/register-onboarding`, `/onboardings/:id/remind`, `/notifications*`, `/audit-logs*`), `backend/src/services/onboarding-reminder.service.ts` (split render from send), `backend/src/services/audit-log.service.ts` (`viaAi` filter)
- Test: `backend/test/services/onboarding.service.test.ts`, `backend/test/services/notifications.service.test.ts`

**Interfaces:**
- Produces:
  - `listOnboardings(actor, {status?, started?, department?, location?, employmentType?, groupId?, createdAfter?, createdBefore?, limit, cursor?}) → {items: OnboardingListItem[]; nextCursor?; total}`; `OnboardingListItem = OnboardingBrief & {person: {id, name, email}, filledFields: number, lastActivityAt?}`. Status computed exactly as `GET /onboardings` does today (extract that computation into `onboardingStatus(auth, data?)` and use it in both). **No `onboardingKey`.** The REST route keeps returning `onboardingKey` (it builds its own payload from the same query helper).
  - `getOnboardingProgress(actor, {onboardingId}) → {id, person, status, started, filled: string[], missing: string[], customFields: string[], lastActivityAt?, expiresAt, remindersSent}` — labels only, never values.
  - `prepareOnboardingInvite(actor, InviteInput) → PreparedInvite` (validation of `/register-onboarding`, no attachments; `rendered` uses `[personal onboarding link]` in place of the URL) and `executeOnboardingInvite(actor, prepared, meta) → {onboardingId, sent: boolean}` (creates the key, sends, audits `onboarding.created` with actor via).
  - `prepareReminder(actor, {onboardingId}) → PreparedReminder` (same placeholder link) and `executeReminder(actor, prepared, meta) → {sent: boolean}`; pending/expired checks as the route has.
  - `listNotifications(actor, {unreadOnly?, limit, cursor?})`, `markNotificationsRead(actor, {ids: string[]})` (MCP requires ids; REST route keeps its mark-all behaviour by calling a separate `markAllNotificationsRead`).
  - `listAuditLogs` gains `viaAi?: boolean` (filters `meta.via === 'ai'`).

- [ ] **Step 1: Failing tests:** status/started for pending-not-started, pending-started, completed, expired; progress returns labels and never a seeded answer value (`"SENTINEL-ANSWER-1"`); invite preview contains `[personal onboarding link]` and no `onboardingKey`; execute creates exactly one OnboardingAuth and one email; reminder on completed onboarding → 409 as today; `markNotificationsRead` with ids only touches those.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement and rewire. **Step 4:** Run → PASS.
- [ ] **Step 5: Regression:** rebuild; `regression.js` (onboarding parts), `invite-att.js`, employment suites, page smoke. Expected unchanged counts.
- [ ] **Step 6: Checkpoint.**

### Task 6: OAuth provider, clients store, token verifier

**Files:**
- Create: `backend/src/mcp/auth/secrets.ts`, `backend/src/mcp/auth/clients-store.ts`, `backend/src/mcp/auth/provider.ts`, `backend/src/mcp/auth/verify-token.ts`
- Test: `backend/test/mcp/clients-store.test.ts`, `backend/test/mcp/provider.test.ts`

**Interfaces:**
- Consumes: Task 1 models and `getMcpConfig()`.
- Produces:
  - `randomToken(prefix: string): string` (32 random bytes base64url), `sha256(value: string): string`.
  - `class MongoClientsStore implements OAuthRegisteredClientsStore` — `getClient(clientId)`, `registerClient(client)`; rejects any `redirect_uri` not allowed by `isRedirectAllowed(uri, config): boolean` (exact match or listed `https://host/` prefix; loopback `http://localhost:<port>/…` / `http://127.0.0.1:<port>/…` only when `allowLocalhostRedirects`) by throwing the SDK's `InvalidClientMetadataError` with "redirect_uri is not allowed".
  - `class McpOAuthProvider implements OAuthServerProvider` — `clientsStore`; `authorize(client, params, res)` → creates `McpAuthRequest`, `res.redirect('/mcp-authorize.html?request=<plain id>')`; `challengeForAuthorizationCode(client, code)`; `exchangeAuthorizationCode(client, code, verifier?, redirectUri?, resource?)` (atomic `findOneAndDelete` on `codeHash`; client/redirect/resource must match `config.resourceUrl`); `exchangeRefreshToken(client, refreshToken, scopes?, resource?)` (rotation + 30 s grace + family revoke + audit `ai.token_reuse_detected`); `verifyAccessToken(token)` → `AuthInfo {token, clientId, scopes, expiresAt, resource, extra: {adminId, grantId, clientName}}`; `revokeToken(client, {token})`.
  - `issueTokens(grant: IMcpGrant, scopes: string[], familyId?: string) → OAuthTokens` (`token_type: 'Bearer'`, `expires_in: 3600`, `refresh_token`, `scope`).
  - `createAuthCode(request: IMcpAuthRequest, grant: IMcpGrant, scopes: string[]) → string` (plain code, used by Task 7).
  - `verifyToken(token): Promise<McpContextBase>` in `verify-token.ts`: rejects unknown/expired/revoked/wrong-resource, grant revoked, admin missing/not admin/lacking `use_ai_connector`; returns `{admin, permissions, scopes, grantId, clientId, clientName}`; throttled `lastUsedAt` update (≥ 60 s apart) on token and grant.

- [ ] **Step 1: Failing tests:**
  - allowlist: `https://claude.ai/api/mcp/auth_callback` ok; `https://evil.example/cb` rejected; `http://localhost:6274/oauth/callback` ok only with localhost flag.
  - code is single use (second exchange → `InvalidGrantError`); wrong redirect → error; expired (61 s, use fake clock param) → error; resource mismatch → error.
  - refresh rotation: old refresh after rotation within 30 s → same pair returned; after 31 s → family revoked, all tokens of family invalid, audit entry `ai.token_reuse_detected`.
  - `verifyToken`: valid → context; admin loses `use_ai_connector` → throws `InvalidTokenError`; grant revoked → throws; token hash stored, plain token absent from DB (`McpToken.findOne({hash: plain})` null and no document contains `nksa_`).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5: Checkpoint.**

### Task 7: Consent flow (login without touching dashboard session) + authorize page

**Files:**
- Create: `backend/src/services/admin/login.service.ts`, `backend/src/mcp/auth/consent.router.ts`, `frontend/mcp-authorize.html`, `frontend/js/mcp-authorize.js`
- Modify: `backend/src/routes/admin.router.ts` (`/login`, `/verify-login-otp` call `login.service`), `frontend/css/admin.css` (consent styles only if needed)
- Test: `backend/test/mcp/consent.test.ts`; scratchpad browser test `mcp-consent-ui.js`

**Interfaces:**
- Consumes: Task 6 `createAuthCode`, models; existing OTP/password logic.
- Produces:
  - `checkAdminPassword(email, password, ctx) → IUser` and `sendLoginOtp(user)`, `verifyLoginOtp(userId, otp, ctx) → IUser` (exact current checks, limits and audit actions; the dashboard routes then set `authKey` + cookie as today).
  - Routes under `/api/mcp/oauth` (site CORS, same-origin `Origin` check on POSTs, `express.json`):
    - `GET /requests/:id` → `{clientName, redirectHost, scopes, expiresAt, signedIn: {name, email, permissionGroup, hasAiPermission} | null}` (signed-in via dashboard cookie or consent session); 404 `request_not_found` if missing/expired/used.
    - `POST /login {requestId, email, password}` → `{otpRequired: true}`; stores `pendingLoginUser` on the request.
    - `POST /verify-otp {requestId, otp}` → sets cookie `mcp-consent` (httpOnly, `SameSite=Lax`, `path=/api/mcp/oauth`, 10 min, secure per `COOKIE_SECURE`), stores `consentSessionHash` + `consentAdmin`. **Does not modify `user.authKey` or `lastLoginAt`.**
    - `POST /decision {requestId, decision: 'allow'|'deny', scopes: string[]}` → `{redirect}`; 403 `missing_ai_permission` without `use_ai_connector`; `admin.write` allowed only if requested or no scope requested; upserts `McpGrant` (sets `hasGrant` on client), audits `ai.connected` with scopes and client name.
  - Page `mcp-authorize.html` states (one visible at a time, `aria-live` announcements): loading, expired/invalid, login (email+password), OTP, no-permission ("Ask an admin with Manage Permissions to turn on Use AI connector for your group"), consent (app name, "will return to <host>", signed-in admin, buttons **Allow read-only**, **Allow read and actions**, **Deny**, never-available list from §6.3 step 4), done ("You can close this tab").

- [ ] **Step 1: Failing tests** (`consent.test.ts`, HTTP against the express app with supertest-style `fetch` on an ephemeral port):
  - full flow via consent login: request → login → verify-otp (read OTP from fake SMTP) → decision allow → redirect has `code` and original `state`; user's `authKey` unchanged afterwards.
  - dashboard-cookie path skips login.
  - deny → redirect with `error=access_denied&state=…`.
  - missing `use_ai_connector` → 403 `missing_ai_permission`.
  - request used twice → 404; wrong `Origin` → 403.
  - requested scope `admin.read` only → decision with `admin.write` → 400.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement backend + page (match `administrator.html` look; WCAG: labels, focus management on state change, visible focus, `aria-live="polite"` status, error text tied with `aria-describedby`). **Step 4:** Run → PASS.
- [ ] **Step 5:** Scratchpad browser test `mcp-consent-ui.js` (headless Chrome via CDP like `reply-ui.js`): login → OTP → Allow read-only → redirect captured; Deny path; no console errors except WebGL noise. Expected all PASS.
- [ ] **Step 6:** Run `bump-asset-version.sh`. **Step 7: Checkpoint.**

### Task 8: MCP endpoint, discovery, wiring, limits, kill switch

**Files:**
- Create: `backend/src/mcp/router.ts`, `backend/src/mcp/server.ts`, `backend/src/mcp/context.ts`, `backend/src/mcp/errors.ts`, `backend/src/mcp/output.ts`, `backend/src/mcp/limits.ts`, `backend/src/mcp/tool-registry.ts`
- Modify: `backend/src/app.ts` (mount before global CORS/limiter), `vercel.json` (rewrite `/.well-known/(oauth-.*)` → `/api` placed before `/api/(.*)`)
- Test: `backend/test/mcp/endpoint.test.ts`

**Interfaces:**
- Consumes: Task 6 provider/`verifyToken`, Task 7 consent router, Task 2 `AdminActor`.
- Produces:
  - `McpContext = McpContextBase & {actor: AdminActor; requestId: string}` (`actor.via = {kind: 'mcp', clientName, grantId}`).
  - `defineTool<I, O>(def: {name; title; description; scope: 'admin.read'|'admin.write'; anyOf: Permission[] | 'none'; input: ZodRawShape; output?: ZodRawShape; annotations: ToolAnnotations; audit: 'always'|'personal-data'|'never'; handler(input: I, ctx: McpContext): Promise<{structured: O; summary: string}>}): ToolDef` in `tool-registry.ts`; `registerTools(server: McpServer, ctx: McpContext, defs: ToolDef[])` registers only defs where scope ∈ `ctx.scopes` and (`anyOf === 'none'` or `hasAnyPermission`); each call re-checks, wraps with 20 s timeout, maps errors via `toToolError(err): CallToolResult` (`ServiceError` → `isError: true`, text `message`, `structuredContent: {error, reason}`; unknown → "Something went wrong. Nothing was changed." + console log), validates output by passing it through `pickOutput(schema, value)` (strict allowlist: zod `.strip()` parse of the declared output schema), writes `ai.tool_called` per `audit` with `{tool, clientName, grantId, outcome, durationMs, targetIds, counts}`.
  - `createMcpServer(ctx: McpContext): McpServer` (name `nks-admin`, title "NK Securities Admin", version from `package.json`, `instructions` per §8 with admin name interpolated) — Tasks 9–11 add tool modules to the list it registers; `prompts` registered in Task 11.
  - Router: `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/api/mcp` (`mcpAuthMetadataRouter`/`createOAuthMetadata` + resource metadata with `resource_name: 'NK Securities Admin'`, scopes), `/.well-known/oauth-authorization-server`, `mcpAuthRouter` endpoints at `/api/mcp/oauth/{authorize,token,register,revoke}` (set `issuerUrl = publicBaseUrl`, `baseUrl`, `resourceServerUrl = resourceUrl`, `scopesSupported`), POST `/api/mcp` (bearer → context → stateless transport `{sessionIdGenerator: undefined, enableJsonResponse: true}`), GET/DELETE `/api/mcp` → 405 JSON-RPC error `-32000 "Method not allowed."`.
  - 401 header: `WWW-Authenticate: Bearer resource_metadata="<publicBaseUrl>/.well-known/oauth-protected-resource/api/mcp", scope="admin.read"`. Missing scope inside a tool is impossible (unregistered); calling an unregistered tool → JSON-RPC error from SDK.
  - CORS for these paths: `origin: '*'`, no credentials, allow headers `Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID`, expose `WWW-Authenticate, Mcp-Session-Id`. Consent routes keep site CORS.
  - Limits (`limits.ts`): express-rate-limit keyed by grant id (after auth) 120/min; per-IP 600/min before auth; daily 2,000 per grant in `McpUsage` (`key "grant:<id>:<YYYY-MM-DD>"`, expires 2 days) → 429 JSON-RPC error "Daily AI request limit reached."; OAuth endpoint limits via `mcpAuthRouter` options (`authorizationOptions.rateLimit` etc.) with the values from Global Constraints. `consumeSendQuota(adminId): Promise<void>` (20/hour, `McpUsage` key `"sends:<adminId>:<YYYY-MM-DDTHH>"`) → `ServiceError(429, 'You have reached 20 AI sends this hour. Try again later or use the dashboard.', 'send_quota')` (used in Tasks 9–11).
  - One console line per MCP request: `[mcp] <tool|method> <adminId> <ok|error> <ms>ms` (no tokens, no arguments).
  - Kill switch: when `!getMcpConfig().enabled`, `/api/mcp` and `/api/mcp/oauth/*` → 503 `{error: 'AI connector is turned off'}`; well-known docs still served (if `PUBLIC_BASE_URL` set).

- [ ] **Step 1: Failing tests** (SDK `Client` + `StreamableHTTPClientTransport` with a pre-issued token from Task 6 `issueTokens`):
  - no token → 401 with exact `WWW-Authenticate` value; discovery docs have `resource === resourceUrl` and `authorization_servers === [publicBaseUrl]`.
  - `initialize` returns serverInfo name `nks-admin` and instructions containing the admin's name.
  - `tools/list` with a test-only tool defined `scope: 'admin.write', anyOf: [EmailUsers]`: hidden for read-only token; hidden for actor without EmailUsers; visible otherwise.
  - Review Focus 5: remove `use_ai_connector` from the group mid-test → next request 401 `invalid_token`; remove EmailUsers → tool disappears and direct call errors cleanly.
  - `MCP_ENABLED=false` → 503; GET `/api/mcp` → 405; 1.5 MB body → 413.
  - global per-IP limiter does not count `/api/mcp` (101 calls in a minute succeed).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Run root `npx tsc --noEmit -p tsconfig.json` and the page smoke suite (CORS/helmet changes must not affect pages). **Step 6: Checkpoint.**

### Task 9: Confirmations + identity, users and groups tools

**Files:**
- Create: `backend/src/mcp/confirmations.ts`, `backend/src/mcp/tools/identity.ts`, `backend/src/mcp/tools/users.ts`, `backend/src/mcp/tools/groups.ts`, `backend/src/mcp/tools/common.ts` (shared zod pieces: `limit`, `cursor`, `userRef`, `dateIST`)
- Test: `backend/test/mcp/confirmations.test.ts`, `backend/test/mcp/tools-users-groups.test.ts`

**Interfaces:**
- Consumes: Task 3 services, Task 8 `defineTool`/`McpContext`.
- Produces:
  - `createConfirmation(ctx, tool: string, prepared: unknown) → {confirmationToken: string; expiresAt: Date}` (stores hashed token, canonical-JSON SHA-256 of `prepared`, 15 min).
  - `consumeConfirmation<T>(ctx, tool: string, token: string, run: (prepared: T) => Promise<R>) → R` — atomic claim (`usedAt` set where `usedAt` absent); wrong admin/grant/tool/expired → `ServiceError(400, 'This preview has expired or does not belong to this action. Run the preview again.', 'confirmation_invalid')`; if already used by the same grant and `result` is stored → return stored `result` (Review Focus 1); store `result` after `run`; if `run` throws before sending, clear `usedAt` so the user can retry.
  - Common output fields: every date as `{iso, ist}` via `dateIST(d)`.
  - Tools per §9.1–9.3 with exact names: `whoami`, `search_users`, `get_user`, `create_user`, `list_user_groups`, `get_user_group`, `create_user_group`, `update_user_group`, `add_group_members`, `remove_group_member`, `set_group_fields`, `set_member_values`. Scopes, permissions, annotations as in the spec tables (`create_user` `destructiveHint:false, idempotentHint:false, openWorldHint:false`; `remove_group_member` and `set_group_fields` `destructiveHint:true`). `audit`: `always` for write tools, `personal-data` for `search_users`, `get_user`, `get_user_group`. Every input field has `.describe()`. Descriptions say when to use, what returns, related tools.

- [ ] **Step 1: Failing tests:**
  - confirmations: token works once; second call with same token returns identical stored result and creates no second side effect (count calls of a spy `run`); other admin's token → `confirmation_invalid`; 16 min later → `confirmation_invalid`; `run` throws before side effect → token usable again.
  - `whoami` lists permissions labels and available tool names for a read-only grant (no write tools).
  - `search_users` output has no `authKey`, `password`, `onboardingKey` keys even if service returned them (inject extra key to prove `pickOutput` strips).
  - `set_member_values` by email + label updates one cell; `get_user_group` returns it.
  - each write tool writes one `ai.tool_called` audit with `meta.clientName`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS. **Step 5: Checkpoint.**

### Task 10: Onboarding, notifications and audit tools

**Files:**
- Create: `backend/src/mcp/tools/onboarding.ts`, `backend/src/mcp/tools/notifications.ts`, `backend/src/mcp/tools/audit.ts`
- Test: `backend/test/mcp/tools-onboarding.test.ts`

**Interfaces:**
- Consumes: Task 5 services, Task 9 confirmations, Task 8 `consumeSendQuota`.
- Produces tools (§9.4, §9.6): `list_onboardings`, `get_onboarding_progress`, `preview_onboarding_invite`, `send_onboarding_invite`, `preview_onboarding_reminder`, `send_onboarding_reminder`, `list_notifications`, `mark_notifications_read` (`ids` required, 1–100), `search_audit_logs` (`viaAi` filter). Preview tools return `{preview: rendered, recipients, confirmationToken, expiresAt}` and the summary ends with exactly: "Show this preview to the user and send only after they confirm." Send tools: `openWorldHint: true`, `destructiveHint: false`, `idempotentHint: true` (thanks to confirmations); call `consumeSendQuota` inside `consumeConfirmation`'s `run`.

- [ ] **Step 1: Failing tests:** `list_onboardings` filter `status: 'pending', started: false`; progress has no seeded answer sentinel; invite preview → send delivers to fake SMTP with real link while preview text had `[personal onboarding link]`; tool responses never contain the `onboardingKey`; 21st send in an hour → `send_quota`; reminder on completed → isError with the route's message.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS. **Step 5: Checkpoint.**

### Task 11: Email tools, prompts

**Files:**
- Create: `backend/src/mcp/tools/emails.ts`, `backend/src/mcp/prompts.ts`
- Test: `backend/test/mcp/tools-emails.test.ts`

**Interfaces:**
- Consumes: Task 4 services, Task 9 confirmations, Task 8 quota.
- Produces tools (§9.5): `list_email_templates`, `list_conversations`, `list_sent_emails`, `get_sent_email`, `preview_email_to_user`, `send_email_to_user`, `preview_group_email`, `send_group_email`, `cancel_scheduled_email` (`destructiveHint:true`, description says "ask the user first"), `enable_replies` (mailbox errors become isError with the existing "Check that IMAP is enabled…" text). Input `body` = Markdown (§9.7); `sendAt` via `parseSendAt`. Send results report `sentNow`, `queued` ("the rest go out within about 5 minutes"), `failed`, `unthreaded`.
- Prompts (§10): `onboarding_status_report {groupId?, department?}`, `email_group {groupId}`, `reply_to_group_email {groupId}`, `remind_pending_onboardings {groupId?}` — each returns one user message describing the step order and the preview-confirm rule; registered only if the caller has the tools the prompt needs.

- [ ] **Step 1: Failing tests:**
  - preview → send for a single user delivers exactly the previewed subject, To, CC and body text (compare fake SMTP capture with preview); stored email has `createdVia: 'ai'`, `contentMarkdown` set.
  - reply preview subject `Re: <parent>`; delivered `In-Reply-To` = parent messageId.
  - group separate mode with `memberCc` and `onlyMembers`; combined BCC; Review Focus 4: remove a member after preview → send isError `recipients_changed` naming them, no mail sent.
  - Review Focus 3: `sendAt` naive → isError `send_at_timezone`; valid future → status scheduled, preview shows IST.
  - `enable_replies` against hoodiecrow recovers 2 of 3 as in `recover-test.js`.
  - `prompts/list` for an EmailUsers-only actor excludes the onboarding prompts.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS. **Step 5: Checkpoint.**

### Task 12: Dashboard: Connected AI apps, permissions label, audit filter, "via AI"

**Files:**
- Create: `backend/src/services/admin/ai-grants.service.ts`
- Modify: `backend/src/routes/admin.router.ts` (`GET /ai-grants`, `DELETE /ai-grants/:id`, `GET /ai-grants/all`), `frontend/administrator.html`, `frontend/js/admin.js`, `frontend/audit-logs.html`, `frontend/js/audit-logs.js`, `frontend/js/manage-users.js`, `frontend/js/user-group.js`, `frontend/css/admin.css`
- Test: `backend/test/services/ai-grants.service.test.ts`; scratchpad browser test `ai-grants-ui.js`

**Interfaces:**
- Produces:
  - `listMyGrants(actor) → {id, clientName, scopes, createdAt, lastUsedAt}[]` (requires `use_ai_connector`), `listAllGrants(actor)` (ManagePermissions; adds admin name/email), `revokeGrant(actor, {grantId})` (own grant, or any with ManagePermissions; sets `revokedAt/revokedBy`, revokes all its tokens, audits `ai.revoked`).
  - Dashboard card "Connected AI apps" (only with `use_ai_connector`): table App / Access ("Read only" | "Read and actions") / Connected / Last used / **Disconnect** (confirm dialog); connector URL `${location.origin}/api/mcp` with Copy button and the line "Add this as a custom connector in Claude or ChatGPT, then approve access when asked." Admins with Manage Permissions get an "All connected AI apps" section.
  - Audit-log page: category option "AI" and checkbox "Only actions done via AI" (`viaAi=true`).
  - Sent Emails detail (user and group): field "Sent via" = `AI (<client>)` when `createdVia === 'ai'`.

- [ ] **Step 1: Failing tests:** revoke own grant → tokens invalid (`verifyToken` throws); other admin's grant without ManagePermissions → 403; with → ok; audit entry written.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement backend + frontend. **Step 4:** Run → PASS.
- [ ] **Step 5:** Browser test `ai-grants-ui.js`: card visible only with permission, Disconnect removes row, audit filter shows AI entries, Sent via shown. Page smoke 30/30.
- [ ] **Step 6:** `bump-asset-version.sh`. **Step 7: Checkpoint.**

### Task 13: Privacy sweep, end-to-end OAuth with a real client flow, docs, full regression

**Files:**
- Create: `backend/test/mcp/privacy.test.ts`, scratchpad `mcp-e2e.js`, `docs/ai-connector.md`
- Modify: `backend/.env.example`

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Privacy test:** seed OnboardingData answers `SENTINEL-ANSWER-*`, doc names `SENTINEL-DOC-*`, an `onboardingKey`, an OTP and a password hash; call **every** read and preview tool with valid inputs for a full-permission admin; assert no response text or structured content contains any sentinel, the key, the OTP, `authKey`, or `$2` password-hash prefix; assert audit entries and `console` output captured during the run contain no `nksa_`/`nksr_` token.
- [ ] **Step 2:** Run → PASS (fix leaks at the `pickOutput` schema if any fail).
- [ ] **Step 3: End-to-end** `mcp-e2e.js` on the compiled stack (`MCP_ENABLED=true`, `PUBLIC_BASE_URL=http://localhost:3100`, localhost redirects on): SDK client with its OAuth client provider → dynamic registration → authorize → scripted consent (login + OTP from fake SMTP + Allow read and actions) → token → `whoami` → `preview_group_email` → `send_group_email` → fake SMTP shows the emails → refresh → disconnect in dashboard API → next call 401.
- [ ] **Step 4:** Full regression on the compiled build with 60 s pauses between suites: regression 45, replies 40, recover 14, invite attachments, email log 18, page smoke 30, reply UI 36, recover UI 4, consent UI, AI grants UI, `npm test`. Expected: all pass.
- [ ] **Step 5:** Write `docs/ai-connector.md`: what it is; enabling (`MCP_ENABLED`, `PUBLIC_BASE_URL`, allowlist, giving `use_ai_connector`); connecting from Claude (org admin adds custom connector URL), ChatGPT (connectors / developer mode), Claude Code (`claude mcp add --transport http nks-admin https://<site>/api/mcp`); what the AI can and can't do; how to disconnect; manual release checklist (MCP Inspector against a Vercel preview, then real client with a test admin, then enable in production for HR only).
- [ ] **Step 6:** Verify each vendor's current OAuth callback URL against its docs and update the default allowlist in `.env.example` and `docs/ai-connector.md`.
- [ ] **Step 7: Checkpoint** — report results to the user; stage only when asked (with the `API_BASE` swap).
