import test, { before, after } from 'node:test';
import '../helpers/r2-env';
import assert from 'node:assert/strict';
import { AddressInfo } from 'node:net';
import { Server } from 'node:http';
import { Types } from 'mongoose';
import { startTestDb } from '../helpers/db';
import { startTestSmtp, CapturedMail } from '../helpers/smtp';
import { User, IUser } from '../../src/db/models/user.model';
import { Permission, PermissionGroup } from '../../src/db/models/permission-group.model';
import { OnboardingAuth } from '../../src/db/models/onboarding-auth.model';
import { OnboardingDraft } from '../../src/db/models/onboarding-draft.model';
import { RateLimitHit } from '../../src/db/models/rate-limit-hit.model';

const PUBLIC_BASE = 'https://admin.example.com';
const DAY = 24 * 60 * 60 * 1000;

let stopDb: () => Promise<void>;
let stopSmtp: () => Promise<void>;
let mails: CapturedMail[];
let server: Server;
let base: string;
let manager: IUser;
let viewer: IUser;
let ada: IUser;
let bob: IUser;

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

const form = (user: IUser, extra: Record<string, unknown> = {}) => ({
  userId: String(user._id),
  company: 'nksecurities',
  location: 'gurugram',
  department: 'tech',
  employmentType: 'full_time',
  ttl: 36000,
  expirationDate: new Date(Date.now() + 5 * DAY).toISOString(),
  ...extra,
});

before(async () => {
  const smtp = await startTestSmtp();
  mails = smtp.mails;
  stopSmtp = smtp.stop;
  process.env.SMTP_INDIA_HOST = '127.0.0.1';
  process.env.SMTP_INDIA_PORT = String(smtp.port);
  process.env.SMTP_INDIA_SECURE = 'false';
  process.env.SMTP_INDIA_USER = 'hr@nks.test';
  process.env.SMTP_INDIA_PASS = 'test';
  process.env.SMTP_INDIA_FROM_ADDRESS = 'hr@nks.test';
  process.env.ONBOARDING_DEFAULT_CC = '';
  process.env.MCP_ENABLED = 'true';
  process.env.PUBLIC_BASE_URL = PUBLIC_BASE;
  process.env.CORS_ORIGINS = PUBLIC_BASE;

  const db = await startTestDb();
  stopDb = db.stop;
  await Promise.all([User.init(), OnboardingAuth.init(), OnboardingDraft.init(), RateLimitHit.init()]);

  const app = (await import('../../src/app')).default;
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const managers = await PermissionGroup.create({ name: 'Onboarding managers', permissions: [Permission.ManageOnboardings] });
  const viewers = await PermissionGroup.create({ name: 'Onboarding viewers', permissions: [Permission.ViewOnboardingList] });
  const now = new Date();
  manager = await User.create({ email: 'mia@x.com', firstName: 'Mia', lastName: 'Manager', isAdmin: true, permissionGroup: managers._id, authKey: 'key-mia', lastLoginAt: now });
  viewer = await User.create({ email: 'vic@x.com', firstName: 'Vic', lastName: 'Viewer', isAdmin: true, permissionGroup: viewers._id, authKey: 'key-vic', lastLoginAt: now });
  ada = await User.create({ email: 'ada@x.com', firstName: 'Ada', lastName: 'Lovelace' });
  bob = await User.create({ email: 'bob@x.com', firstName: 'Bob', lastName: 'Builder' });
});

after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (stopDb) await stopDb();
  if (stopSmtp) await stopSmtp();
});

test('draft routes need a session and Manage Onboardings', async () => {
  assert.equal((await api('/onboarding-drafts', undefined)).status, 401);
  for (const [path, method] of [
    ['/onboarding-drafts', 'GET'],
    ['/onboarding-drafts', 'POST'],
    ['/onboarding-drafts/send', 'POST'],
    [`/onboarding-drafts/${new Types.ObjectId()}`, 'GET'],
    [`/onboarding-drafts/${new Types.ObjectId()}`, 'PUT'],
    [`/onboarding-drafts/${new Types.ObjectId()}`, 'DELETE'],
    [`/onboarding-drafts/${new Types.ObjectId()}/send`, 'POST'],
  ]) {
    const response = await api(path, viewer, { method, json: method === 'GET' || method === 'DELETE' ? undefined : {} });
    assert.equal(response.status, 403, `${method} ${path}`);
  }
});

