import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_ADAPTER_SCHEMA,
  ProviderAdapter,
  ProviderTransport,
  assertReadOnlyProvider,
  providerErrorFromResponse,
  validateAccountContext,
  validateProviderCapabilities,
  validateProviderObject,
  validateProviderPage,
} from '../src/cloud/provider.js';
import { CLOUD_ERROR_CODES, CloudError } from '../src/cloud/core.js';

const capabilities = { listSources: true, objectMetadata: true, versions: true, resumableDownloads: true, providerChecksums: ['md5'], exports: [] };

test('provider adapter exposes a versioned read-only capability contract', () => {
  const adapter = new ProviderAdapter({ providerId: 'fake-provider', capabilities });
  assert.equal(adapter.providerId, 'fake-provider');
  assert.equal(adapter.capabilities().schema, PROVIDER_ADAPTER_SCHEMA);
  assert.equal(adapter.capabilities().readOnly, true);
  assertReadOnlyProvider(adapter);
});

test('provider adapter rejects unsafe identifiers and mutable declarations', () => {
  assert.throws(() => new ProviderAdapter({ providerId: 'Fake Provider', capabilities }), /providerId/);
  assert.throws(() => validateProviderCapabilities({ provider: 'fake', apiVersion: 'v1', ...capabilities, readOnly: false }), /readOnly/);
  assert.throws(() => validateProviderCapabilities({ provider: 'fake', apiVersion: 'v1', readOnly: true }), /missing/);
});

test('provider boundaries fail closed until transport and authorization are injected', async () => {
  const adapter = new ProviderAdapter({ providerId: 'fake-provider', capabilities });
  assert.throws(() => adapter.requireTransport(), (error) => error instanceof CloudError && error.code === CLOUD_ERROR_CODES.PROVIDER_UNAVAILABLE);
  assert.throws(() => adapter.requireAuthorization(), (error) => error.code === CLOUD_ERROR_CODES.AUTH_REQUIRED);
  await assert.rejects(() => adapter.listSources(), /not implemented/);
  await assert.rejects(() => new ProviderTransport().request(), /not implemented/);
});

test('provider account contexts require hashed subjects and explicit scopes', () => {
  const context = validateAccountContext({ provider: 'fake-provider', subjectHash: 'a'.repeat(64), scopes: ['read-only'] });
  assert.equal(context.subjectHash.length, 64);
  assert.throws(() => validateAccountContext({ provider: 'fake-provider', subjectHash: 'email@example.com', scopes: ['read-only'] }), /SHA-256/);
  assert.throws(() => validateAccountContext({ provider: 'fake-provider', subjectHash: 'a'.repeat(64), scopes: [] }), /scopes/);
});

test('provider objects and pages retain normalized evidence fields', () => {
  const object = validateProviderObject({ provider: 'fake-provider', objectId: 'object-1', name: 'export.zip', parents: ['folder-1'], providerFields: { revision: 'r1' } });
  assert.equal(object.summary.objectId, 'object-1');
  assert.deepEqual(object.parents, ['folder-1']);
  const page = validateProviderPage({ items: [object], nextCursor: 'cursor-1' });
  assert.equal(page.items[0].summary.name, 'export.zip');
  const versions = validateProviderPage({ items: [{ provider: 'fake-provider', objectId: 'object-1', versionId: 'v1' }] }, 'version');
  assert.equal(versions.items[0].versionId, 'v1');
});

test('provider response errors map to structured retry and policy-safe codes', () => {
  const rate = providerErrorFromResponse({ provider: 'fake-provider', status: 429, requestId: 'req-1' });
  assert.equal(rate.code, CLOUD_ERROR_CODES.RATE_LIMITED);
  assert.equal(rate.retryable, true);
  const missing = providerErrorFromResponse({ provider: 'fake-provider', status: 404, objectId: 'object-1' });
  assert.equal(missing.code, CLOUD_ERROR_CODES.OBJECT_NOT_FOUND);
  assert.equal(missing.objectId, 'object-1');
  const custom = providerErrorFromResponse({ provider: 'fake-provider', status: 400, code: CLOUD_ERROR_CODES.EXPORT_UNSUPPORTED });
  assert.equal(custom.code, CLOUD_ERROR_CODES.EXPORT_UNSUPPORTED);
});
