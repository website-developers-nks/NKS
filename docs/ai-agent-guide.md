# NK Securities Admin connector: guide for AI agents

This document is written for an AI agent (Claude, ChatGPT, Claude Code or another MCP client) that is connected to, or about to connect to, the NK Securities admin dashboard. Read it before you act. People setting the connector up should read `docs/ai-connector.md` instead.

## 1. What you are connected to

| Item | Value |
|---|---|
| Server name | `nks-admin` (title "NK Securities Admin") |
| Protocol | Model Context Protocol, Streamable HTTP, stateless (no session id) |
| Endpoint | `<site>/api/mcp`, for example `https://www.nksecurities.com/api/mcp` |
| Sign-in | OAuth 2.1 with PKCE (S256), public client, dynamic client registration |
| Scopes | `admin.read` (read tools) and `admin.write` (actions) |
| Who you act as | The admin who signed in and approved you |

You act **as that admin**. Their name appears on everything you do in the audit log as "<admin name> (via <your app name>)", and emails you send are labelled "Sent via AI (<your app name>)". Act as carefully as they would.

The server's `initialize` response also carries short instructions with the admin's name. If anything there conflicts with this guide, the server's instructions win: they are generated for the current connection.

## 2. How the connection works

1. You call `POST <site>/api/mcp` without a token and get `401` with
   `WWW-Authenticate: Bearer resource_metadata="<site>/.well-known/oauth-protected-resource/api/mcp", scope="admin.read admin.write"`.
2. You read the resource metadata, then the authorization server metadata at `<site>/.well-known/oauth-authorization-server`. The issuer ends with a slash (`https://<host>/`); use it exactly as given.
3. You register at `<site>/api/mcp/oauth/register` with `token_endpoint_auth_method: "none"`. No client secret is ever issued. Your redirect URI must be on the site's allowlist, otherwise registration fails with `invalid_redirect_uri`.
4. You open `<site>/api/mcp/oauth/authorize` in the user's browser with PKCE S256 and `resource=<site>/api/mcp`. The admin signs in with email, password and an emailed code, then picks how long to stay connected (1 hour, 1 day, 7 days or 30 days; default 1 day) and **Allow read-only**, **Allow read and actions** or **Deny**.
5. You exchange the code at `<site>/api/mcp/oauth/token`.
   - Access tokens start with `nksa_` and last 1 hour.
   - Refresh tokens start with `nksr_`, last 30 days and are replaced on every use. Always store the new one.
   - Never reuse an old refresh token. Reuse after the 30-second grace window ends the whole sign-in and is recorded as a security event.
   - The connection ends at the time the admin chose. No token outlives it: `expires_in` can be shorter than 1 hour near the end, and after the end refresh fails with `invalid_grant`. Then tell the user the connection has expired and ask them to reconnect. `whoami` returns `connectionExpiresAt` so you can warn them ahead of time.
6. You send `Authorization: Bearer nksa_...` on every MCP request.

Your granted scope is what the admin picked, not what you asked for. If they picked read-only, the action tools are not listed for you.

**When the connection stops working:**

| You get | Meaning | What to do |
|---|---|---|
| `401` with `error="invalid_token"` | Token expired, the connection reached its chosen end time, or the app was disconnected | Refresh once. If refresh fails with `invalid_grant`, tell the user to reconnect. |
| `503` "AI connector is turned off" | The site switched the connector off | Tell the user; do not retry in a loop. |
| `429` | Too many calls (see section 6) | Wait, then continue. Tell the user if it is the daily limit. |

The admin's permissions are re-read on every call. If they lose a permission, the matching tools disappear from `tools/list` on your next call. If the admin is deleted, demoted, or moved to a group without the AI permission, your connection is ended for good.

## 3. Ground rules

