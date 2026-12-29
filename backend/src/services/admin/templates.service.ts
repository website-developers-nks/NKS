import { Types } from 'mongoose';
import { MessageTemplate } from '../../db/models/message-template.model';
import { Permission } from '../../db/models/permission-group.model';
import { AdminActor, ServiceError, assertPermission } from './actor';

export const TEMPLATE_PERMISSIONS = [Permission.ManageOnboardings, Permission.ManageUsers, Permission.EmailUsers];

export interface TemplateSummary {
  id: string;
  name: string;
  content: string;
  createdAt: Date;
}

export async function listTemplates(actor: AdminActor): Promise<TemplateSummary[]> {
  assertPermission(actor, ...TEMPLATE_PERMISSIONS);
  const templates = await MessageTemplate.find().sort({ name: 1 }).lean();
  return templates.map((t) => ({
    id: t._id.toString(),
    name: t.name,
    content: t.content,
    createdAt: t.createdAt,
  }));
}

export async function findTemplate(templateId: unknown): Promise<TemplateSummary> {
  if (typeof templateId !== 'string' || !Types.ObjectId.isValid(templateId)) {
    throw new ServiceError(400, 'Invalid template id.', 'invalid_template');
  }
  const template = await MessageTemplate.findById(templateId).lean();
  if (!template) throw new ServiceError(404, 'Template not found.', 'template_not_found');
  return { id: template._id.toString(), name: template.name, content: template.content, createdAt: template.createdAt };
}
