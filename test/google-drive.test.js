import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { GoogleDriveAdapter, GOOGLE_DRIVE_PROVIDER, GOOGLE_DRIVE_READONLY_SCOPE } from '../src/cloud/google-drive.js';
import { CLOUD_ERROR_CODES, createDownloadCheckpoint } from '../src/cloud/core.js';
import { TransferableBufferPool } from '../src/cloud/buffer-pool.js';
import { HashWorkerPool } from '../src/cloud/hash-workers.js';

const ref = { schema: 'recovery.cloud-credential-ref/v1', provider: GOOGLE_DRIVE_PROVIDER, accountId: 'account-1', handleId: 'memory:google-drive:account-1' };

class Store {
  async getSecret() { return { accessToken: 'access-token', refreshToken: 'refresh-token', scopes: [GOOGLE_DRIVE_READONLY_SCOPE] }; }
}

class Transport {
  constructor() { this.calls = []; }
  async request(request) {
    this.calls.push(request);
    const url = new URL(request.url);
    if (url.pathname.endsWith('/about')) return { status: 200, json: { user: { permissionId: 'permission-1', displayName: 'Evidence User', emailAddress: 'user@example.org' } } };
    if (url.pathname.endsWith('/files') && url.searchParams.get('pageToken') === 'cursor-1') return { status: 200, json: { files: [{ id: 'file-2', name: 'second.zip', mimeType: 'application/zip', size: '20' }], nextPageToken: null } };
    if (url.pathname.endsWith('/files')) return { status: 200, json: { files: [{ id: 'file-1', name: 'export.zip', mimeType: 'application/zip', size: '10', md5Checksum: 'abc', headRevisionId: 'rev-2' }], nextPageToken: 'cursor-1' } };
    if (url.pathname.endsWith('/revisions')) return { status: 200, json: { revisions: [{ id: 'rev-1', modifiedTime: '2026-01-01T00:00:00Z', size: '9' }], nextPageToken: null } };
    if (url.pathname.endsWith('/revisions/rev-1')) return { status: 200, json: { id: 'rev-1', modifiedTime: '2026-01-01T00:00:00Z', size: '9', md5Checksum: 'abc' } };
    if (url.pathname.endsWith('/files/file-1') && url.searchParams.get('alt') === 'media') {
      const bytes = Buffer.from('evidence-data');
      const offset = request.headers?.range ? Number(request.headers.range.match(/bytes=(\d+)-/)?.[1] || 0) : 0;
      return { status: offset ? 206 : 200, body: bytes.subarray(offset), requestId: 'download-1' };
    }
    if (url.pathname.endsWith('/files/file-1')) return { status: 200, json: { id: 'file-1', name: 'export.zip', mimeType: 'application/zip', size: '10', parents: ['folder-1'], trashed: false } };
    return { status: 404, json: {} };
  }
}

class Sink {
  constructor(existing = Buffer.alloc(0)) { this.bytes = Buffer.from(existing); this.committed = null; this.aborted = null; }
  async writeChunk(chunk) { this.bytes = Buffer.concat([this.bytes, Buffer.from(chunk)]); }
  async readCommittedBytes(length) { return this.bytes.subarray(0, length); }
  async commit(result) { this.committed = result; }
  async abort(result) { this.aborted = result; }
}

class FlakyTransport extends Transport {
  constructor({ failures = 0, streamFailure = false } = {}) { super(); this.failures = failures; this.streamFailure = streamFailure; }
  async request(request) {
    const url = new URL(request.url);
    if (url.searchParams.get('alt') === 'media' && this.failures > 0) {
      this.failures -= 1;
      if (this.streamFailure) return { status: 200, body: (async function* () { yield Buffer.from('evid'); const error = new Error('socket reset'); error.code = 'ECONNRESET'; throw error; })() };
      return { status: 503, json: { error: 'temporarily_unavailable' } };
    }
    return super.request(request);
  }
}

test('Google Drive adapter exposes read-only capabilities and normalized account/object data', async () => {
  const transport = new Transport();
  const adapter = new GoogleDriveAdapter({ transport, credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } });
  const context = await adapter.getAccountContext(ref);
  assert.equal(adapter.providerId, GOOGLE_DRIVE_PROVIDER);
  assert.equal(adapter.capabilities().readOnly, true);
  assert.equal(context.subjectHash.length, 64);
  assert.equal(context.emailRedacted, 'u***@example.org');
  const page = await adapter.listSources(ref, { parentId: 'folder-1', pageSize: 25 });
  assert.equal(page.items[0].summary.objectId, 'file-1');
  assert.equal(page.items[0].checksum.value, 'abc');
  assert.equal(page.nextCursor, 'cursor-1');
  assert.equal(new URL(transport.calls[1].url).searchParams.get('q'), "'folder-1' in parents and trashed = false");
});