test('save, list, open, update, send and delete drafts through the dashboard API', async () => {
  const created = await api('/onboarding-drafts', manager, { method: 'POST', json: { userId: String(ada._id), company: 'nksecurities', cc: 'hr@x.com' } });
  assert.equal(created.status, 201);
  const draft = await json(created);
  assert.deepEqual(Object.keys(draft).sort(), [
    'attachments', 'attention', 'bcc', 'cc', 'company', 'createdAt', 'createdBy', 'createdVia', 'department', 'driveId', 'employmentType',
    'expirationDate', 'extraContent', 'extraContentMarkdown', 'extraFields', 'id', 'location', 'mcpClientName', 'missing', 'needsAttention',
    'person', 'sentAt', 'sentBy', 'sentOnboardingId', 'sheetId', 'status', 'title', 'ttl', 'updatedAt', 'updatedBy',
  ]);
  assert.equal(draft.createdVia, 'dashboard');
  assert.deepEqual(draft.cc, ['hr@x.com']);
  assert.deepEqual(draft.person, { id: String(ada._id), name: 'Ada Lovelace', email: 'ada@x.com' });
  assert.deepEqual(draft.createdBy, { id: String(manager._id), name: 'Mia Manager', email: 'mia@x.com' });
  assert.deepEqual(draft.missing, ['Office location', 'Department', 'Employment type', 'Link expiry date']);

  const listed = await json(await api('/onboarding-drafts', manager));
  assert.equal(listed.total, 1);
  assert.equal(listed.drafts[0].id, draft.id);
  assert.equal(listed.nextCursor, undefined);

  const opened = await json(await api(`/onboarding-drafts/${draft.id}`, manager));
  assert.equal(opened.id, draft.id);

  const notReady = await api(`/onboarding-drafts/${draft.id}/send`, manager, { method: 'POST' });
  assert.equal(notReady.status, 400);
  assert.equal((await json(notReady)).reason, 'draft_incomplete');

  const put = await api(`/onboarding-drafts/${draft.id}`, manager, { method: 'PUT', json: form(ada, { title: 'Welcome Ada' }) });
  assert.equal(put.status, 200);
  const updated = await json(put);
  assert.deepEqual(updated.missing, []);
  assert.deepEqual(updated.cc, [], 'PUT replaces the whole draft');
  assert.equal(updated.ttl, 36000);

  const before = mails.length;
  const sent = await api(`/onboarding-drafts/${draft.id}/send`, manager, { method: 'POST' });
  assert.equal(sent.status, 200);
  const sentBody = await json(sent);
  assert.deepEqual(Object.keys(sentBody).sort(), ['id', 'onboardingId', 'onboardingKey', 'person', 'status']);
  assert.equal(sentBody.status, 'sent');
  for (let i = 0; i < 100 && mails.length <= before; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(mails[mails.length - 1].subject, 'Ada Lovelace | Welcome Ada');
  const auth = await OnboardingAuth.findById(sentBody.onboardingId).lean();
  assert.equal(auth?.ttl, 36000);
  assert.equal(sentBody.onboardingKey, auth?.onboardingKey, 'single send returns the onboarding key like register-onboarding');

  const again = await api(`/onboarding-drafts/${draft.id}/send`, manager, { method: 'POST' });
  assert.equal(again.status, 409);
  assert.equal((await json(again)).reason, 'draft_sent');
  assert.equal((await api(`/onboarding-drafts/${draft.id}`, manager, { method: 'DELETE' })).status, 409);
  const sentList = await json(await api('/onboarding-drafts?status=sent', manager));
  assert.equal(sentList.drafts[0].sentOnboardingId, sentBody.onboardingId);
  assert.equal((await api('/onboarding-drafts?status=bogus', manager)).status, 400);

  const throwaway = await json(await api('/onboarding-drafts', manager, { method: 'POST', json: { userId: String(bob._id) } }));
  const removed = await api(`/onboarding-drafts/${throwaway.id}`, manager, { method: 'DELETE' });
  assert.deepEqual(await json(removed), { id: throwaway.id, deleted: true });
  assert.equal((await api(`/onboarding-drafts/${throwaway.id}`, manager)).status, 404);
});

test('send selected returns per-draft results', async () => {
  await OnboardingDraft.deleteMany({ status: 'draft' });
  const ready = await json(await api('/onboarding-drafts', manager, { method: 'POST', json: form(bob) }));
  const partial = await json(await api('/onboarding-drafts', manager, { method: 'POST', json: { userId: String(ada._id), location: 'gurugram' } }));
  const response = await api('/onboarding-drafts/send', manager, { method: 'POST', json: { ids: [ready.id, partial.id] } });
  assert.equal(response.status, 200);
  const body = await json(response);
  assert.deepEqual(Object.keys(body).sort(), ['failed', 'notReached', 'results', 'sent']);
  assert.deepEqual({ sent: body.sent, failed: body.failed, notReached: body.notReached }, { sent: 1, failed: 1, notReached: 0 });
  assert.equal(body.results[0].id, ready.id);
  assert.equal(body.results[0].status, 'sent');
  assert.ok(body.results[0].onboardingId);
  assert.equal(body.results[0].person.email, 'bob@x.com');
  assert.deepEqual(body.results[1], {
    id: partial.id,
    status: 'failed',
    person: { id: String(ada._id), name: 'Ada Lovelace', email: 'ada@x.com' },
    error: 'Company, Department, Employment type and Link expiry date are missing.',
  });
  const empty = await api('/onboarding-drafts/send', manager, { method: 'POST', json: { ids: [] } });
  assert.equal(empty.status, 400);
});
