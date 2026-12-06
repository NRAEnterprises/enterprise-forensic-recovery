import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { OneDriveAdapter, ONEDRIVE_PROVIDER } from '../src/cloud/onedrive.js';
import { CLOUD_ERROR_CODES, createDownloadCheckpoint } from '../src/cloud/core.js';
import { TransferableBufferPool } from '../src/cloud/buffer-pool.js';
import { HashWorkerPool } from '../src/cloud/hash-workers.js';

const ref = { schema: 'recovery.cloud-credential-ref/v1', provider: ONEDRIVE_PROVIDER, accountId: 'account-1', handleId: 'memory:onedrive:account-1' };
class Store { async getSecret() { return { accessToken: 'access-token', refreshToken: 'refresh-token', scopes: ['Files.Read'] }; } }
class Sink { constructor(bytes = Buffer.alloc(0)) { this.bytes = Buffer.from(bytes); this.aborted = null; this.committed = null; } async writeChunk(chunk) { this.bytes = Buffer.concat([this.bytes, Buffer.from(chunk)]); } async readCommittedBytes(n) { return this.bytes.subarray(0, n); } async commit(value) { this.committed = value; } async abort(value) { this.aborted = value; } }
class Transport {
  constructor(failures = 0) { this.calls = []; this.failures = failures; }
  async request(request) {
    this.calls.push(request);
    const url = new URL(request.url);
    if (url.pathname.endsWith('/me')) return { status: 200, json: { id: 'user-1', displayName: 'Evidence User', mail: 'user@example.org' } };
    if (url.pathname.endsWith('/children')) return { status: 200, json: { value: [{ id: 'item-1', name: 'evidence.bin', size: 13, eTag: 'etag-1', file: { mimeType: 'application/octet-stream', hashes: { sha256Hash: crypto.createHash('sha256').update('evidence-data').digest('hex') } } }], '@odata.nextLink': null } };
    if (url.pathname.endsWith('/versions')) return { status: 200, json: { value: [{ id: 'v1', size: 13, lastModifiedDateTime: '2026-01-01T00:00:00Z' }] } };
    if (url.pathname.endsWith('/versions/v1')) return { status: 200, json: { id: 'v1', size: 13 } };
    if (url.pathname.endsWith('/content')) {
      if (this.failures > 0) { this.failures -= 1; return { status: 503, json: {} }; }
      const bytes = Buffer.from('evidence-data');
      const offset = Number(request.headers?.range?.match(/bytes=(\d+)-/)?.[1] || 0);
      return { status: offset ? 206 : 200, body: bytes.subarray(offset), requestId: 'req-content' };
    }
    if (url.pathname.endsWith('/items/item-1')) return { status: 200, json: { id: 'item-1', name: 'evidence.bin', size: 13, eTag: 'etag-1', file: { mimeType: 'application/octet-stream' } } };
    return { status: 404, json: {} };
  }
}
function adapter(transport = new Transport()) { return { adapter: new OneDriveAdapter({ transport, credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } }), transport }; }

test('OneDrive adapter maps account, bounded listing, and versions into neutral contracts', async () => {
  const setup = adapter();
  const context = await setup.adapter.getAccountContext(ref);
  assert.equal(context.subjectHash.length, 64);
  const page = await setup.adapter.listSources(ref, { parentId: 'folder-1', pageSize: 10 });
  assert.equal(page.items[0].summary.objectId, 'item-1');
  const versions = await setup.adapter.listVersions(ref, 'item-1');
  assert.equal(versions.items[0].versionId, 'v1');
  assert.equal((await setup.adapter.pinVersion(ref, 'item-1', 'v1')).isPinned, true);
});

test('OneDrive adapter downloads, hashes, resumes, and retries with exact ranges', async () => {
  const setup = adapter(new Transport(1));
  const first = await setup.adapter.downloadObject(ref, { objectId: 'item-1', destination: 'case/evidence.bin', expectedSize: 13, authorizationRecordId: 'auth-1' }, new Sink(), { maxRetries: 2, baseDelayMs: 1, jitter: () => 0, sleep: async () => {} });
  assert.equal(first.status, 'verified');
  const existing = Buffer.from('evidence-');
  const checkpoint = createDownloadCheckpoint({ provider: ONEDRIVE_PROVIDER, objectId: 'item-1', versionId: 'etag-1', committedBytes: existing.length, localSha256: crypto.createHash('sha256').update(existing).digest('hex'), destination: 'case/evidence.bin' });
  const resumed = new Sink(existing);
  const result = await setup.adapter.downloadObject(ref, { objectId: 'item-1', destination: 'case/evidence.bin', expectedSize: 13, checkpoint, authorizationRecordId: 'auth-1' }, resumed, { maxRetries: 1, sleep: async () => {} });
  assert.equal(resumed.bytes.toString(), 'evidence-data');
  assert.equal(result.bytesTransferred, 13);
  assert.equal(setup.transport.calls.some((call) => call.headers?.range === 'bytes=9-'), true);
});

test('OneDrive adapter stages chunks through a shared transferable buffer pool before commit', async () => {
  const setup = adapter();
  const sink = new Sink();
  const pool = new TransferableBufferPool({ slotBytes: 4, slots: 1 });
  const result = await setup.adapter.downloadObject(ref, { objectId: 'item-1', destination: 'case/evidence.bin', expectedSize: 13, authorizationRecordId: 'auth-1' }, sink, { bufferPool: pool });
  assert.equal(result.status, 'verified');
  assert.equal(sink.bytes.toString(), 'evidence-data');
  assert.equal(pool.availableSlots, 1);
  assert.equal(pool.inUseSlots, 0);
  pool.close();
});

test('OneDrive adapter can hash pooled chunks on a worker thread before commit', async () => {
  const setup = adapter();
  const sink = new Sink();
  const pool = new TransferableBufferPool({ slotBytes: 4, slots: 2 });
  const hashWorkers = new HashWorkerPool({ workers: 1 });
  const result = await setup.adapter.downloadObject(ref, { objectId: 'item-1', destination: 'case/evidence-worker.bin', expectedSize: 13, authorizationRecordId: 'auth-1' }, sink, { bufferPool: pool, hashWorkerPool: hashWorkers, hashTransferId: 'onedrive-worker-test' });
  assert.equal(result.status, 'verified');
  assert.equal(result.localSha256, crypto.createHash('sha256').update('evidence-data').digest('hex'));
  assert.equal(pool.availableSlots, 2);
  await hashWorkers.close();
  pool.close();
});

test('OneDrive adapter preserves a checkpoint after retry exhaustion', async () => {
  const setup = adapter(new Transport(5));
  const sink = new Sink();
  await assert.rejects(() => setup.adapter.downloadObject(ref, { objectId: 'item-1', destination: 'case/evidence.bin', authorizationRecordId: 'auth-1' }, sink, { maxRetries: 1, sleep: async () => {} }), (error) => error.code === CLOUD_ERROR_CODES.PROVIDER_UNAVAILABLE && error.checkpoint.committedBytes === 0);
  assert.equal(sink.aborted.checkpoint.committedBytes, 0);
});