test('Google Drive adapter preserves opaque pagination and revision identity', async () => {
  const transport = new Transport();
  const adapter = new GoogleDriveAdapter({ transport, credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } });
  const page = await adapter.listSources(ref, { name: 'export.zip' }, 'cursor-1');
  assert.equal(page.items[0].summary.objectId, 'file-2');
  const object = await adapter.getObject(ref, 'file-1');
  assert.equal(object.summary.name, 'export.zip');
  const revisions = await adapter.listVersions(ref, 'file-1');
  assert.equal(revisions.items[0].versionId, 'rev-1');
  const pinned = await adapter.pinVersion(ref, 'file-1', 'rev-1');
  assert.equal(pinned.versionId, 'rev-1');
  assert.equal(pinned.isPinned, true);
});

test('Google Drive adapter rejects unbounded listing and maps auth failures safely', async () => {
  const transport = new Transport();
  const adapter = new GoogleDriveAdapter({ transport, credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } });
  await assert.rejects(() => adapter.listSources(ref), /requires an explicit/);
  const deniedStore = { async getSecret() { return null; } };
  const denied = new GoogleDriveAdapter({ transport, credentialStore: deniedStore, authorizationBroker: { refresh() {}, revoke() {} } });
  await assert.rejects(() => denied.getObject(ref, 'file-1'), (error) => error.code === CLOUD_ERROR_CODES.AUTH_TOKEN_EXPIRED && error.toJSON().secretRedacted === true);
});

test('Google Drive adapter delegates refresh and revoke through the injected broker', async () => {
  const calls = [];
  const authorizationBroker = { async refresh(value) { calls.push(['refresh', value]); return 'refreshed'; }, async revoke(value) { calls.push(['revoke', value]); return 'revoked'; } };
  const adapter = new GoogleDriveAdapter({ transport: new Transport(), credentialStore: new Store(), authorizationBroker });
  assert.equal(await adapter.refresh(ref), 'refreshed');
  assert.equal(await adapter.revoke(ref), 'revoked');
  assert.deepEqual(calls.map(([kind]) => kind), ['refresh', 'revoke']);
});

test('Google Drive adapter downloads content, hashes it, and commits a verified result', async () => {
  const adapter = new GoogleDriveAdapter({ transport: new Transport(), credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } });
  const sink = new Sink();
  const md5 = crypto.createHash('md5').update('evidence-data').digest('hex');
  const result = await adapter.downloadObject(ref, { objectId: 'file-1', destination: 'case/export.zip', expectedSize: 13, providerChecksum: { algorithm: 'md5', value: md5 }, authorizationRecordId: 'auth-1' }, sink);
  assert.equal(sink.bytes.toString(), 'evidence-data');
  assert.equal(result.status, 'verified');
  assert.equal(result.bytesTransferred, 13);
  assert.equal(result.providerChecksum.matched, true);
  assert.equal(result.checkpoint, null);
  assert.deepEqual(sink.aborted, null);
});

test('Google Drive adapter stages chunks through a shared transferable buffer pool before commit', async () => {
  const adapter = new GoogleDriveAdapter({ transport: new Transport(), credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } });
  const sink = new Sink();
  const pool = new TransferableBufferPool({ slotBytes: 4, slots: 1 });
  const md5 = crypto.createHash('md5').update('evidence-data').digest('hex');
  const result = await adapter.downloadObject(ref, { objectId: 'file-1', destination: 'case/export.zip', expectedSize: 13, providerChecksum: { algorithm: 'md5', value: md5 }, authorizationRecordId: 'auth-1' }, sink, { bufferPool: pool });
  assert.equal(result.status, 'verified');
  assert.equal(sink.bytes.toString(), 'evidence-data');
  assert.equal(pool.availableSlots, 1);
  assert.equal(pool.inUseSlots, 0);
  pool.close();
});

