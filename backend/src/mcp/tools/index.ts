import { ToolDef } from '../tool-registry';
import { createWhoamiTool } from './identity';
import { userTools } from './users';
import { groupTools } from './groups';
import { onboardingTools } from './onboarding';
import { notificationTools } from './notifications';
import { auditTools } from './audit';
import { emailTools } from './emails';

export function buildToolCatalog(catalog: () => ToolDef[]): ToolDef[] {
  return [createWhoamiTool(catalog), ...userTools, ...groupTools, ...onboardingTools, ...emailTools, ...notificationTools, ...auditTools];
}
