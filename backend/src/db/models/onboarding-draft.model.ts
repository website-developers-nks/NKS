import { Schema, model, Document, Types } from 'mongoose';
import { Company, Department, EmploymentType, OfficeLocation } from './onboarding-auth.model';
import { ExtraFieldDef } from '../../lib/extra-fields';

export type OnboardingDraftStatus = 'draft' | 'sent';
export type OnboardingDraftVia = 'dashboard' | 'ai';

export interface IOnboardingDraft extends Document {
  user: Types.ObjectId;
  company?: Company;
  location?: OfficeLocation;
  department?: Department;
  employmentType?: EmploymentType;
  expirationDate?: Date;
  ttl?: number;
  title?: string;
  extraContent?: string;
  extraContentMarkdown?: string;
  cc: string[];
  bcc: string[];
  attachments: Types.ObjectId[];
  extraFields?: ExtraFieldDef[];
  sheetId?: Types.ObjectId;
  driveId?: Types.ObjectId;
  replyToEmailId?: Types.ObjectId;
  createdBy: Types.ObjectId;
  updatedBy?: Types.ObjectId;
  createdVia: OnboardingDraftVia;
  mcpClientName?: string;
  mcpGrant?: Types.ObjectId;
  status: OnboardingDraftStatus;
  sentOnboardingId?: Types.ObjectId;
  sentAt?: Date;
  sentBy?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const OnboardingDraftSchema = new Schema<IOnboardingDraft>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    company: { type: String, enum: Object.values(Company) },
    location: { type: String, enum: Object.values(OfficeLocation) },
    department: { type: String, enum: Object.values(Department) },
    employmentType: { type: String, enum: Object.values(EmploymentType) },
    expirationDate: { type: Date },
    ttl: { type: Number },
    title: { type: String },
    extraContent: { type: String },
    extraContentMarkdown: { type: String },
    cc: { type: [String], default: [] },
    bcc: { type: [String], default: [] },
    attachments: { type: [Schema.Types.ObjectId], ref: 'AdminAttachment', default: [] },
    extraFields: { type: Schema.Types.Mixed },
    sheetId: { type: Schema.Types.ObjectId, ref: 'SheetConfig' },
    driveId: { type: Schema.Types.ObjectId, ref: 'DriveConfig' },
    replyToEmailId: { type: Schema.Types.ObjectId, ref: 'ScheduledEmail' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    createdVia: { type: String, enum: ['dashboard', 'ai'], required: true },
    mcpClientName: { type: String },
    mcpGrant: { type: Schema.Types.ObjectId, ref: 'McpGrant' },
    status: { type: String, enum: ['draft', 'sent'], default: 'draft', required: true },
    sentOnboardingId: { type: Schema.Types.ObjectId, ref: 'OnboardingAuth' },
    sentAt: { type: Date },
    sentBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

OnboardingDraftSchema.index({ status: 1, createdAt: -1 });
OnboardingDraftSchema.index({ user: 1 });

export const OnboardingDraft = model<IOnboardingDraft>('OnboardingDraft', OnboardingDraftSchema);
