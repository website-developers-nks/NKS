import { randomInt } from 'crypto';
import { Types } from 'mongoose';
import rateLimit from 'express-rate-limit';
import { User, IUser } from '../../db/models/user.model';
import { AdminLoginOtp } from '../../db/models/admin-login-otp.model';
import { Company } from '../../db/models/onboarding-auth.model';
import { AuditAction } from '../../db/models/audit-log.model';
import { MongoRateLimitStore } from '../../lib/mongo-rate-limit-store';
import { verifyPassword } from '../../lib/password';
import { emailEngine, getSenderByCompany } from '../../email';
import { OtpEmail } from '../../email/emails/otp.email';
import { recordAudit } from '../audit-log.service';
import { ServiceError } from './actor';

export const ADMIN_LOGIN_OTP_TTL_SECONDS = 5 * 60;
export const ADMIN_LOGIN_OTP_MAX_ATTEMPTS = 5;

export interface LoginContext {
  ip?: string;
  userAgent?: string;
}

export const loginLimiter = rateLimit({
  store: new MongoRateLimitStore('admin-login'),
  passOnStoreError: true,
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Try again later.' },
});

export async function passwordMatches(user: IUser, password: string): Promise<boolean> {
  if (user.passwordHash) return verifyPassword(password, user.passwordHash);

  return false;
}

export async function checkAdminPassword(email: string, password: string, ctx: LoginContext): Promise<IUser> {
  const normalized = email.toLowerCase().trim();
  const user = await User.findOne({ email: normalized, isAdmin: true });

  const passwordMatch = user ? await passwordMatches(user, password) : false;

  if (!user || !passwordMatch) {
    await recordAudit({
      action: AuditAction.LoginFailed,
      outcome: 'failure',
      actor: { email: normalized, label: normalized },
      ...ctx,
    });
    throw new ServiceError(401, 'Invalid credentials.');
  }

  await recordAudit({
    action: AuditAction.LoginPasswordOk,
    actor: { userId: user._id as Types.ObjectId, email: user.email, label: user.email },
    ...ctx,
  });

  return user;
}

export async function sendLoginOtp(user: IUser): Promise<void> {
  const otp = randomInt(100000, 999999).toString();
  const expiresAt = new Date(Date.now() + ADMIN_LOGIN_OTP_TTL_SECONDS * 1000);

  await AdminLoginOtp.deleteMany({ userId: user._id });
  await AdminLoginOtp.create({ userId: user._id, otp, expiresAt });
  await emailEngine.send(
    new OtpEmail(
      { address: user.email },
      { otp, expiresInMinutes: Math.floor(ADMIN_LOGIN_OTP_TTL_SECONDS / 60), purpose: 'login' },
      { from: getSenderByCompany(Company.NKSR) },
    ),
    { user: user._id as Types.ObjectId },
  );
}

export async function verifyLoginOtp(
  userId: string,
  otp: string,
  ctx: LoginContext,
  meta?: Record<string, unknown>,
): Promise<IUser> {
  const user = await User.findOne({ _id: userId, isAdmin: true });
  if (!user) throw new ServiceError(401, 'Invalid credentials.');

  const record = await AdminLoginOtp.findOne({ userId: user._id }).sort({ createdAt: -1 });
  if (!record || record.expiresAt.getTime() < Date.now()) {
    throw new ServiceError(400, 'This code has expired. Please log in again.');
  }

  if (record.attempts >= ADMIN_LOGIN_OTP_MAX_ATTEMPTS) {
    await AdminLoginOtp.deleteMany({ userId: user._id });
    throw new ServiceError(429, 'Too many incorrect attempts. Please log in again.');
  }

  if (record.otp !== otp.trim()) {
    await AdminLoginOtp.updateOne({ _id: record._id }, { $inc: { attempts: 1 } });
    await recordAudit({
      action: AuditAction.LoginOtpFailed,
      outcome: 'failure',
      actor: { userId: user._id as Types.ObjectId, email: user.email, label: user.email },
      ...ctx,
    });
    throw new ServiceError(401, 'Invalid code.');
  }

  await AdminLoginOtp.deleteMany({ userId: user._id });

  await recordAudit({
    action: AuditAction.LoginSuccess,
    actor: {
      userId: user._id as Types.ObjectId,
      email: user.email,
      label: `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || user.email,
    },
    ...ctx,
    meta,
  });

  return user;
}
