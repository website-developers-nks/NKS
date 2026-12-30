import { Schema, model, Document, Types } from 'mongoose';
import { IUser } from './user.model';
import { ExtraFieldDef, ExtraFieldType } from '../../lib/extra-fields';

export enum OfficeLocation {
  Gurugram = 'gurugram',
  GiftCity = 'gift_city',
  Dubai = 'dubai',
  Singapore = 'singapore',
}

export enum Company {
  NKSR = 'nksecurities',
  NKSRT = 'nk securities research & tech',
}

export enum Department {
  Tech = 'tech',
  Business = 'business',
}

export enum EmploymentType {
  FullTime = 'full_time',
  Intern = 'intern',
}

const EMPLOYMENT_TYPE_LABELS: Record<EmploymentType, string> = {
  [EmploymentType.FullTime]: 'Full-Time Employee',
  [EmploymentType.Intern]: 'Intern',
};

export function employmentTypeOf(auth: { employmentType?: EmploymentType }): EmploymentType {
  return auth.employmentType ?? EmploymentType.FullTime;
}

export function employmentTypeLabel(auth: { employmentType?: EmploymentType }): string {
  return EMPLOYMENT_TYPE_LABELS[employmentTypeOf(auth)];
}

export enum OnboardingExpiryReason {
  TooManyDocUploads = 'too_many_doc_uploads',
  TooManyPresignRequests = 'too_many_presign_requests',
  TooManySyncRequests = 'too_many_sync_requests',
  TooManyFieldEdits = 'too_many_field_edits',
  TooManySubmitAttempts = 'too_many_submit_attempts',
  LinkExpirationDatePassed = 'link_expiration_date_passed',
  AdminExpired = 'admin_expired',
}

export interface IOnboardingAuth extends Document {
  authKey?: string;
  onboardingKey: string;
  user: Types.ObjectId | IUser;
  ttl: number;
  expirationDate?: Date;
  company: Company;
  lastVerified?: Date;
  otpSendCount: number;
  onboardingDataId?: Types.ObjectId;
  completed: boolean;
  location: OfficeLocation;
  department?: Department;
  employmentType?: EmploymentType;
  docCount: number;
  expired: boolean;
  expiredReason?: OnboardingExpiryReason;
  expiredAt?: Date;
  expiredBy?: Types.ObjectId | IUser;
  syncRequestCount: number;
  submitAttempts: number;
  lastActivityAt?: Date;
  cc?: string[];
  bcc?: string[];
  extraContent?: string;
  lastReminderAt?: Date;
  reminderCount: number;
  inviteMessageId?: string;
  inviteSubject?: string;
  inviteReferences?: string[];
  inviteMailbox?: Company;
  threadEmail?: Types.ObjectId;
  title?: string;
  attachmentIds?: string[];
  sheetConfig?: Types.ObjectId;
  syncQueuedAt?: Date;
  syncAttempts: number;
  sheetSyncedAt?: Date;
  sheetError?: string;
  slackThreads?: Map<string, string>;
  driveConfig?: Types.ObjectId;
  driveSyncedAt?: Date;
  driveError?: string;
  driveFiles?: Map<string, string>;
  extraFields?: ExtraFieldDef[];
  createdAt: Date;
  updatedAt: Date;
}

const OnboardingAuthSchema = new Schema<IOnboardingAuth>(
  {
    authKey: { type: String, unique: true, sparse: true },
    onboardingKey: { type: String, required: true, unique: true, index:true },
    ttl: { type: Number, required: true },
    expirationDate: { type: Date },
    company: { type: String, enum: Object.values(Company), required: true },
    otpSendCount: { type: Number, default: 0 },
    lastVerified: { type: Date },
    onboardingDataId: { type: Schema.Types.ObjectId, ref: 'OnboardingData' },
    completed: { type: Boolean, default: false },
    location: { type: String, enum: Object.values(OfficeLocation), required: true },
    department: { type: String, enum: Object.values(Department) },
    employmentType: { type: String, enum: Object.values(EmploymentType) },
    docCount: { type: Number, default: 0 },
    expired: { type: Boolean, default: false },
    expiredReason: { type: String, enum: Object.values(OnboardingExpiryReason) },
    expiredAt: { type: Date },
    expiredBy: { type: Schema.Types.ObjectId, ref: 'User' },
    syncRequestCount: { type: Number, default: 0 },
    submitAttempts: { type: Number, default: 0 },
    lastActivityAt: { type: Date },
    lastReminderAt: { type: Date },
    reminderCount: { type: Number, default: 0 },
    inviteMessageId: { type: String },
    inviteSubject: { type: String },
    inviteReferences: { type: [String], default: undefined },
    inviteMailbox: { type: String, enum: Object.values(Company) },
    threadEmail: { type: Schema.Types.ObjectId, ref: 'ScheduledEmail' },
    title: { type: String },
    attachmentIds: { type: [String], default: undefined },
    sheetConfig: { type: Schema.Types.ObjectId, ref: 'SheetConfig' },
    syncQueuedAt: { type: Date },
    syncAttempts: { type: Number, default: 0 },
    sheetSyncedAt: { type: Date },
    sheetError: { type: String },
    slackThreads: { type: Map, of: String, default: undefined },
    driveConfig: { type: Schema.Types.ObjectId, ref: 'DriveConfig' },
    driveSyncedAt: { type: Date },
    driveError: { type: String },
    driveFiles: { type: Map, of: String, default: undefined },
    extraFields: {
      type: [new Schema<ExtraFieldDef>({
        key: { type: String, required: true },
        label: { type: String, required: true },
        type: { type: String, enum: Object.values(ExtraFieldType), required: true },
        required: { type: Boolean, default: false },
        help: { type: String },
        maxLength: { type: Number },
        min: { type: Number },
        max: { type: Number },
        options: { type: [String] },
      }, { _id: false })],
      default: undefined,
    },
    cc: { type: [String] },
    bcc: { type: [String] },
    extraContent: { type: String },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
);

export const OnboardingAuth = model<IOnboardingAuth>('OnboardingAuth', OnboardingAuthSchema);
