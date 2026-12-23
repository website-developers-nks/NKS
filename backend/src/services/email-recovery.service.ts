import { ImapFlow } from 'imapflow';
import { ScheduledEmail, IScheduledEmail } from '../db/models/scheduled-email.model';
import { IUser } from '../db/models/user.model';

const MATCH_WINDOW_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RecoveryResult {
  total: number;
  recovered: number;
  notFound: number;
}

interface SentCopy {
  messageId: string;
  subject: string;
  date: number;
  to: string[];
}

export class MailboxAccessError extends Error {}

function mailboxConfig() {
  return {
    host: process.env.IMAP_HOST || 'imap.gmail.com',
    port: Number(process.env.IMAP_PORT || 993),
    secure: (process.env.IMAP_SECURE ?? 'true') !== 'false',
    user: process.env.SMTP_INDIA_USER ?? '',
    pass: process.env.SMTP_INDIA_PASS ?? '',
  };
}

export function sentMailboxAccount(): string {
  return mailboxConfig().user;
}

async function readSentCopies(from: Date, until: Date): Promise<SentCopy[]> {
  const config = mailboxConfig();
  if (!config.user || !config.pass) throw new MailboxAccessError('The sending mailbox is not configured.');

  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
    logger: false,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });

  try {
    await client.connect();
  } catch (err) {
    throw new MailboxAccessError(`Could not sign in to ${config.user} over IMAP: ${(err as Error).message}`);
  }

  try {
    const boxes = await client.list();
    const sentBox = boxes.find((box) => box.specialUse === '\\Sent')?.path ?? '[Gmail]/Sent Mail';
    const lock = await client.getMailboxLock(sentBox);
    try {
      const uids = await client.search(
        { since: new Date(from.getTime() - DAY_MS), before: new Date(until.getTime() + 2 * DAY_MS) },
        { uid: true },
      );
      if (!uids || !uids.length) return [];

      const copies: SentCopy[] = [];
      for await (const message of client.fetch(uids, { envelope: true }, { uid: true })) {
        const envelope = message.envelope;
        if (!envelope?.messageId || !envelope.date) continue;
        copies.push({
          messageId: envelope.messageId,
          subject: (envelope.subject ?? '').trim(),
          date: new Date(envelope.date).getTime(),
          to: [...(envelope.to ?? []), ...(envelope.cc ?? [])]
            .map((address) => (address.address ?? '').toLowerCase())
            .filter(Boolean),
        });
      }
      return copies;
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => undefined);
  }
}

function expectedRecipient(record: IScheduledEmail): string | null {
  if (Array.isArray(record.recipients)) {
    if (record.addressing === 'bcc') return null;
    const first = record.recipients[0] as IUser | undefined;
    return first?.email?.toLowerCase() ?? null;
  }
  return (record.user as IUser | undefined)?.email?.toLowerCase() ?? null;
}

function bestMatch(record: IScheduledEmail, copies: SentCopy[], taken: Set<string>): SentCopy | null {
  const subject = (record.subject || record.title).trim();
  const sentAt = new Date(record.sentAt ?? record.scheduledAt).getTime();
  const recipient = expectedRecipient(record);

  let best: SentCopy | null = null;
  for (const copy of copies) {
    if (taken.has(copy.messageId)) continue;
    if (copy.subject !== subject) continue;
    if (Math.abs(copy.date - sentAt) > MATCH_WINDOW_MS) continue;
    if (recipient && !copy.to.includes(recipient)) continue;
    if (!best || Math.abs(copy.date - sentAt) < Math.abs(best.date - sentAt)) best = copy;
  }
  return best;
}

export async function recoverMessageIds(records: IScheduledEmail[]): Promise<RecoveryResult> {
  const pending = records.filter((record) => !record.messageId && record.sentAt);
  if (!pending.length) return { total: 0, recovered: 0, notFound: 0 };

  await ScheduledEmail.populate(pending, [
    { path: 'user', select: 'email' },
    { path: 'recipients', select: 'email' },
  ]);

  const times = pending.map((record) => new Date(record.sentAt!).getTime());
  const copies = await readSentCopies(new Date(Math.min(...times)), new Date(Math.max(...times)));

  const taken = new Set<string>();
  let recovered = 0;
  for (const record of pending) {
    const match = bestMatch(record, copies, taken);
    if (!match) continue;
    taken.add(match.messageId);
    await ScheduledEmail.updateOne({ _id: record._id, messageId: { $exists: false } }, { messageId: match.messageId });
    recovered += 1;
  }

  return { total: pending.length, recovered, notFound: pending.length - recovered };
}