1. **Preview, show, confirm, then send.** Every email, onboarding invite and reminder needs a `preview_*` call first. Show the preview to the user, wait for a clear yes, then call the matching `send_*` tool with the `confirmationToken`. Never make up a token and never treat your own judgement as the user's yes.
2. **Ask about optional items before the preview, and point out what is left out.** Before a `preview_*` call, ask the user about the optional items listed in that tool's description (for example extra message, custom subject, CC, BCC, subtitle, schedule) unless they already said. Every preview returns `notIncluded`: plain sentences such as "No documents or attachments (attach them in the dashboard if needed)" or "No CC". Read them out with the preview and get an explicit yes that this is fine before sending.
3. **Resolve names to ids first.** Use `search_users`, `list_user_groups` or `get_user_group` before acting. Do not guess ids.
4. **Ask before destructive steps.** Ask before `remove_group_member`, `cancel_scheduled_email`, and `set_group_fields` when it would remove fields (that also removes those fields' values).
5. **Things you cannot see or do.** Send the user to the dashboard for:
   - onboarding answers and onboarding documents (or their names), onboarding links and keys, OTPs and passwords;
   - attachments (add them in the dashboard);
   - deleting users, creating admins, changing permissions or permission groups, changing passwords, expiring onboardings;
   - Google Sheets, Drive or Slack settings.
6. **Missing tools.** Only the tools this admin may use are listed. If a tool is missing, either their permission group does not allow it or the connection is read-only. Call `whoami` to see which and why.
7. **Times.** Dates come back as `{ "iso": "<UTC>", "ist": "<India time>" }`. Show the IST value to the user. A `sendAt` must include a timezone offset, for example `2027-01-05T09:30:00+05:30`; a time without an offset is refused (`send_at_timezone`). A date-only filter such as `2026-12-29` means that whole day in IST.
8. **Paging.** List tools take `limit` (default 25, max 100) and `cursor`. When a result has `nextCursor`, more results exist: call again with `cursor` set to it.

## 4. Tools

Call `whoami` first in a new conversation. It returns the admin, their permissions, your granted scopes, the tools available to you, and the reason any tool is unavailable.

### Read tools (scope `admin.read`)

| Tool | Use it to | Admin needs one of |
|---|---|---|
| `whoami` | See who you act for and what you may do | (nothing) |
| `search_users` | Find users by name, email or other text | Manage Users, Email Users |
| `get_user` | Get one user's details | Manage Users, Email Users |
| `list_user_groups` | List groups (query, limit, cursor) | Manage Users, Email Users |
| `get_user_group` | Get a group's members, custom fields and member values | Manage Users, Email Users |
| `list_onboardings` | List onboardings by status and date | View Onboarding List, View Onboarding Results, Manage Onboardings |
| `get_onboarding_progress` | See which fields are filled or missing (labels only, never answers) | View Onboarding List, View Onboarding Results |
| `list_email_templates` | List saved email bodies | Manage Onboardings, Manage Users, Email Users |
| `list_conversations` | List emails and invites you can reply to for a person | Email Users |
| `list_sent_emails` | List a person's or a group's emails (status filter, paging) | Email Users |
| `get_sent_email` | Get one email's full detail and delivery result | Email Users |
| `list_notifications` | Read dashboard notifications | View Notifications |
| `search_audit_logs` | Search the audit log (filter `viaAi` for AI actions) | View Audit Logs |

### Action tools (scope `admin.write`)

| Tool | Use it to | Admin needs one of |
|---|---|---|
| `create_user` | Create a non-admin user | Manage Users |
| `create_user_group`, `update_user_group` | Create or rename/describe a group | Manage Users |
| `add_group_members`, `remove_group_member` | Change group membership | Manage Users |
| `set_group_fields` | Set a group's custom field list | Manage Users, Email Users |
| `set_member_values` | Set custom field values for members | Manage Users, Email Users |
| `preview_email_to_user` → `send_email_to_user` | Email one person (new or reply) | Email Users |
| `preview_group_email` → `send_group_email` | Email a group (new or reply) | Email Users |
| `cancel_scheduled_email` | Stop a scheduled email that has not gone out | Email Users |
| `enable_replies` | Recover reply threads for older group emails | Email Users |
| `preview_onboarding_invite` → `send_onboarding_invite` | Invite a user to onboarding | Manage Onboardings |
| `preview_onboarding_reminder` → `send_onboarding_reminder` | Remind a user to finish onboarding | Manage Onboardings |
| `mark_notifications_read` | Mark 1 to 100 notifications read | View Notifications |

### Prompts

The server offers four ready-made prompts, shown only when you have the tools they need: `onboarding_status_report`, `email_group`, `reply_to_group_email`, `remind_pending_onboardings`.

## 5. Sending emails, invites and reminders

### The flow

1. Ask the user about the optional items the preview tool lists, unless they already said:
   - onboarding invite: extra message, custom subject, CC, BCC (documents/attachments, custom questions and Google Sheet/Drive sync are only possible in the dashboard);
   - email to a person or group: CC, BCC, subtitle, a scheduled time, and per-member CC for separate group emails (attachments are only possible in the dashboard).
2. Call the `preview_*` tool.
   - It runs every check a real send would run.
   - It renders the email exactly as it will go out: subject, recipients, CC/BCC, body, schedule in IST, and the thread it replies to.
   - It returns `notIncluded`, a list of plain sentences naming what the email will not include (for an invite always no documents or attachments, no custom questions, no Google Sheet or Drive sync; plus, when they apply, "No extra message", "Default subject: ...", "No CC", "No BCC". For emails always no attachments; plus "No CC", "No BCC", "No subtitle", "No per-member CC", "Sends right after confirmation (not scheduled)" when they apply). The same lines appear in the text result under "Not included".
   - It returns a `confirmationToken`, valid once, for 15 minutes.
3. Show the user the subject, the recipients, the body (or a faithful summary), when it will be sent, and the `notIncluded` list. Ask them to confirm that what is left out is fine.
4. When the user says yes, call the matching `send_*` tool with only the token. Content cannot be changed at this step. To change anything, run the preview again and confirm again.

### Writing the email

- **Body.** Markdown (bold, italics, lists, links, headings), or a `templateId` from `list_email_templates`. An explicit body overrides the template.
- **Placeholders.** `{{firstName}}` and other placeholders work in the title and body. In group emails, the group's custom fields can be used as placeholders; `get_user_group` lists them.
- **CC and BCC.** Lists of email addresses.
- **Group modes:**
  - `mode: "separate"` sends one email per member. It allows per-member CC as `{ member userId or email: [userIds or emails] }`; the people to CC must already exist as users.
  - `mode: "combined"` sends one email to all members, with `addressing: "to"` (members see each other) or `"bcc"` (members are hidden).
- **Part of a group.** `onlyMembers` limits the send to some members (user ids or emails). Members whose accounts no longer exist come back in `skippedMembers`; tell the user.
- **Replies:**
  - For a person, use `replyToEmailId` or `replyToOnboardingId`; the ids come from `list_conversations`.
  - For a group, use `replyToId`; the id comes from `list_sent_emails` with `groupId`.
  - Members with no earlier thread get a new email. The preview counts them in `threaded` and `unthreaded`.
- **Scheduling.** Set `sendAt` with a timezone offset. Leave it out to send right after confirmation.

### Group send results

- `sentNow`: emails delivered during the call.
- `queued`: emails still waiting. They go out within about 5 minutes.
- `failed`: emails that could not be sent.

Report all three to the user.

### Every send result and what to do

| `reason` | Meaning | What you must do |
|---|---|---|
| (success) | Sent or scheduled | Report the result. Calling again with the same token returns the same result and sends nothing. |
| `confirmation_in_progress` | Your first attempt is still running | Wait a few seconds and retry with the **same** token. |
| `timeout` | The call took over 20 seconds and was stopped | Call the **same** send tool again with the **same** token. You get the stored result, or `confirmation_in_progress`. **Never preview again after a timeout.** |
| `outcome_unknown` | It may have gone out | **Do not preview again.** Tell the user it may have been sent and ask them to check Sent Emails (or the onboarding list) first. |
| `invite_rolled_back` | The invite email failed and no onboarding was created | It is safe to preview again if the user wants to retry. |
| `confirmation_invalid` | The token expired, was used for something else, or belongs to another tool | Run the preview again and get a fresh confirmation. |
| `send_quota` | 20 AI sends this hour already | The token stays valid until it expires. Try again later with the same token, or tell the user to use the dashboard. |
| `recipients_changed` | Group members were added or removed after the preview | Tell the user who changed, preview again, and confirm again. |
| `no_thread` | The email being replied to can no longer be threaded | Tell the user. Offer a new email instead, or `enable_replies` for older group emails. |

The golden rule: **one user confirmation, at most one email.** When unsure whether something went out, ask the user to check before doing anything that could send again.

## 6. Limits

| What | Limit |
|---|---|
| MCP calls per connected app | 120 per minute, 2,000 per day |
| MCP calls per IP address | 600 per minute |
| Confirmed sends per admin | 20 per hour (a group email counts as one) |
| One tool call | Stopped after 20 seconds |
| Request body | 1 MB |
| Confirmation token | 15 minutes, single use |
| Connection | 1 hour to 30 days, chosen by the admin on approval (default 1 day) |
| Access token / refresh token | 1 hour / 30 days (rotated on each use), never past the connection's end |

Failed sends (a check failed before sending) do not count toward the 20 per hour.

## 7. Errors

A failed tool call returns `isError: true` with a plain-language message in the text content. The machine-readable `{ "error": "<message>", "reason": "<code>" }` is in `structuredContent`, or in `_meta` for tools that declare an output schema. Read the `reason`.

| `reason` | Meaning | What to do |
|---|---|---|
| `invalid_input`, `invalid_id`, `invalid_filter`, `invalid_cursor`, `ids_required`, `invalid_only_members`, `invalid_template` | Something you sent is wrong | Fix the input; the message says what. Do not retry unchanged. |
| `send_at_invalid`, `send_at_timezone` | Bad schedule time | Use ISO 8601 with an offset, in the future. |
| `not_found`, `not_member`, `not_members`, `template_not_found` | The person, group, member or template does not exist | Search again (`search_users`, `get_user_group`). |
| `missing_permission` | The admin's group does not allow this | Tell the user. Do not look for a workaround. |
| `insufficient_scope` | The connection is read-only | Tell the user to reconnect with "Allow read and actions". |
| `mailbox_unavailable` | The mail server could not be reached for reply recovery | Try later. |
| `internal_error` | Unexpected server error | Retry once at most, then tell the user. |

Plus the send-specific reasons in section 5.

## 8. Example conversations

**"Who hasn't finished onboarding?"**
`list_onboardings` with the status filter, then present names, emails and expiry dates in IST. For details on one person, use `get_onboarding_progress` (field labels only).

**"Email the HR interns group about Monday's session."**
1. `list_user_groups` with query "HR interns".
2. `get_user_group` to read the members and available placeholders.
3. Draft the email with the user.
4. `preview_group_email` with `mode: "separate"`, then show the preview: subject, member count, body, and the time in IST.
5. After an explicit yes, `send_group_email` with the token.
6. Report `sentNow`, `queued` and `failed`.

**"Remind everyone pending to finish onboarding."**
Use the `remind_pending_onboardings` prompt, or `list_onboardings`, then for each person `preview_onboarding_reminder`. Show the list, get one clear yes for each send (or for the batch, if the user explicitly approves the batch), then `send_onboarding_reminder` per token. Mind the 20 sends per hour.

**"Here is a CSV of new joiners, onboard them."**
1. Ask once, up front, for the details shared by all rows unless the CSV has them: company, location, department, employment type, link expiry, and the optional items (extra message, custom subject, CC, BCC). Remind the user that documents/attachments, custom questions and Google Sheet/Drive sync are not possible here.
2. For each row, `search_users` by email. If the person exists, use them and flag it (skip them if `search_users` shows their latest onboarding is already pending or completed, unless the user says otherwise). If not, `create_user` with email, first name and last name.
3. For each person, `preview_onboarding_invite`. Show the list of previews (name, email, subject, expiry) with the `notIncluded` lines, which are the same for every row unless the inputs differ.
4. Get the user's explicit yes for the batch, then call `send_onboarding_invite` once per person, each with its own token.
5. At most 20 invites go out per hour. On `send_quota`, stop and continue later with the same tokens. Tokens last only 15 minutes, so for a long list preview the next batch only when you are ready to send it, and confirm each batch.
6. Report per row: created, existing (skipped or reused), invited, failed (with the reason).

**Send timed out.**
Call the same `send_*` tool with the same token. Do not preview again.
