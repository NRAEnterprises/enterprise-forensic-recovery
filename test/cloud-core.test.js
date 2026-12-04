import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUD_CHECKPOINT_SCHEMA,
  CLOUD_ERROR_CODES,
  CLOUD_PAGE_SCHEMA,
  CloudConnector,
  CloudError,
  assertCloudPolicy,
  createCloudProvenance,
  createDownloadCheckpoint,
  hashOpaqueSubject,
  normalizeCloudPolicy,
  redactCloudError,
  validateCloudObjectSummary,
  validateCloudQuery,
  validateDownloadCheckpoint,
  validatePage,
} from '../src/cloud/core.js';

test('cloud policy fails closed by default and requires an explicit quota', () => {
  assert.throws(() => assertCloudPolicy(), (error) => error instanceof CloudError && error.code === CLOUD_ERROR_CODES.POLICY_NETWORK_DENIED);
  assert.throws(() => assertCloudPolicy({ allowNetwork: true }), (error) => error.code === CLOUD_ERROR_CODES.POLICY_CLOUD_DENIED);
  assert.throws(() => assertCloudPolicy({ allowNetwork: true, allowCloud: true }), (error) => error.code === CLOUD_ERROR_CODES.QUOTA_EXCEEDED);
  const policy = assertCloudPolicy({ readOnly: true, allowNetwork: true, allowCloud: true, maxBytes: 1024 });
  assert.equal(policy.maxBytes, 1024);
});

test('cloud policy rejects non-read-only operations', () => {
  assert.throws(() => normalizeCloudPolicy({ readOnly: false, allowDestructive: true }), (error) => error.code === CLOUD_ERROR_CODES.POLICY_CLOUD_DENIED);
});

test('cloud query validates bounded page sizes and opaque ids', () => {
  const query = validateCloudQuery({ objectIds: ['object-1'], pageSize: 25 });
  assert.deepEqual(query.objectIds, ['object-1']);
  assert.equal(query.pageSize, 25);
  assert.throws(() => validateCloudQuery({ pageSize: 0 }), /pageSize/);
  assert.throws(() => validateCloudQuery({ objectIds: ['bad id'] }), /opaque identifiers/);
});

test('cloud pages preserve opaque cursors and validate items', () => {
  const item = validateCloudObjectSummary({ provider: 'fake', objectId: 'object-1', name: 'export.zip' });
  const page = validatePage({ items: [item], nextCursor: 'opaque-cursor' }, (value) => value.objectId === 'object-1');
  assert.equal(page.schema, CLOUD_PAGE_SCHEMA);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextCursor, 'opaque-cursor');
  assert.throws(() => validatePage({ items: [], nextCursor: 'bad cursor' }), /opaque/);
});

test('download checkpoints require identity, destination, and a SHA-256', () => {
  const checkpoint = createDownloadCheckpoint({ provider: 'fake', objectId: 'object-1', versionId: 'version-1', committedBytes: 512, localSha256: 'a'.repeat(64), destination: '/case/artifact' });
  assert.equal(checkpoint.schema, CLOUD_CHECKPOINT_SCHEMA);
  assert.deepEqual(validateDownloadCheckpoint(checkpoint), checkpoint);
  assert.throws(() => validateDownloadCheckpoint({}), (error) => error.code === CLOUD_ERROR_CODES.CHECKPOINT_INVALID);
  assert.throws(() => createDownloadCheckpoint({ provider: 'fake', objectId: 'object-1', committedBytes: 0, localSha256: 'not-a-hash', destination: '/tmp/out' }), /checkpoint/);
});

test('cloud errors serialize safely and redact secrets', () => {
  const error = new CloudError({ code: CLOUD_ERROR_CODES.AUTH_TOKEN_EXPIRED, category: 'authorization', provider: 'fake', safeMessage: 'Authorization expired.', requestId: 'request-1' });
  const json = JSON.stringify(error);
  assert.equal(JSON.parse(json).secretRedacted, true);
  assert.equal(redactCloudError(new Error('transport failed')).secretRedacted, true);
  assert.equal(error.toJSON().safeMessage, 'Authorization expired.');
});

test('cloud provenance and subject hashing are deterministic', () => {
  const provenance = createCloudProvenance({ authorizationRecordId: 'auth-1', requestIds: ['request-1'], scopes: ['drive.readonly'] });
  assert.equal(provenance.manifestSchema, 'recovery.cloud-acquisition-manifest/v1');
  assert.equal(hashOpaqueSubject('subject-1').length, 64);
  assert.equal(hashOpaqueSubject('subject-1'), hashOpaqueSubject('subject-1'));
});

test('base connector contract fails explicitly without a provider implementation', async () => {
  const connector = new CloudConnector();
  await assert.rejects(() => connector.listSources(), /not implemented/);
  await assert.rejects(() => connector.getAccountContext(), (error) => error.code === CLOUD_ERROR_CODES.AUTH_REQUIRED);
});
