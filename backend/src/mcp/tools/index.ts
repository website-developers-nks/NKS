import { ToolDef } from '../tool-registry';
import { createWhoamiTool } from './identity';
import { userTools } from './users';
import { groupTools } from './groups';

export function buildToolCatalog(catalog: () => ToolDef[]): ToolDef[] {
  return [createWhoamiTool(catalog), ...userTools, ...groupTools];
}
