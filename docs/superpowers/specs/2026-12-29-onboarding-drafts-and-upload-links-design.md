# Onboarding drafts and AI upload links — design addendum

Addendum to `2026-12-28-admin-mcp-server-design.md`. Where the two disagree, this document wins.

## Why

- Onboarding invites create a personal link and often carry personal documents. The user wants a human to make the final send. The AI should only **prepare** onboardings.
- Admins also want to save their own half-finished invites. CSV batches should be easy to review and send one by one.
- The AI should be able to attach documents. AI apps cannot pass file bytes through MCP, so the user uploads the file through a short-lived link instead.
- A daily cron (`/api/cron/onboarding-reminders`, 04:00 UTC = 09:30 IST) already reminds idle pending onboardings, and the dashboard has a Remind button. AI reminders are not needed.

## Decisions (made by the user, 2026-12-29)

1. The AI can no longer send onboarding invites. It creates, edits, lists and deletes **onboarding drafts**. An admin sends them from the dashboard.
2. Dashboard: the Register Onboarding page gets **Save as draft**. Drafts are listed only in View Onboardings, with a **Draft** badge (the Register Onboarding page has no drafts list). A draft is opened from there in the normal form, completed or edited and sent from there, one at a time (multi-select send was removed: every send goes through the form's checks). Dashboard admins can save their own drafts too.
3. The AI can no longer send reminders. It can still report who is pending, how many reminders were sent and when the last one went out.
4. Attachments from the AI come **only** from upload links the AI created (option B). The AI cannot attach files the admin uploaded in the dashboard any other way.

## Removed AI tools

- `preview_onboarding_invite`, `send_onboarding_invite`, `preview_onboarding_reminder`, `send_onboarding_reminder`.
- The `remind_pending_onboardings` prompt becomes `pending_onboardings_report`. It produces a report only: who is pending, idle days, reminders sent, last reminder time. It ends by noting that the daily job reminds automatically and the dashboard has a Remind button.
- `list_onboardings` and `get_onboarding_progress` include `reminderCount` and `lastReminderAt` ({iso, ist}) where the data has them.

## Onboarding drafts

### Model `OnboardingDraft`

| Field | Notes |
|---|---|
| `user` | Required, a non-admin user id |
| `company`, `location`, `department`, `employmentType` | Same enums as the invite. Optional on a draft, required when sending. |
| `expirationDate` | Optional. Checked to be in the future only when sending. |
| `sessionLength` | Optional, same meaning as the dashboard form |
| `title`, `extraContentMarkdown`, `cc[]`, `bcc[]` | Optional |
| `attachments[]` | AdminAttachment ids |
| `extraFields` | Custom questions, same shape the invite route accepts. Dashboard only; the AI cannot set it. |
| `sheetId`, `driveId` | Dashboard only; the AI cannot set them |
| `createdBy`, `updatedBy` | Admin ids |
| `createdVia`, `mcpClientName` | `createdVia` is `'dashboard'` or `'ai'`; `mcpClientName` is the AI app's name |
| `status` | `'draft'` or `'sent'` |
| `sentOnboardingId`, `sentAt`, `sentBy` | Set when sent |
| timestamps | |

- Sent drafts are kept for history but hidden from the default list.
- Deleting a draft is a hard delete of a `'draft'` record. A sent draft cannot be deleted or edited.
- Index on `{ status: 1, createdAt: -1 }` and on `user`.

### Sending

Sending a draft goes through the **existing** invite creation code (`executeOnboardingInvite` / `createInvitedOnboarding`, with the draft's values). Validation, email content, attachments, Sheet/Drive sync, audit and EmailLog are therefore identical to sending from the form.

- On success: `status='sent'`, plus `sentOnboardingId`, `sentAt` and `sentBy`. This is an atomic compare-and-set from `'draft'` so a draft cannot be sent twice.
- On failure: the draft stays a draft and the error is returned for that draft.
- Readiness: each draft view has `missing` (empty required fields), `problems` (set values that must be fixed) and `ready`. A draft is **ready to send** only if the form would accept it: company, office location, department and employment type set to known values; a link expiry date in the future; a session length (if set) between 00:01 and 23:59 in whole minutes (no session length uses the form's 10:00 default); the person still exists and is not an admin; title at most 200 characters; extra message at most 50,000 characters; CC and BCC valid emails, at most 20 each; at most 10 attachments, all still available; valid custom questions; and the chosen Google Sheet / Drive sync still set up. `sendDraft` refuses with `400 draft_incomplete` and `{ missing, problems }` whenever any rule fails, so the rule is enforced on the server, not only in the UI.
- There is no batch send: drafts are sent one at a time from the form.

### REST routes

Under `/api/admin`, all `requireAdminAuth` + `requirePermission(ManageOnboardings)`, with the same CSRF/Origin protection as other admin routes:

| Route | Does |
|---|---|
| `GET /onboarding-drafts?status=draft&cursor&limit` | List |
| `GET /onboarding-drafts/:id` | One draft |
| `POST /onboarding-drafts` | Create |
| `PUT /onboarding-drafts/:id` | Update |
| `DELETE /onboarding-drafts/:id` | Delete |
| `POST /onboarding-drafts/:id/send` | Send one |

Audit actions: `onboarding.draft_created`, `onboarding.draft_updated`, `onboarding.draft_deleted`, `onboarding.draft_sent` (category onboarding). The send also writes the existing invite audit. Each action needs an entry in `CATEGORY_BY_ACTION`.

### Dashboard UI (`register-onboarding.html` + `js/register-onboarding.js`)

- A **Save as draft** button next to the send button. It saves the current form, including uploaded attachments, custom questions and Sheet/Drive, without requiring all fields.
- A **Drafts** section above the form, as a table:
  - columns: person (name + email), company, prepared by ("<admin>" or "<admin> via AI (<client>)"), created (IST), attachment count, status ("Ready to send" or "Needs completing. Missing: … To fix: …"), and actions **Open** ("Open to complete" when not ready) and **Delete**;
  - no checkboxes and no multi-select send.
- **Open** loads the draft into the form: every field, the attachments (as already-uploaded chips), custom questions and Sheet/Drive. Sending the form then sends the invite and marks that draft sent. Editing and saving updates the draft.
- The usual rules apply: textContent only for names, WCAG, relative `/api` paths, no code comments, asset version bump.

### AI tools (scope `admin.write`, permission Manage Onboardings)

| Tool | Does |
|---|---|
| `create_onboarding_draft` | `userId` or `email`, required company/location/department/employmentType/expirationDate, `sheetId` and `driveId` (an id from `list_onboarding_integrations`, or null for none) and `userAnsweredOptionalItems: true` (so the AI must ask for every field, the integrations, and about documents, message, subject, CC and BCC before creating), optional title/extraContent/cc/bcc/attachmentIds. Returns the draft summary, `missing` (fields still needed before it can be sent), `problems` (values to fix), `ready` and `notIncluded` ("session length and custom questions can only be set by the admin when opening the draft", "Not recorded in a Google Sheet", "Documents not filed to Google Drive"). The description says plainly that the AI cannot send invites: an admin opens drafts from View Onboardings and sends them from the form. |
| `update_onboarding_draft` | Only drafts with `createdVia='ai'` created by the same admin, still in draft status |
| `delete_onboarding_draft` | Same restriction |
| `list_onboarding_drafts` | Scope `admin.read`; Manage Onboardings or View Onboarding List. Drafts summary, with status filter. |
| `list_onboarding_integrations` | Scope `admin.read`; Manage Onboardings. Names (and sheet tab) of the Google Sheets and Drive syncs set up under Integrations, for the AI to ask which to use. |

No confirmation token is needed, because nothing is sent. The tool description tells the AI to ask about optional items first (company, office, department, employment type, expiry, message, CC/BCC, documents) and to show the user the draft summary afterwards. Draft creation does not count toward the send quota.

## Upload links (AI attachments)

### Flow

1. The AI calls `create_upload_link` (scope `admin.write`; Manage Onboardings or Email Users) with an optional `purpose` text.
2. It gets back `{ uploadLinkId, url, expiresAt }`. The URL is `<PUBLIC_BASE_URL>/mcp-upload.html#<token>`. Putting the token in the fragment keeps it out of server logs and Referer headers.
3. The AI gives the URL to the user. The user opens it and drops files. The page shows "Uploading for <admin name> via <client name>", the purpose and the expiry.
4. The AI calls `list_upload_link_files(uploadLinkId)` to get `[{ attachmentId, name, size, uploadedAt }]`.
5. The AI passes `attachmentIds` to `preview_email_to_user`, `preview_group_email`, `create_onboarding_draft` or `update_onboarding_draft`.

### Rules

- The token is 256-bit random and only its SHA-256 is stored (`McpUploadLink`: admin, grant, clientName, purpose, tokenHash, expiresAt, createdAt; TTL index removes the record a day after expiry).
- A link lasts **30 minutes** and accepts up to **10 files**. Each file has the same size limit as dashboard attachments, and the same 4.5 MB Vercel request limit applies; the page says so.
- The page reads the token from the URL fragment and sends it only in an `Authorization: Bearer nksu_…` header, never in a URL path or query, so it does not reach request logs. Info: `GET /api/mcp/upload/info`. Upload: `POST /api/mcp/upload` (multipart, one file per request, using the existing `uploadAdminAttachment`). It works without a dashboard session: the link is a short-lived secret. It is rate-limited per IP and per link. No log line, error or audit entry includes the token.
- The page performs no other action.
- Stored `AdminAttachment`s get `uploadedBy = admin`, `source = 'mcp_link'` and `uploadLink = linkId`.
- **Attach rule:** an AI-supplied `attachmentId` must be an AdminAttachment with `source='mcp_link'` whose upload link belongs to the **same admin and same grant**. Anything else is rejected with `attachment_not_allowed`. Dashboard-uploaded files are never attachable by the AI.
- Previews list attached file names and sizes. `notIncluded` drops "No attachments" when files are attached. Otherwise it says "No attachments (use create_upload_link to add files)".
- The send path loads the files exactly as dashboard sends do. Confirmations store attachment ids, and execute re-checks the ids still exist and are owned.
- A disconnected grant can still finish uploads to an open link? No. Uploads check that the link's grant is not revoked or expired.
- Audit: `ai.upload_link_created` and `ai.file_uploaded` (category ai; meta: file name, size, link id; never contents).

## Not changing

- Email sending (preview → confirm → send), group emails, limits and all other tools.
- Dashboard Remind button and the reminder cron.
