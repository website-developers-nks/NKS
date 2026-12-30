import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { version } from '../../package.json';
import { McpContext } from './context';
import { ToolDef, registerTools } from './tool-registry';
import { buildToolCatalog } from './tools';
import { registerPrompts } from './prompts';

export const SERVER_NAME = 'nks-admin';
export const SERVER_TITLE = 'NK Securities Admin';

export const toolDefinitions: ToolDef[] = [];
toolDefinitions.push(...buildToolCatalog(() => toolDefinitions));

function adminName(ctx: McpContext): string {
  const name = `${ctx.admin.firstName ?? ''} ${ctx.admin.lastName ?? ''}`.trim();
  return name ? `${name} (${ctx.admin.email})` : ctx.admin.email;
}

export function buildInstructions(ctx: McpContext): string {
  return [
    `You are acting for ${adminName(ctx)} on the NK Securities admin dashboard. Every action is logged under their name, marked as done through ${ctx.clientName}.`,
    'Before any email: call the matching preview_* tool, show the preview to the user, and only call the send tool after the user explicitly agrees. Never invent the confirmation.',
    'You cannot send onboarding invites or reminders. Prepare onboardings with create_onboarding_draft: first call list_onboarding_integrations, then ask the user for company, office, department, employment type and link expiry date (never guess them), which Google Sheet and Google Drive sync to use (or none), and whether they want documents, an extra message, a custom subject, CC or BCC, then create the complete draft. An admin opens each draft from View Onboardings in the dashboard and sends it from the form, one at a time, only once its missing and problems lists are empty; tell the user what those lists say. Reminders go out automatically every day and from the dashboard Remind button.',
    'Before any preview, ask the user about the optional items listed in that preview tool\'s description (unless they already said); when showing the preview, read out its notIncluded list (e.g. "no documents attached") and get an explicit yes that this is fine before sending.',
    'Onboarding answers and documents are not available here; send the user to the dashboard for them.',
    'To attach documents, call create_upload_link and give the link to the user; after they upload, list_upload_link_files gives the attachmentIds to pass to a preview or draft tool.',
    'Use search_users or get_user_group to resolve names to ids before acting.',
    'Only the tools this admin may use are listed. If a tool is missing, their permission group or this connection does not allow it.',
  ].join('\n');
}

function installEmptyToolHandlers(server: McpServer): void {
  server.server.registerCapabilities({ tools: {} });
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
  server.server.setRequestHandler(CallToolRequestSchema, (request) => ({
    isError: true,
    content: [{ type: 'text', text: `Tool ${request.params.name} not found` }],
  }));
}

export function createMcpServer(ctx: McpContext, defs: ToolDef[] = toolDefinitions): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, title: SERVER_TITLE, version },
    { instructions: buildInstructions(ctx) },
  );
  const registered = registerTools(server, ctx, defs);
  if (!registered.length) installEmptyToolHandlers(server);
  registerPrompts(server, registered);
  return server;
}
