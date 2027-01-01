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

1. **Preview, show, confirm, then send.** Every email needs a `preview_*` call first. Show the preview to the user, wait for a clear yes, then call the matching `send_*` tool with the `confirmationToken`. Never make up a token and never treat your own judgement as the user's yes.
2. **You cannot send onboarding invites or reminders.** You prepare onboardings as **drafts** (`create_onboarding_draft`). An admin reviews them and opens them from View Onboardings in the dashboard and sends them. Reminders go out automatically every day at 9:30 AM IST to people idle for a day, and admins can press **Remind** in the dashboard. You can report who is pending, how many reminders they had and when the last one went out.
3. **Ask about optional items first, and point out what is left out.** Before a `preview_*` call or a draft, ask the user about the optional items listed in that tool's description (for example company, office, extra message, custom subject, CC, BCC, subtitle, schedule, documents to attach) unless they already said. Previews and drafts return `notIncluded`: plain sentences such as "No attachments (use create_upload_link to add files)" or "No CC". Read them out and, for emails, get an explicit yes that this is fine before sending.
4. **Resolve names to ids first.** Use `search_users`, `list_user_groups` or `get_user_group` before acting. Do not guess ids.
5. **Ask before destructive steps.** Ask before `remove_group_member`, `cancel_scheduled_email`, `update_scheduled_email` (show the `preview_scheduled_email_update` result first), `delete_onboarding_draft`, and `set_group_fields` when it would remove fields (that also removes those fields' values).
6. **Things you cannot see or do.** Send the user to the dashboard for:
   - sending onboarding invites and reminders (you only prepare drafts);
   - custom questions and the session length on an onboarding (the admin sets them when opening the draft);
   - onboarding answers and onboarding documents (or their names), onboarding links and keys, OTPs and passwords;
   - files the admin uploaded in the dashboard (you can only attach files uploaded through your own upload link, see section 5);
   - deleting users, creating admins, changing permissions or permission groups, changing passwords, expiring onboardings;
   - Google Sheets, Drive or Slack settings.
7. **Missing tools.** Only the tools this admin may use are listed. If a tool is missing, either their permission group does not allow it or the connection is read-only. Call `whoami` to see which and why.
8. **Times.** Dates come back as `{ "iso": "<UTC>", "ist": "<India time>" }`. Show the IST value to the user. A `sendAt` must include a timezone offset, for example `2027-01-05T09:30:00+05:30`; a time without an offset is refused (`send_at_timezone`). A date-only filter such as `2026-12-29` means that whole day in IST.
9. **Paging.** List tools take `limit` (default 25, max 100) and `cursor`. When a result has `nextCursor`, more results exist: call again with `cursor` set to it.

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
| `list_onboardings` | List onboardings by status and date, with `reminderCount` and `lastReminderAt` | View Onboarding List, View Onboarding Results, Manage Onboardings |
| `get_onboarding_progress` | See which fields are filled or missing (labels only, never answers), reminders sent and the last reminder time | View Onboarding List, View Onboarding Results |
| `list_onboarding_drafts` | List onboarding drafts waiting to be sent (or already sent), who prepared them and what is missing | Manage Onboardings, View Onboarding List |
| `list_onboarding_integrations` | List the Google Sheets and Google Drive syncs a draft can use, to ask the user which (or none) | Manage Onboardings |
| `list_onboarding_threads` | List earlier emails sent to a person (group and one-to-one), so the invite can be sent as a reply in one of them | Manage Onboardings |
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
| `preview_scheduled_email_update` → `update_scheduled_email` | Change a scheduled email that has not gone out (only the fields you give change; recipients and thread stay) | Email Users |
| `enable_replies` | Recover reply threads for older group emails | Email Users |
| `create_onboarding_draft` | Prepare an onboarding invite for one person as a draft (nothing is sent) | Manage Onboardings |
| `update_onboarding_draft`, `delete_onboarding_draft` | Change or delete a draft you created (AI drafts of this admin, not yet sent) | Manage Onboardings |
| `create_upload_link` | Get a 30-minute link where the user uploads documents for you to attach | Manage Onboardings, Email Users |
| `list_upload_link_files` | List the files uploaded through your link, with their `attachmentId`s | Manage Onboardings, Email Users |
| `mark_notifications_read` | Mark 1 to 100 notifications read | View Notifications |

### Prompts

The server offers four ready-made prompts, shown only when you have the tools they need: `onboarding_status_report`, `email_group`, `reply_to_group_email`, `pending_onboardings_report` (a report only: who is pending, idle days, reminders sent, last reminder time).

## 5. Sending emails

### The flow

1. Ask the user about the optional items the preview tool lists, unless they already said: CC, BCC, subtitle, a scheduled time, documents to attach, and per-member CC for separate group emails.
2. Call the `preview_*` tool.
   - It runs every check a real send would run.
   - It renders the email exactly as it will go out: subject, recipients, CC/BCC, attachments (name and size), body, schedule in IST, and the thread it replies to.
   - It returns `notIncluded`, a list of plain sentences naming what the email will not include ("No attachments (use create_upload_link to add files)" when nothing is attached, "No CC", "No BCC", "No subtitle", "No per-member CC", "Sends right after confirmation (not scheduled)" when they apply). The same lines appear in the text result under "Not included".
   - It returns a `confirmationToken`, valid once, for 15 minutes.
3. Show the user the subject, the recipients, the attachments, the body (or a faithful summary), when it will be sent, and the `notIncluded` list. Ask them to confirm that what is left out is fine.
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
- **Attachments.** Pass `attachmentIds` from `list_upload_link_files` (see "Attaching documents" below). In group emails every member gets the same files.

### Attaching documents

Files cannot travel through the chat, so the user uploads them on a web page:

1. Call `create_upload_link` with a short `purpose` (for example "Offer letter for Ada Lovelace"; no sensitive data). You get `uploadLinkId`, `url` and `expiresAt`.
2. Give the `url` to the user. It works for 30 minutes and takes up to 10 files (each about 4.5 MB at most; the page shows this limit and refuses larger files). The page shows "Uploading for <admin> via <your app>". Do not open the link yourself.
3. When the user says they are done, call `list_upload_link_files` with the `uploadLinkId`. It lists `attachmentId`, name, size and upload time. An empty list means nothing was uploaded yet.
4. Pass the `attachmentId`s as `attachmentIds` to `preview_email_to_user`, `preview_group_email`, `create_onboarding_draft` or `update_onboarding_draft`.

Only files uploaded through a link created in **this** connection can be attached. Any other id (for example a file the admin uploaded in the dashboard, or one uploaded through another AI app's link) is refused with `attachment_not_allowed`. The send step checks the files again. If the connection is disconnected or expires, its open links stop accepting files.

## 5a. Onboarding drafts

You cannot send onboarding invites. You prepare **drafts**; an admin finds them under View Onboardings in the dashboard (marked **Draft**), opens them, can edit them, add custom questions or change the session length, and sends each one from the form, one at a time, only once nothing is missing and there are no problems.

1. Before creating anything, call `list_onboarding_integrations` and `list_onboarding_threads` for the person, then ask only what the user has not already said, in at most two rounds of multiple-choice questions. If your app has a tool for multiple-choice questions (for example AskUserQuestion in Claude Code), use it so the user can click options; otherwise ask in one numbered message with the options listed.
   - Round 1: company (NK Securities Research, India / NK Securities Research & Tech, Dubai), office (Gurugram, GIFT City, Dubai, Singapore), department (Tech, Business), employment type (Full-time, Intern). These are required; never guess them.
   - Round 2: link expiry (for example 3, 7 or 14 days, or a date), Google Sheet (the set-up names, plus None), Google Drive sync (the set-up names, plus None), send in thread (New email, plus the person's earlier emails as "subject, date"; skip it when the office is Dubai or there are no earlier emails), and one multi-select question "Add anything else?" with Documents, Extra message, Custom subject (left out when a thread was picked, because the subject becomes "Re: <that subject>") and CC/BCC. Picking nothing means none.
   - Then ask only for the content of what was picked (for Documents, give an upload link from `create_upload_link`). Never ask about the same item twice and do not ask for a final confirmation: nothing is sent.
2. As soon as you have the answers (and, if Documents was picked, the user says the upload is done), call `create_onboarding_draft` once with `userId` or `email` (create the user with `create_user` first if needed), every required field, `sheetId` and `driveId` (an id from `list_onboarding_integrations`, or `null` for none), `replyToEmailId` (an `emailId` from `list_onboarding_threads`, or `null` for a new email; always `null` for Dubai), any optional items the user wants, and `userAnsweredOptionalItems: true`. The tool refuses a call without the required fields, without `sheetId`/`driveId`/`replyToEmailId` or without `userAnsweredOptionalItems: true`, so every draft you create is complete.
3. Show the user the returned summary:
   - `missing`: fields still needed before the draft can be sent. It is empty for drafts you create; it can list fields on drafts an admin saved from the dashboard.
   - `problems`: values that are set but must be fixed before it can be sent (for example "Link expiry date has passed", "CC has an invalid email: x"). Read them out.
   - `ready`: true when an admin can send it from the dashboard as it is.
   - `notIncluded`: for example "Session length (default 10:00) and custom questions can only be set by the admin when opening the draft in the dashboard", "Not recorded in a Google Sheet", "Documents not filed to Google Drive", "No attachments (use create_upload_link to add files)", "No extra message", "No extra CC".
4. Tell the user that nothing was sent and that an admin opens the draft from View Onboardings and sends it.

`update_onboarding_draft` changes only the fields you pass (an empty text or empty list removes a value; `attachmentIds` replaces the attached files). You can change or delete only drafts created through the AI for the same admin that are not sent yet; others are refused with `draft_not_editable`, sent drafts with `draft_sent`. Drafts do not count toward the 20 sends per hour.

Invalid values are refused with an error you should relay and fix with the user: unknown company, office, department or employment type, a bad email or more than 20 CC/BCC addresses, a title over 200 characters, a link expiry date that is not in the future, more attachments than allowed.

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
| `outcome_unknown` | It may have gone out | **Do not preview again.** Tell the user it may have been sent and ask them to check Sent Emails first. |
| `confirmation_invalid` | The token expired, was used for something else, or belongs to another tool | Run the preview again and get a fresh confirmation. |
| `send_quota` | 20 AI sends this hour already | The token stays valid until it expires. Try again later with the same token, or tell the user to use the dashboard. |
| `recipients_changed` | Group members were added or removed after the preview | Tell the user who changed, preview again, and confirm again. |
| `attachment_not_allowed` | An attachment is no longer allowed (see "Attaching documents") | Tell the user; preview again with files from a new upload link. The token stays valid. |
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
| Upload link | 30 minutes, 10 files, about 4.5 MB per file (the hosting request limit; stored files may be up to 10 MB); 30 uploads per minute per network, 20 per link |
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
| `attachment_not_allowed` | An `attachmentId` is not a file uploaded through a link from this connection | Use `create_upload_link` and `list_upload_link_files`. |
| `draft_not_editable`, `draft_sent` | The draft is not yours to change, or was already sent | Tell the user; an admin can change it in the dashboard. |
| `dashboard_only` | Custom questions or session length were sent for a draft | Only an admin can set these in the dashboard. |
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
You cannot send reminders. Use the `pending_onboardings_report` prompt (or `list_onboardings` with status pending) to show who is pending, idle days, `reminderCount` and `lastReminderAt`. Explain that the daily job at 9:30 AM IST reminds idle people automatically and that an admin can press **Remind** on the Onboardings page to send one now. If the user wants a custom message instead, offer a normal email with `preview_email_to_user` or `preview_group_email` (with `onlyMembers`).

**"Here is a CSV of new joiners, onboard them."**
1. Ask once, up front, for the details shared by all rows unless the CSV has them, and which differ per person: company, office, department, employment type, link expiry (all required), the Google Sheet and Drive sync (or none), and the optional items (extra message, custom subject, CC, BCC, documents). Explain that you prepare drafts and an admin sends them.
2. For each row, `search_users` by email. If the person exists, use them and flag it (skip them if `search_users` shows their latest onboarding is already pending or completed, unless the user says otherwise). If not, `create_user` with email, first name and last name.
3. For each person, `create_onboarding_draft` with every required field, `sheetId`, `driveId` and `userAnsweredOptionalItems: true`. If shared documents are needed, create one upload link first and reuse its `attachmentId`s for every draft.
4. Report per row: user created or existing, draft id, and any `problems`.
5. Tell the user to open View Onboardings, where the drafts are marked **Draft**, open each draft, check it, fix anything listed, and press **Send invite**. Drafts are sent one at a time. Drafts do not count toward the 20 sends per hour.

**Send timed out.**
Call the same `send_*` tool with the same token. Do not preview again.
