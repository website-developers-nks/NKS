import test, { before, after } from 'node:test';
import '../helpers/r2-env';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import { Types } from 'mongoose';
import { startTestDb } from '../helpers/db';
import { startTestSmtp, CapturedMail } from '../helpers/smtp';
import { installFakeR2, FakeR2 } from '../helpers/fake-r2';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { CvSubmission, CvStatus } from '../../src/db/models/cv-submission.model';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';

const PUBLIC_BASE = 'https://admin.example.com';
const INBOX = 'careers@nks.test';
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('candidate cv body')]);

let stopDb: () => Promise<void>;
let stopSmtp: () => Promise<void>;
let fakeR2: FakeR2;
let mails: CapturedMail[];
let server: Server;
let base: string;
let recruiter: IUser;
let outsider: IUser;
let ip = 0;

type Json = Record<string, any>;

function api(path: string, admin: IUser | undefined, init: RequestInit & { json?: unknown } = {}) {
  const headers: Record<string, string> = { Accept: 'application/json', Origin: PUBLIC_BASE };
  if (admin) headers.Cookie = `admin-auth=${admin.authKey}`;
  if (init.json !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(`${base}/api/admin${path}`, {
    ...init,
    body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    headers: { ...headers, ...(init.headers as Record<string, string>) },
  });
}

async function json(response: Response): Promise<Json> {
  return (await response.json()) as Json;
}

async function submit(fields: Record<string, string>, file: Buffer = PDF, filename = 'my-cv.pdf') {
  ip += 1;
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.append(key, value);
  body.append('cv', new Blob([new Uint8Array(file)], { type: 'application/pdf' }), filename);
  return fetch(`${base}/api/email/cv`, {
    method: 'POST',
    body,
    headers: { Origin: PUBLIC_BASE, 'X-Forwarded-For': `10.0.0.${ip}` },
  });
}

const candidate = (extra: Record<string, string> = {}) => ({
  name: 'Priya Sharma',
  email: 'Priya@Example.com',
  phone: '+91 98765 43210',
  role: 'Quant Developer',
  college: 'IIT Delhi',
  cgpa: '8.75',
  linkedin: 'https://www.linkedin.com/in/priya',
  message: 'Keen on low-latency systems.',
  ...extra,
});

async function waitForMails(count: number) {
  for (let i = 0; i < 150 && mails.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

before(async () => {
  const smtp = await startTestSmtp({ rejectRecipients: ['broken@nks.test'] });
  mails = smtp.mails;
  stopSmtp = smtp.stop;
  process.env.SMTP_INDIA_HOST = '127.0.0.1';
  process.env.SMTP_INDIA_PORT = String(smtp.port);
  process.env.SMTP_INDIA_SECURE = 'false';
  process.env.SMTP_INDIA_USER = 'hr@nks.test';
  process.env.SMTP_INDIA_PASS = 'test';
  process.env.SMTP_INDIA_FROM_ADDRESS = 'hr@nks.test';
  process.env.RECRUITMENT_INBOX = INBOX;
  process.env.PUBLIC_BASE_URL = PUBLIC_BASE;
  process.env.CORS_ORIGINS = PUBLIC_BASE;
  delete process.env.RECAPTCHA_SECRET_KEY;

  const db = await startTestDb();
  stopDb = db.stop;
  await Promise.all([User.init(), CvSubmission.init(), RateLimitHit.init()]);
  fakeR2 = await installFakeR2();

  const app = (await import('../../src/app')).default;
  app.set('trust proxy', true);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const recruiters = await PermissionGroup.create({ name: 'Recruiters', permissions: [Permission.ViewCvSubmissions] });
  const others = await PermissionGroup.create({ name: 'Others', permissions: [Permission.ViewAuditLogs] });
  const now = new Date();
  recruiter = await User.create({ email: 'rita@x.com', firstName: 'Rita', lastName: 'Recruiter', isAdmin: true, permissionGroup: recruiters._id, authKey: 'key-rita', lastLoginAt: now });
  outsider = await User.create({ email: 'otto@x.com', firstName: 'Otto', lastName: 'Other', isAdmin: true, permissionGroup: others._id, authKey: 'key-otto', lastLoginAt: now });
});

after(async () => {
  fakeR2?.restore();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (stopDb) await stopDb();
  if (stopSmtp) await stopSmtp();
});

test('a submitted CV is emailed to the inbox as before and saved on the portal with its file', async () => {
  const before = mails.length;
  const response = await submit(candidate());
  assert.equal(response.status, 200, await response.clone().text());
  await waitForMails(before + 1);
  assert.equal(mails.length, before + 1);
  assert.ok(mails[mails.length - 1].envelopeTo.includes(INBOX));
  assert.match(mails[mails.length - 1].raw, /CV_Priya_Sharma\.pdf/);

  const saved = await CvSubmission.findOne({ email: 'priya@example.com' }).lean();
  assert.ok(saved);
  assert.equal(saved.cgpa, 8.75);
  assert.equal(saved.college, 'IIT Delhi');
  assert.equal(saved.belowCutoff, false);
  assert.equal(saved.emailed, true);
  assert.equal(saved.status, CvStatus.New);
  assert.equal(saved.file?.originalName, 'CV_Priya_Sharma.pdf');
  assert.equal(saved.file?.mimeType, 'application/pdf');
  assert.ok(saved.file?.path.startsWith(`cv-submissions/${String(saved._id)}/`));
  assert.deepEqual(fakeR2.store.get(saved.file!.path), PDF);
});

test('a CGPA below the cut-off is saved as below cut-off and not emailed', async () => {
  const before = mails.length;
  const response = await submit(candidate({ name: 'Low Score', email: 'low@example.com', cgpa: '6.5' }));
  assert.equal(response.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(mails.length, before);
  const saved = await CvSubmission.findOne({ email: 'low@example.com' }).lean();
  assert.equal(saved?.belowCutoff, true);
  assert.equal(saved?.emailed, false);
  assert.ok(saved?.file);
});

test('when the inbox email fails the candidate is still told it was received because it is on the portal', async () => {
  process.env.RECRUITMENT_INBOX = 'broken@nks.test';
  try {
    const response = await submit(candidate({ name: 'Mail Fail', email: 'fail@example.com' }));
    assert.equal(response.status, 200);
    const saved = await CvSubmission.findOne({ email: 'fail@example.com' }).lean();
    assert.equal(saved?.emailed, false);
  } finally {
    process.env.RECRUITMENT_INBOX = INBOX;
  }
});

test('invalid submissions are refused and nothing is saved', async () => {
  const before = await CvSubmission.countDocuments({});
  assert.equal((await submit(candidate({ cgpa: '11' }))).status, 400);
  assert.equal((await submit(candidate(), Buffer.from('not a pdf at all'))).status, 415);
  assert.equal(await CvSubmission.countDocuments({}), before);
});

test('the admin pages need a session and the View CV Submissions permission', async () => {
  const id = String(new Types.ObjectId());
  assert.equal((await api('/cv-submissions', undefined)).status, 401);
  assert.equal((await api('/cv-submissions', outsider)).status, 403);
  assert.equal((await api(`/cv-submissions/${id}`, outsider, { method: 'PATCH', json: { status: 'reviewed' } })).status, 403);
  assert.equal((await api(`/cv-submissions/${id}/file`, outsider)).status, 403);
});

test('the list hides below cut-off by default, searches and filters, and counts statuses', async () => {
  const listed = await json(await api('/cv-submissions', recruiter));
  const emails = listed.submissions.map((entry: Json) => entry.email);
  assert.ok(emails.includes('priya@example.com'));
  assert.ok(!emails.includes('low@example.com'));
  const priya = listed.submissions.find((entry: Json) => entry.email === 'priya@example.com');
  assert.equal(priya.phone, '+91 98765 43210');
  assert.equal(priya.linkedin, 'https://www.linkedin.com/in/priya');
  assert.deepEqual(priya.file, { originalName: 'CV_Priya_Sharma.pdf', mimeType: 'application/pdf', sizeBytes: PDF.length });
  assert.ok(!JSON.stringify(listed).includes('cv-submissions/'));
  assert.equal(listed.statuses.find((entry: Json) => entry.value === 'new').count, listed.total);

  const below = await json(await api('/cv-submissions?cutoff=below', recruiter));
  assert.deepEqual(below.submissions.map((entry: Json) => entry.email), ['low@example.com']);
  const all = await json(await api('/cv-submissions?cutoff=all', recruiter));
  assert.equal(all.total, listed.total + 1);

  const search = await json(await api('/cv-submissions?q=iit%20delhi&cutoff=all', recruiter));
  assert.equal(search.total, all.total);
  const byName = await json(await api('/cv-submissions?q=priya', recruiter));
  assert.deepEqual(byName.submissions.map((entry: Json) => entry.email), ['priya@example.com']);
  const strict = await json(await api('/cv-submissions?minCgpa=9', recruiter));
  assert.equal(strict.total, 0);
  const future = await json(await api('/cv-submissions?from=2099-01-01', recruiter));
  assert.equal(future.total, 0);

  assert.equal((await api('/cv-submissions?status=maybe', recruiter)).status, 400);
  assert.equal((await api('/cv-submissions?minCgpa=12', recruiter)).status, 400);
});

test('changing the status is saved, shown with who changed it, and audited', async () => {
  const saved = await CvSubmission.findOne({ email: 'priya@example.com' }).lean();
  const id = String(saved!._id);
  const response = await api(`/cv-submissions/${id}`, recruiter, { method: 'PATCH', json: { status: 'shortlisted' } });
  assert.equal(response.status, 200);
  const updated = await json(response);
  assert.equal(updated.status, 'shortlisted');
  assert.equal(updated.statusChangedBy, 'Rita Recruiter');
  assert.ok(updated.statusChangedAt);

  const audit = await AuditLog.findOne({ action: AuditAction.CvStatusChanged, targetId: id }).lean();
  assert.equal(audit?.meta?.from, 'new');
  assert.equal(audit?.meta?.to, 'shortlisted');
  assert.equal(audit?.category, 'recruitment');

  const shortlisted = await json(await api('/cv-submissions?status=shortlisted', recruiter));
  assert.deepEqual(shortlisted.submissions.map((entry: Json) => entry.id), [id]);

  assert.equal((await api(`/cv-submissions/${id}`, recruiter, { method: 'PATCH', json: { status: 'hired' } })).status, 400);
  assert.equal((await api(`/cv-submissions/${new Types.ObjectId()}`, recruiter, { method: 'PATCH', json: { status: 'reviewed' } })).status, 404);
});

test('opening or downloading a CV gives a short-lived private link and is audited', async () => {
  const saved = await CvSubmission.findOne({ email: 'priya@example.com' }).lean();
  const id = String(saved!._id);
  const view = await json(await api(`/cv-submissions/${id}/file`, recruiter));
  assert.equal(view.expiresIn, 300);
  assert.equal(view.originalName, 'CV_Priya_Sharma.pdf');
  assert.match(view.url, /X-Amz-Expires=300/);
  assert.match(decodeURIComponent(view.url), /inline; filename="CV_Priya_Sharma.pdf"/);

  const download = await json(await api(`/cv-submissions/${id}/file?download=true`, recruiter));
  assert.match(decodeURIComponent(download.url), /attachment; filename="CV_Priya_Sharma.pdf"/);

  const audits = await AuditLog.find({ action: AuditAction.CvDownloaded, targetId: id }).lean();
  assert.equal(audits.length, 2);
  assert.equal(audits[0].actorLabel, 'Rita Recruiter');
  assert.equal((await api(`/cv-submissions/${new Types.ObjectId()}/file`, recruiter)).status, 404);
});
