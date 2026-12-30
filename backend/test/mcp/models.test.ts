import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startTestDb } from '../helpers/db';
import '../../src/db/connection';
import { McpClient } from '../../src/db/models/mcp-client.model';
import { McpAuthRequest } from '../../src/db/models/mcp-auth-request.model';
import { McpAuthCode } from '../../src/db/models/mcp-auth-code.model';
import { McpGrant } from '../../src/db/models/mcp-grant.model';
import { McpToken } from '../../src/db/models/mcp-token.model';
import { McpConfirmation } from '../../src/db/models/mcp-confirmation.model';
import { McpUsage } from '../../src/db/models/mcp-usage.model';
import { Permission, PERMISSION_LABELS } from '../../src/db/models/permission-group.model';
import { AuditAction, AuditCategory } from '../../src/db/models/audit-log.model';
import { AUDIT_ACTION_LABELS, AUDIT_CATEGORY_LABELS } from '../../src/services/audit-log.service';

let stop: () => Promise<void>;

before(async () => {
  const db = await startTestDb();
  stop = db.stop;
  for (const model of [McpClient, McpAuthRequest, McpAuthCode, McpGrant, McpToken, McpConfirmation, McpUsage]) {
    await model.init();
  }
});

after(async () => {
  await stop();
});

type IndexInfo = { key: Record<string, number>; unique?: boolean; expireAfterSeconds?: number; partialFilterExpression?: unknown };

async function indexes(model: mongoose.Model<any>): Promise<IndexInfo[]> {
  return (await model.collection.indexes()) as unknown as IndexInfo[];
}

function findIndex(list: IndexInfo[], key: Record<string, number>): IndexInfo | undefined {
  return list.find((i) => JSON.stringify(i.key) === JSON.stringify(key));
}

test('unique indexes exist', async () => {
  assert.equal(findIndex(await indexes(McpToken), { hash: 1 })?.unique, true);
  assert.equal(findIndex(await indexes(McpGrant), { admin: 1, clientId: 1 })?.unique, true);
  assert.equal(findIndex(await indexes(McpConfirmation), { tokenHash: 1 })?.unique, true);
  assert.equal(findIndex(await indexes(McpClient), { clientId: 1 })?.unique, true);
  assert.equal(findIndex(await indexes(McpAuthRequest), { requestIdHash: 1 })?.unique, true);
  assert.equal(findIndex(await indexes(McpAuthCode), { codeHash: 1 })?.unique, true);
  assert.equal(findIndex(await indexes(McpUsage), { key: 1 })?.unique, true);
});

test('TTL indexes exist on expiresAt', async () => {
  for (const model of [McpToken, McpAuthCode, McpAuthRequest, McpConfirmation, McpUsage]) {
    const index = findIndex(await indexes(model), { expiresAt: 1 });
    assert.equal(index?.expireAfterSeconds, 0, model.modelName);
  }
});

test('McpClient has a partial TTL index for clients without a grant', async () => {
  const index = findIndex(await indexes(McpClient), { createdAt: 1 });
  assert.equal(index?.expireAfterSeconds, 2592000);
  assert.deepEqual(index?.partialFilterExpression, { hasGrant: false });
});

test('McpToken stores grace fields and defaults', async () => {
  const id = new mongoose.Types.ObjectId();
  const token = await McpToken.create({
    hash: 'h1',
    kind: 'refresh',
    grant: id,
    admin: id,
    clientId: 'c',
    scopes: ['admin.read'],
    resource: 'https://example.com/api/mcp',
    familyId: 'f',
    expiresAt: new Date(Date.now() + 1000),
    graceResponse: '{"a":1}',
    graceUntil: new Date(),
  });
  assert.equal(token.graceResponse, '{"a":1}');
  assert.ok(token.createdAt instanceof Date);
});

test('permission and audit labels cover the AI connector', () => {
  assert.equal(PERMISSION_LABELS[Permission.UseAiConnector], 'Use AI connector');
  assert.equal(Permission.UseAiConnector, 'use_ai_connector');
  assert.equal(AuditCategory.Ai, 'ai');
  assert.equal(AUDIT_CATEGORY_LABELS[AuditCategory.Ai], 'AI');
  for (const action of [AuditAction.AiConnected, AuditAction.AiRevoked, AuditAction.AiTokenReuseDetected, AuditAction.AiToolCalled]) {
    assert.ok(AUDIT_ACTION_LABELS[action], action);
  }
  assert.equal(AuditAction.AiConnected, 'ai.connected');
  assert.equal(AuditAction.AiRevoked, 'ai.revoked');
  assert.equal(AuditAction.AiTokenReuseDetected, 'ai.token_reuse_detected');
  assert.equal(AuditAction.AiToolCalled, 'ai.tool_called');
});