test('Google Drive adapter can hash pooled chunks on a worker thread before commit', async () => {
  const adapter = new GoogleDriveAdapter({ transport: new Transport(), credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } });
  const sink = new Sink();
  const pool = new TransferableBufferPool({ slotBytes: 4, slots: 2 });
  const hashWorkers = new HashWorkerPool({ workers: 1 });
  const md5 = crypto.createHash('md5').update('evidence-data').digest('hex');
  const result = await adapter.downloadObject(ref, { objectId: 'file-1', destination: 'case/export-worker.zip', expectedSize: 13, providerChecksum: { algorithm: 'md5', value: md5 }, authorizationRecordId: 'auth-1' }, sink, { bufferPool: pool, hashWorkerPool: hashWorkers, hashTransferId: 'google-worker-test' });
  assert.equal(result.status, 'verified');
  assert.equal(result.localSha256, crypto.createHash('sha256').update('evidence-data').digest('hex'));
  assert.equal(pool.availableSlots, 2);
  await hashWorkers.close();
  pool.close();
});

test('Google Drive adapter resumes from a checkpoint with a Range request and rehashes committed bytes', async () => {
  const transport = new Transport();
  const adapter = new GoogleDriveAdapter({ transport, credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } });
  const existing = Buffer.from('evidence-');
  const checkpoint = createDownloadCheckpoint({ provider: GOOGLE_DRIVE_PROVIDER, objectId: 'file-1', versionId: null, committedBytes: existing.length, localSha256: crypto.createHash('sha256').update(existing).digest('hex'), destination: 'case/export.zip' });
  const sink = new Sink(existing);
  const result = await adapter.downloadObject(ref, { objectId: 'file-1', destination: 'case/export.zip', expectedSize: 13, checkpoint, authorizationRecordId: 'auth-1' }, sink);
  assert.equal(sink.bytes.toString(), 'evidence-data');
  assert.equal(result.status, 'verified');
  assert.equal(sink.aborted, null);
  assert.equal(transport.calls.find((call) => new URL(call.url).searchParams.get('alt') === 'media').headers.range, 'bytes=9-');
});

test('Google Drive adapter aborts with a resumable checkpoint when provider checksum verification fails', async () => {
  const adapter = new GoogleDriveAdapter({ transport: new Transport(), credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } });
  const sink = new Sink();
  await assert.rejects(() => adapter.downloadObject(ref, { objectId: 'file-1', destination: 'case/export.zip', expectedSize: 13, providerChecksum: { algorithm: 'md5', value: '0'.repeat(32) }, authorizationRecordId: 'auth-1' }, sink), (error) => error.code === CLOUD_ERROR_CODES.CHECKSUM_MISMATCH && error.checkpoint.committedBytes === 13);
  assert.equal(sink.aborted.checkpoint.committedBytes, 13);
});

test('Google Drive adapter retries transient responses with exponential backoff and reports retry metrics', async () => {
  const transport = new FlakyTransport({ failures: 2 });
  const adapter = new GoogleDriveAdapter({ transport, credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } });
  const sink = new Sink();
  const delays = [];
  const result = await adapter.downloadObject(ref, { objectId: 'file-1', destination: 'case/export.zip', expectedSize: 13, authorizationRecordId: 'auth-1' }, sink, { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 100, jitter: () => 0, sleep: async (delay) => delays.push(delay) });
  assert.equal(result.retries, 2);
  assert.deepEqual(delays, [5, 10]);
  assert.equal(result.rateLimitEvents, 0);
});

test('Google Drive adapter retries after a mid-stream socket failure from the exact committed offset', async () => {
  const transport = new FlakyTransport({ failures: 1, streamFailure: true });
  const adapter = new GoogleDriveAdapter({ transport, credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } });
  const sink = new Sink();
  const result = await adapter.downloadObject(ref, { objectId: 'file-1', destination: 'case/export.zip', expectedSize: 13, authorizationRecordId: 'auth-1' }, sink, { maxRetries: 1, baseDelayMs: 1, jitter: () => 0, sleep: async () => {} });
  assert.equal(sink.bytes.toString(), 'evidence-data');
  assert.equal(result.retries, 1);
  assert.equal(transport.calls.find((call) => new URL(call.url).searchParams.get('alt') === 'media').headers.range, 'bytes=4-');
});

test('Google Drive adapter preserves a checkpoint when transient failures exhaust the retry budget', async () => {
  const transport = new FlakyTransport({ failures: 5 });
  const adapter = new GoogleDriveAdapter({ transport, credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } });
  const sink = new Sink();
  const delays = [];
  await assert.rejects(() => adapter.downloadObject(ref, { objectId: 'file-1', destination: 'case/export.zip', authorizationRecordId: 'auth-1' }, sink, { maxRetries: 2, baseDelayMs: 10, jitter: () => 0, sleep: async (delay) => delays.push(delay) }), (error) => error.retryable === true && error.checkpoint.committedBytes === 0);
  assert.deepEqual(delays, [5, 10]);
  assert.equal(sink.aborted.checkpoint.committedBytes, 0);
});
