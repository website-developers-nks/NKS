import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { GetPromptResult } from '@modelcontextprotocol/sdk/types.js';

const CONFIRM_RULE =
  'Never send anything without the user\'s explicit go-ahead: always call the preview tool first, show the user the preview (recipients, subject, text, schedule), and call the send tool with the confirmationToken only after they confirm. Never invent a token.';

type PromptArgs = Record<string, string | undefined>;

export interface PromptDefinition {
  name: string;
  title: string;
  description: string;
  requires: string[];
  args: z.ZodRawShape;
  build(args: PromptArgs, available: Set<string>): string;
}

function scopeLine(args: PromptArgs): string {
  const parts: string[] = [];
  if (args.groupId) parts.push(`members of the user group with id ${args.groupId} (pass groupId to list_onboardings)`);
  if (args.department) parts.push(`the ${args.department} department (pass department to list_onboardings)`);
  return parts.length ? `Limit it to ${parts.join(' and ')}.` : 'Cover all onboardings.';
}

const optionalGroupId = z.string().optional().describe('Optional user group id (from list_user_groups) to limit it to that group.');
const requiredGroupId = z.string().describe('The user group id (from list_user_groups).');

export const promptDefinitions: PromptDefinition[] = [
  {
    name: 'onboarding_status_report',
    title: 'Onboarding status report',
    description: 'Summarise who has not started, who is in progress and who has submitted their onboarding.',
    requires: ['list_onboardings'],
    args: {
      groupId: optionalGroupId,
      department: z.string().optional().describe('Optional department: tech or business.'),
    },
    build: (args) =>
      [
        'Write an onboarding status report for me.',
        scopeLine(args),
        'Steps:',
        '1. Call list_onboardings with status pending and started false: these people have not started. Page through with cursor until nextCursor is absent.',
        '2. Call list_onboardings with status pending and started true: these are in progress (show filled field counts and last activity).',
        '3. Call list_onboardings with status completed: these have submitted.',
        '4. Optionally list status expired separately.',
        'Present three short lists (not started / in progress / submitted) with names, emails and expiry dates in IST, then the totals.',
        'Onboarding answers and documents are not available here; point me to the dashboard if I ask for them. Do not send anything.',
      ].join('\n'),
  },
  {
    name: 'email_group',
    title: 'Email a user group',
    description: 'Look at a group, ask what to send, preview the email, and send it after confirmation.',
    requires: ['get_user_group', 'preview_group_email', 'send_group_email'],
    args: { groupId: requiredGroupId },
    build: (args) =>
      [
        `Help me email the user group with id ${args.groupId}.`,
        'Steps:',
        `1. Call get_user_group with groupId ${args.groupId} and tell me the group name, how many members it has and which custom fields can be used as placeholders.`,
        '2. Ask me what to send: the title, the message (Markdown), separate emails per member or one combined email (to or bcc), any CC, whether it should be limited to some members (onlyMembers), and whether to schedule it (sendAt with a timezone offset). list_email_templates has saved bodies.',
        '3. Call preview_group_email and show me the recipients, the sample email and the schedule in IST.',
        '4. Wait for my explicit confirmation, then call send_group_email with the confirmationToken and report sentNow, queued and failed.',
        CONFIRM_RULE,
      ].join('\n'),
  },
  {
    name: 'reply_to_group_email',
    title: 'Reply to a group email',
    description: 'Find the last replyable group email, enable replies if needed, preview a reply and send it after confirmation.',
    requires: ['list_sent_emails', 'enable_replies', 'preview_group_email', 'send_group_email'],
    args: { groupId: requiredGroupId },
    build: (args) =>
      [
        `Help me reply to the latest email sent to the user group with id ${args.groupId}.`,
        'Steps:',
        `1. Call list_sent_emails with groupId ${args.groupId} and status sent. Pick the newest entry and show me its subject and date; ask if that is the one.`,
        '2. If it is not replyable or missingThread is above 0, call enable_replies with the groupId and the entry id, and tell me how many copies were recovered and how many were not found (those people get a new email instead).',
        '3. Ask me what the reply should say. Use the same mode as the original (separate replies need mode separate; a combined email can be answered with mode combined).',
        '4. Call preview_group_email with replyToId set to the entry id and show me the preview, including threaded and unthreaded counts.',
        '5. Wait for my explicit confirmation, then call send_group_email with the confirmationToken and report the result.',
        CONFIRM_RULE,
      ].join('\n'),
  },
  {
    name: 'remind_pending_onboardings',
    title: 'Remind pending onboardings',
    description: 'List pending onboardings and send reminders one by one, or one group email to just those people.',
    requires: ['list_onboardings', 'preview_onboarding_reminder', 'send_onboarding_reminder'],
    args: { groupId: optionalGroupId },
    build: (args, available) => {
      const groupOption = available.has('preview_group_email') && available.has('send_group_email') && args.groupId
        ? `Alternatively, if I prefer one message, call preview_group_email for group ${args.groupId} with mode separate and onlyMembers set to the user ids of the pending people, show me the preview, and call send_group_email only after I confirm.`
        : '';
      return [
        'Help me remind people who have not finished their onboarding.',
        args.groupId ? `Only members of the user group with id ${args.groupId} (pass groupId to list_onboardings).` : 'Cover all pending onboardings.',
        'Steps:',
        '1. Call list_onboardings with status pending (page through with cursor). Show me who has not started and who is in progress, with expiry dates in IST and how many reminders they already had.',
        '2. Ask me whom to remind.',
        '3. For each chosen person, call preview_onboarding_reminder with their onboarding id, show me the preview, and call send_onboarding_reminder with that token only after I confirm. Do them one at a time.',
        groupOption,
        CONFIRM_RULE,
      ]
        .filter(Boolean)
        .join('\n');
    },
  },
];

function stringArgs(args: Record<string, unknown> | undefined): PromptArgs {
  const out: PromptArgs = {};
  for (const [key, value] of Object.entries(args ?? {})) if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  return out;
}

export function registerPrompts(server: McpServer, availableTools: string[], defs: PromptDefinition[] = promptDefinitions): string[] {
  const available = new Set(availableTools);
  const registered: string[] = [];
  for (const def of defs) {
    if (!def.requires.every((tool) => available.has(tool))) continue;
    server.registerPrompt(
      def.name,
      { title: def.title, description: def.description, argsSchema: def.args },
      (args: Record<string, unknown>): GetPromptResult => ({
        description: def.description,
        messages: [{ role: 'user', content: { type: 'text', text: def.build(stringArgs(args), available) } }],
      }),
    );
    registered.push(def.name);
  }
  return registered;
}
