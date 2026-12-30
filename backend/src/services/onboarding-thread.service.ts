import { Types } from 'mongoose';
import { ScheduledEmail, ScheduledEmailStatus } from '../db/models/scheduled-email.model';
import { Company, IOnboardingAuth, OfficeLocation } from '../db/models/onboarding-auth.model';
import { replyThread } from './scheduled-email.service';
import { ServiceError } from './admin/actor';

export const THREAD_MAILBOX = Company.NKSR;
export const THREAD_LIST_LIMIT = 30;
export const THREAD_NOT_ALLOWED = 'Sending in an existing email thread is not available for the Dubai office. Send it as a new email.';
export const THREAD_NOT_FOUND = 'That email was not sent to this person, or it can no longer be replied to. Choose another thread or send a new email.';

export interface InviteThread {
  emailId: string;
  subject: string;
  inReplyTo: string;
  references: string[];
}

export interface ThreadEmail {
  id: string;
  subject: string;
  sentAt: Date | null;
}

export function threadAllowedFor(location: string | null | undefined): boolean {
  return location !== OfficeLocation.Dubai;
}

function sentToUser(userId: string | Types.ObjectId) {
  return {
    $or: [{ user: userId }, { recipients: userId }],
    status: ScheduledEmailStatus.Sent,
    messageId: { $exists: true, $ne: '' },
  };
}

export async function listThreadEmails(userId: string | Types.ObjectId): Promise<ThreadEmail[]> {
  if (!Types.ObjectId.isValid(String(userId))) return [];
  const emails = await ScheduledEmail.find(sentToUser(userId), { _id: 1, title: 1, subject: 1, sentAt: 1 })
    .sort({ sentAt: -1 })
    .limit(THREAD_LIST_LIMIT)
    .lean();
  return emails.map((email) => ({
    id: String(email._id),
    subject: email.subject || email.title,
    sentAt: email.sentAt ?? null,
  }));
}

export async function findThreadEmail(userId: string | Types.ObjectId, emailId: string | Types.ObjectId): Promise<InviteThread | null> {
  if (!Types.ObjectId.isValid(String(userId)) || !Types.ObjectId.isValid(String(emailId))) return null;
  const parent = await ScheduledEmail.findOne({ _id: emailId, ...sentToUser(userId) }).lean();
  const thread = parent ? replyThread(parent) : null;
  if (!parent || !thread) return null;
  return { emailId: String(parent._id), ...thread };
}

export async function resolveInviteThread(
  userId: string | Types.ObjectId,
  emailId: string,
  location: string | null | undefined,
): Promise<InviteThread> {
  if (!threadAllowedFor(location)) throw new ServiceError(400, THREAD_NOT_ALLOWED, 'thread_not_allowed');
  if (!Types.ObjectId.isValid(emailId)) throw new ServiceError(400, 'Invalid email thread.', 'invalid_input');
  const thread = await findThreadEmail(userId, emailId);
  if (!thread) throw new ServiceError(404, THREAD_NOT_FOUND, 'thread_not_found');
  return thread;
}

export function inviteMailbox(auth: Pick<IOnboardingAuth, 'company' | 'inviteMailbox'>): Company {
  return auth.inviteMailbox ?? auth.company;
}

export function followUpThread(
  auth: Pick<IOnboardingAuth, 'inviteMessageId' | 'inviteSubject' | 'inviteReferences'>,
): { subject?: string; inReplyTo?: string; references?: string[] } {
  const messageId = auth.inviteMessageId;
  if (!messageId) return {};
  const subject = auth.inviteSubject ? (/^re:/i.test(auth.inviteSubject) ? auth.inviteSubject : `Re: ${auth.inviteSubject}`) : undefined;
  return {
    ...(subject ? { subject } : {}),
    inReplyTo: messageId,
    references: [...(auth.inviteReferences ?? []), messageId],
  };
}
