import nodemailer, { Transporter, SentMessageInfo } from 'nodemailer';
import { Types } from 'mongoose';
import { BaseEmail, EmailAddress } from './base.email';
import { Company, OfficeLocation } from '../db/models/onboarding-auth.model';
import { EmailLog, EmailLogStatus } from '../db/models/email-log.model';

export interface EmailLogContext {
  scheduledEmail?: Types.ObjectId;
  onboardingAuth?: Types.ObjectId;
  user?: Types.ObjectId;
  createdBy?: Types.ObjectId;
  batchId?: Types.ObjectId;
  userGroup?: Types.ObjectId;
  via?: 'ai';
  mcpClientName?: string;
}

function addressList(value: EmailAddress | EmailAddress[] | undefined): EmailAddress[] {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value]).filter((entry) => !!entry?.address);
}

function attachmentSize(content: unknown): number {
  if (Buffer.isBuffer(content)) return content.length;
  if (typeof content === 'string') return Buffer.byteLength(content);
  return 0;
}

export interface SendResult {
  messageId: string;
  accepted: string[];
  rejected: string[];
}

export interface EmailPreview {
  type: string;
  from: unknown;
  to: unknown;
  subject: string;
  html: string;
  text: string;
}

interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromName: string;
  fromAddress: string;
}

function getSmtpConfig(company: Company): SmtpConfig {
  if (company === Company.NKSRT) {
    return {
      host: process.env.SMTP_DUBAI_HOST ?? '',
      port: Number(process.env.SMTP_DUBAI_PORT ?? 587),
      secure: process.env.SMTP_DUBAI_SECURE === 'true',
      user: process.env.SMTP_DUBAI_USER ?? '',
      pass: process.env.SMTP_DUBAI_PASS ?? '',
      fromName: process.env.SMTP_DUBAI_FROM_NAME ?? 'NKS Research & Technology',
      fromAddress: process.env.SMTP_DUBAI_FROM_ADDRESS ?? 'no-reply@nksecurities.ae',
    };
  }
  return {
    host: process.env.SMTP_INDIA_HOST ?? '',
    port: Number(process.env.SMTP_INDIA_PORT ?? 587),
    secure: process.env.SMTP_INDIA_SECURE === 'true',
    user: process.env.SMTP_INDIA_USER ?? '',
    pass: process.env.SMTP_INDIA_PASS ?? '',
    fromName: process.env.SMTP_INDIA_FROM_NAME ?? 'NK Securities Research',
    fromAddress: process.env.SMTP_INDIA_FROM_ADDRESS ?? 'no-reply@nksecurities.com',
  };
}

function buildTransport(company: Company): Transporter {
  const isDev = process.env.NODE_ENV !== 'production';
  const config = getSmtpConfig(company);

  if (isDev && !config.host) {
    // Ethereal test account — logs preview URL to console in development
    return nodemailer.createTransport({
      host: 'smtp.ethereal.email',
      port: 587,
      auth: {
        user: process.env.ETHEREAL_USER ?? '',
        pass: process.env.ETHEREAL_PASS ?? '',
      },
    });
  }

  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: {
      user: config.user,
      pass: config.pass,
    },
  });
}

export class EmailEngine {
  private readonly transporter: Transporter;
  public readonly company: Company;

  constructor(company: Company = Company.NKSR) {
    this.company = company;
    this.transporter = buildTransport(company);
    const config = getSmtpConfig(company);
  }

  /**
   * Send an email. Resolves with delivery info; throws on failure.
   */
  async send(email: BaseEmail, context: EmailLogContext = {}): Promise<SendResult> {
    const html = email.buildHtml(this.company);
    const text = email.buildText(this.company);
    const startedAt = Date.now();

    let info: SentMessageInfo;
    try {
      info = await this.transporter.sendMail({
        from: email.from,
        to: email.to,
        cc: email.cc,
        bcc: email.bcc,
        replyTo: email.replyTo,
        subject: email.subject,
        html,
        text,
        attachments: email.attachments,
        inReplyTo: email.inReplyTo,
        references: email.references,
        messageId: email.messageId,
      });
    } catch (err) {
      await this.log(email, context, html, text, startedAt, undefined, err as Error);
      throw err;
    }

    await this.log(email, context, html, text, startedAt, info);

    const previewUrl = nodemailer.getTestMessageUrl(info);
    if (previewUrl) {
      console.log(`[EmailEngine:${this.company}] Preview: ${previewUrl}`);
    }

    return {
      messageId: info.messageId as string,
      accepted: info.accepted as string[],
      rejected: info.rejected as string[],
    };
  }

  private async log(
    email: BaseEmail,
    context: EmailLogContext,
    html: string,
    text: string,
    startedAt: number,
    info?: SentMessageInfo,
    error?: Error,
  ): Promise<void> {
    try {
      const references = email.references
        ? (Array.isArray(email.references) ? email.references : [email.references])
        : undefined;
      await EmailLog.create({
        type: email.type,
        company: this.company,
        status: error ? EmailLogStatus.Failed : EmailLogStatus.Sent,
        from: email.from,
        to: addressList(email.to),
        cc: addressList(email.cc),
        bcc: addressList(email.bcc),
        replyTo: email.replyTo,
        subject: email.subject,
        messageId: (info?.messageId as string | undefined) ?? email.messageId,
        inReplyTo: email.inReplyTo,
        references: references?.length ? references : undefined,
        html: email.sensitive ? undefined : html,
        text: email.sensitive ? undefined : text,
        redacted: email.sensitive,
        attachments: (email.attachments ?? []).map((file) => ({
          filename: file.filename,
          contentType: file.contentType,
          sizeBytes: attachmentSize(file.content),
        })),
        smtpResponse: info?.response as string | undefined,
        accepted: ((info?.accepted ?? []) as unknown[]).map(String),
        rejected: ((info?.rejected ?? []) as unknown[]).map(String),
        error: error?.message,
        durationMs: Date.now() - startedAt,
        ...context,
      });
    } catch (err) {
      console.error(`[EmailEngine:${this.company}] could not write email log`, err);
    }
  }

  /**
   * Build and return the email without sending — useful for dev/testing.
   */
  preview(email: BaseEmail): EmailPreview {
    return {
      type: email.type,
      from: email.from,
      to: email.to,
      subject: email.subject,
      html: email.buildHtml(),
      text: email.buildText(),
    };
  }

  /** Verify SMTP connectivity. */
  async verify(): Promise<void> {
    await this.transporter.verify();
  }
}

// Singleton instances for each region
export const emailEngineNKSR = new EmailEngine(Company.NKSR);
export const emailEngineNKSRT = new EmailEngine(Company.NKSRT);

// Default export (India) for backward compatibility
export const emailEngine = emailEngineNKSR;

/**
 * Get the appropriate email engine based on location.
 * @param location - Office location string (gurugram, gift_city, dubai)
 * @returns The email engine for the corresponding region
 */
export function getEmailEngineByCompany(company:Company): EmailEngine {
  if (company === Company.NKSRT) {
    return emailEngineNKSRT;
  }
  // Gurugram, Gift City, or any other location defaults to India
  return emailEngineNKSR;
}
