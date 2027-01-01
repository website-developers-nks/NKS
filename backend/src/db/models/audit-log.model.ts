import { Schema, model, Document, Types } from 'mongoose';

export enum AuditCategory {
  Auth = 'auth',
  User = 'user',
  Permission = 'permission',
  Onboarding = 'onboarding',
  Document = 'document',
  Config = 'config',
  Ai = 'ai',
  Recruitment = 'recruitment',
  Email = 'email',
}

export enum AuditAction {
  LoginFailed = 'auth.login_failed',
  LoginPasswordOk = 'auth.login_password_ok',
  LoginOtpFailed = 'auth.login_otp_failed',
  LoginSuccess = 'auth.login_success',
  Logout = 'auth.logout',
  PasswordChanged = 'auth.password_changed',

  UserCreated = 'user.created',
  UserDeleted = 'user.deleted',
  UserPermissionGroupChanged = 'user.permission_group_changed',

  PermissionGroupCreated = 'permission.group_created',
  PermissionGroupUpdated = 'permission.group_updated',
  PermissionGroupDeleted = 'permission.group_deleted',

  OnboardingCreated = 'onboarding.created',
  OnboardingExpired = 'onboarding.expired',
  OnboardingReminded = 'onboarding.reminded',
  OnboardingExported = 'onboarding.exported',
  OnboardingDraftCreated = 'onboarding.draft_created',
  OnboardingDraftUpdated = 'onboarding.draft_updated',
  OnboardingDraftDeleted = 'onboarding.draft_deleted',
  OnboardingDraftSent = 'onboarding.draft_sent',

  DocumentDownloaded = 'document.downloaded',

  ConfigSheetChanged = 'config.sheet_changed',
  ConfigDriveChanged = 'config.drive_changed',
  ConfigSlackChanged = 'config.slack_changed',

  AiConnected = 'ai.connected',
  AiRevoked = 'ai.revoked',
  AiTokenReuseDetected = 'ai.token_reuse_detected',
  AiToolCalled = 'ai.tool_called',
  AiUploadLinkCreated = 'ai.upload_link_created',
  AiFileUploaded = 'ai.file_uploaded',

  CvDownloaded = 'cv.downloaded',
  CvStatusChanged = 'cv.status_changed',

  ScheduledEmailUpdated = 'email.scheduled_updated',
}

export type AuditOutcome = 'success' | 'failure';

export interface IAuditLog extends Document {
  action: AuditAction;
  category: AuditCategory;
  outcome: AuditOutcome;
  actorUserId?: Types.ObjectId;
  actorEmail?: string;
  actorLabel: string;
  targetType?: string;
  targetId?: string;
  targetLabel?: string;
  ip?: string;
  userAgent?: string;
  meta?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const AUDIT_LOG_TTL_SECONDS = 180 * 24 * 60 * 60;

const AuditLogSchema = new Schema<IAuditLog>(
  {
    action: { type: String, enum: Object.values(AuditAction), required: true },
    category: { type: String, enum: Object.values(AuditCategory), required: true },
    outcome: { type: String, enum: ['success', 'failure'], default: 'success' },
    actorUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    actorEmail: { type: String, trim: true },
    actorLabel: { type: String, required: true, trim: true },
    targetType: { type: String, trim: true },
    targetId: { type: String, trim: true },
    targetLabel: { type: String, trim: true },
    ip: { type: String, trim: true },
    userAgent: { type: String, trim: true },
    meta: { type: Schema.Types.Mixed },
  },
  { timestamps: true },
);

AuditLogSchema.index({ createdAt: -1 });
AuditLogSchema.index({ category: 1, createdAt: -1 });
AuditLogSchema.index({ action: 1, createdAt: -1 });
AuditLogSchema.index({ actorUserId: 1, createdAt: -1 });
AuditLogSchema.index({ outcome: 1, createdAt: -1 });
AuditLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: AUDIT_LOG_TTL_SECONDS });

export const AuditLog = model<IAuditLog>('AuditLog', AuditLogSchema);
