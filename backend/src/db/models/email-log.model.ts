import { Schema, model, Document, Types } from 'mongoose';

export enum EmailLogStatus {
  Sent = 'sent',
  Failed = 'failed',
}

export interface EmailLogAddress {
  name?: string;
  address: string;
}

export interface EmailLogAttachment {
  filename: string;
  contentType?: string;
  sizeBytes: number;
}

export interface IEmailLog extends Document {
  type: string;
  company?: string;
  status: EmailLogStatus;
  from?: EmailLogAddress;
  to: EmailLogAddress[];
  cc: EmailLogAddress[];
  bcc: EmailLogAddress[];
  replyTo?: EmailLogAddress;
  subject: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  html?: string;
  text?: string;
  redacted: boolean;
  attachments: EmailLogAttachment[];
  smtpResponse?: string;
  accepted: string[];
  rejected: string[];
  error?: string;
  durationMs?: number;
  scheduledEmail?: Types.ObjectId;
  onboardingAuth?: Types.ObjectId;
  user?: Types.ObjectId;
  createdBy?: Types.ObjectId;
  batchId?: Types.ObjectId;
  userGroup?: Types.ObjectId;
  via?: 'ai';
  mcpClientName?: string;
  createdAt: Date;
  updatedAt: Date;
}

const AddressSchema = new Schema<EmailLogAddress>(
  { name: { type: String }, address: { type: String, required: true, lowercase: true, trim: true } },
  { _id: false },
);

const AttachmentSchema = new Schema<EmailLogAttachment>(
  { filename: { type: String, required: true }, contentType: { type: String }, sizeBytes: { type: Number, required: true } },
  { _id: false },
);

const EmailLogSchema = new Schema<IEmailLog>(
  {
    type: { type: String, required: true, index: true },
    company: { type: String },
    status: { type: String, enum: Object.values(EmailLogStatus), required: true, index: true },
    from: { type: AddressSchema },
    to: { type: [AddressSchema], default: [] },
    cc: { type: [AddressSchema], default: [] },
    bcc: { type: [AddressSchema], default: [] },
    replyTo: { type: AddressSchema },
    subject: { type: String, default: '' },
    messageId: { type: String, index: true },
    inReplyTo: { type: String },
    references: { type: [String], default: undefined },
    html: { type: String },
    text: { type: String },
    redacted: { type: Boolean, default: false },
    attachments: { type: [AttachmentSchema], default: [] },
    smtpResponse: { type: String },
    accepted: { type: [String], default: [] },
    rejected: { type: [String], default: [] },
    error: { type: String },
    durationMs: { type: Number },
    scheduledEmail: { type: Schema.Types.ObjectId, ref: 'ScheduledEmail', index: true },
    onboardingAuth: { type: Schema.Types.ObjectId, ref: 'OnboardingAuth', index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    batchId: { type: Schema.Types.ObjectId, index: true },
    userGroup: { type: Schema.Types.ObjectId, ref: 'UserGroup', index: true },
    via: { type: String, enum: ['ai'] },
    mcpClientName: { type: String, trim: true },
  },
  { timestamps: true },
);

EmailLogSchema.index({ 'to.address': 1, createdAt: -1 });
EmailLogSchema.index({ createdAt: -1 });

export const EmailLog = model<IEmailLog>('EmailLog', EmailLogSchema);
