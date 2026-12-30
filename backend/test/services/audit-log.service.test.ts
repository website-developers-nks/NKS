import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestDb } from '../helpers/db';
import { AuditLog, AuditAction } from '../../src/db/models/audit-log.model';
import { IUser } from '../../src/db/models/user.model';
import { adminActor, recordAudit } from '../../src/services/audit-log.service';

let stop: () => Promise<void>;

const admin = { _id: '507f1f77bcf86cd799439011', email: 'a@x.com', firstName: 'Ada', lastName: 'Lovelace' } as unknown as IUser;

before(async () => {
  stop = (await startTestDb()).stop;
});

after(async () => {
  await stop();
});

test('recordAudit keeps actor via=ai even when input meta tries to override it', async () => {
  await recordAudit({
    action: AuditAction.AiToolCalled,
    actor: adminActor(admin, { kind: 'mcp', clientName: 'Claude', grantId: 'g1' }),
    meta: { via: 'dashboard', tool: 'whoami' },
  });
  const entry = await AuditLog.findOne({ action: AuditAction.AiToolCalled }).lean();
  assert.ok(entry);
  assert.equal(entry.actorLabel, 'Ada Lovelace (via Claude)');
  assert.deepEqual(entry.meta, { via: 'ai', tool: 'whoami' });
});

test('draft and upload actions are recorded with their category and a label', async () => {
  const { AUDIT_ACTION_LABELS } = await import('../../src/services/audit-log.service');
  const expected: Array<[AuditAction, string]> = [
    [AuditAction.OnboardingDraftCreated, 'onboarding'],
    [AuditAction.OnboardingDraftUpdated, 'onboarding'],
    [AuditAction.OnboardingDraftDeleted, 'onboarding'],
    [AuditAction.OnboardingDraftSent, 'onboarding'],
    [AuditAction.AiUploadLinkCreated, 'ai'],
    [AuditAction.AiFileUploaded, 'ai'],
  ];
  for (const [action, category] of expected) {
    await recordAudit({ action, actor: adminActor(admin) });
    const entry = await AuditLog.findOne({ action }).lean();
    assert.equal(entry?.category, category, action);
    assert.ok(AUDIT_ACTION_LABELS[action], action);
  }
});
