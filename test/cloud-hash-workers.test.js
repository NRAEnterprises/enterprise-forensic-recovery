import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { TransferableBufferPool } from '../src/cloud/buffer-pool.js';
import { HashWorkerPool } from '../src/cloud/hash-workers.js';

async function waitForFile(file, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try { return await fs.readFile(file, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`timed out waiting for readiness marker ${file}: ${lastError?.message || 'file was not created'}`);
}

test('hash worker pool hashes transferred pool buffers and returns slots without copying', async () => {
  const bytes = Buffer.from('threaded-evidence-payload');
  const pool = new TransferableBufferPool({ slotBytes: 8, slots: 2 });
  const workers = new HashWorkerPool({ workers: 1 });
  await workers.begin('transfer-1', { dualHash: true });

  for (let offset = 0; offset < bytes.length; offset += 8) {
    const lease = await pool.acquire();
    const chunk = bytes.subarray(offset, Math.min(offset + 8, bytes.length));
    chunk.copy(lease.buffer);
    await workers.updateLease({ transferId: 'transfer-1', bufferPool: pool, lease, length: chunk.length });
  }

  const result = await workers.finish('transfer-1');
  assert.equal(result.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.equal(result.md5, crypto.createHash('md5').update(bytes).digest('hex'));
  assert.equal(result.bytes, bytes.length);
  assert.equal(pool.availableSlots, 2);
  assert.equal(pool.inUseSlots, 0);

  await workers.close();
  pool.close();
});

test('hash worker pool autoscaler grows with active transfers and removes only idle workers', async () => {
  const pool = new TransferableBufferPool({ slotBytes: 32, slots: 3 });
  const workers = new HashWorkerPool({ minWorkers: 1, maxWorkers: 3, transfersPerWorker: 1, scaleIntervalMs: 60_000, loadProvider: () => 0.1 });

  await workers.begin('a');
  assert.equal(workers.workerCount, 1);
  await workers.begin('b');
  assert.equal(workers.workerCount, 2);
  await workers.begin('c');
  assert.equal(workers.workerCount, 3);
  assert.equal(workers.activeTransfers, 3);

  await workers.finish('a');
  await workers.finish('b');
  await workers.finish('c');
  assert.equal(workers.activeTransfers, 0);
  assert.equal(workers.workerCount, 1);
  assert.equal(pool.availableSlots, 3);

  await workers.close();
  pool.close();
});

test('hash worker pool high-pressure matrix applies host-load suppression policy explicitly', async () => {
  const cases = [
    { name: 'low load', load: 0.2, transferCount: 6, expectedWorkers: 3 },
    { name: 'elevated load', load: 0.75, transferCount: 6, expectedWorkers: 1 },
    { name: 'critical load', load: 0.95, transferCount: 6, expectedWorkers: 1 },
    { name: 'unavailable load', load: null, transferCount: 6, expectedWorkers: 3 },
  ];

  for (const scenario of cases) {
    const workers = new HashWorkerPool({
      minWorkers: 1,
      maxWorkers: 4,
      transfersPerWorker: 2,
      scaleIntervalMs: 60_000,
      loadProvider: () => scenario.load,
    });
    try {
      for (let index = 0; index < scenario.transferCount; index += 1) {
        await workers.begin(`${scenario.name}-${index}`);
      }
      assert.equal(workers.activeTransfers, scenario.transferCount, `${scenario.name} transfer count`);
      assert.equal(workers.workerCount, scenario.expectedWorkers, `${scenario.name} worker target`);
    } finally {
      for (let index = 0; index < scenario.transferCount; index += 1) {
        await workers.abort(`${scenario.name}-${index}`);
      }
      await workers.close();
    }
  }
});

test('hash worker pool scales down idle workers after critical pressure subsides', async () => {
  let load = 0.2;
  const workers = new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 4,
    transfersPerWorker: 2,
    scaleIntervalMs: 60_000,
    loadProvider: () => load,
  });
  try {
    for (let index = 0; index < 6; index += 1) await workers.begin(`pressure-${index}`);
    assert.equal(workers.workerCount, 3);

    load = 0.95;
    await workers.abort('pressure-0');
    await workers.abort('pressure-1');
    await workers.abort('pressure-2');
    await workers.abort('pressure-3');
    await workers.abort('pressure-4');
    await workers.abort('pressure-5');
    assert.equal(workers.activeTransfers, 0);
    assert.equal(workers.workerCount, 1);
  } finally {
    await workers.close();
  }
});

test('hash worker pool serializes overlapping autoscaler samples', async () => {
  const samples = [0.2, 0.9];
  let inFlight = 0;
  let maximumInFlight = 0;
  const workers = new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 1,
    scaleIntervalMs: 60_000,
    loadProvider: async () => {
      inFlight += 1;
      maximumInFlight = Math.max(maximumInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return samples.shift();
    },
  });

  const [first, second] = await Promise.all([
    workers.autoscaleNow(),
    workers.autoscaleNow(),
  ]);

  assert.equal(maximumInFlight, 1);
  assert.equal(first.load, 0.2);
  assert.equal(second.load, 0.9);
  assert.equal(workers.scalingStatus().load, 0.9);
  assert.equal(workers.scalingStatus().autoscaleRequestsTotal, 2);
  assert.equal(workers.scalingStatus().autoscaleOperationsTotal, 2);
  assert.equal(workers.scalingStatus().autoscaleCoalescedRequestsTotal, 1);

  await workers.close();
});

test('hash worker pool sheds excess autoscaler requests under high contention', async () => {
  const requestCount = 32;
  const invocationOrder = [];
  let inFlight = 0;
  let maximumInFlight = 0;
  const workers = new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 1,
    scaleIntervalMs: 60_000,
    loadProvider: async () => {
      const request = invocationOrder.length;
      invocationOrder.push(request);
      inFlight += 1;
      maximumInFlight = Math.max(maximumInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      return request / 100;
    },
  });

  const results = await Promise.all(
    Array.from({ length: requestCount }, () => workers.autoscaleNow()),
  );

  assert.equal(maximumInFlight, 1);
  assert.deepEqual(invocationOrder, [0, 1]);
  assert.equal(results[0].load, 0);
  assert.ok(results.slice(1).every((result) => result.load === 0.01));
  assert.equal(workers.scalingStatus().load, 0.01);
  assert.equal(workers.scalingStatus().autoscaleRequestsTotal, requestCount);
  assert.equal(workers.scalingStatus().autoscaleOperationsTotal, 2);
  assert.equal(workers.scalingStatus().autoscaleCoalescedRequestsTotal, requestCount - 1);

  await workers.close();
});

test('hash worker pool recovers after a coalesced provider sample fails', async () => {
  const requestCount = 12;
  const invocationOrder = [];
  let inFlight = 0;
  let maximumInFlight = 0;
  const workers = new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 1,
    scaleIntervalMs: 60_000,
    loadProvider: async () => {
      const request = invocationOrder.length;
      invocationOrder.push(request);
      inFlight += 1;
      maximumInFlight = Math.max(maximumInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      if (request === 1) throw new Error('simulated provider failure');
      return request / 100;
    },
  });

  const results = await Promise.all(
    Array.from({ length: requestCount }, () => workers.autoscaleNow()),
  );

  assert.equal(maximumInFlight, 1);
  assert.deepEqual(invocationOrder, [0, 1]);
  assert.equal(results[0].load, 0);
  assert.ok(results.slice(1).every((result) => result.load === null));

  const recovered = await workers.autoscaleNow();
  assert.equal(recovered.load, 0.02);
  assert.equal(workers.scalingStatus().load, 0.02);
  assert.deepEqual(invocationOrder, [0, 1, 2]);
  assert.equal(workers.scalingStatus().autoscaleRequestsTotal, requestCount + 1);
  assert.equal(workers.scalingStatus().autoscaleOperationsTotal, 3);
  assert.equal(workers.scalingStatus().autoscaleCoalescedRequestsTotal, requestCount - 1);

  await workers.close();
});

test('hash worker pool times out an unresponsive load provider and continues queued work', async () => {
  let calls = 0;
  let aborted = false;
  const workers = new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 1,
    scaleIntervalMs: 60_000,
    loadProviderTimeoutMs: 15,
    loadProvider: ({ signal }) => {
      calls += 1;
      if (calls === 1) {
        signal.addEventListener('abort', () => { aborted = true; }, { once: true });
        return new Promise(() => {});
      }
      return 0.3;
    },
  });

  const [timedOut, recovered] = await Promise.all([
    workers.autoscaleNow(),
    workers.autoscaleNow(),
  ]);

  assert.equal(timedOut.load, null);
  assert.equal(recovered.load, 0.3);
  assert.equal(workers.scalingStatus().load, 0.3);
  assert.equal(aborted, true);
  assert.equal(calls, 2);

  await workers.close();
});

test('hash worker pool waits for autoscale work before terminating on close', async () => {
  let providerFinished = false;
  const workers = new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 1,
    scaleIntervalMs: 60_000,
    loadProvider: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      providerFinished = true;
      return 0.2;
    },
  });

  const operation = workers.autoscaleNow();
  const closing = workers.close();
  await closing;
  assert.equal(providerFinished, true);
  assert.equal((await operation).load, 0.2);
  await assert.rejects(() => workers.autoscaleNow(), /hash worker pool is closed/);

  await workers.close();
});

test('hash worker pool runs configured load providers in an isolated process', async () => {
  const workers = new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 1,
    scaleIntervalMs: 60_000,
    loadProviderProcess: {
      modulePath: fileURLToPath(new URL('./fixtures/isolated-load-provider.mjs', import.meta.url)),
      exportName: 'sample',
      context: { value: 0.37, delayMs: 5 },
    },
  });

  const result = await workers.autoscaleNow();
  assert.equal(result.load, 0.37);
  await workers.close();
});

test('hash worker pool hard-cancels a hung isolated load provider', async () => {
  const workers = new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 1,
    loadProviderTimeoutMs: 25,
    scaleIntervalMs: 60_000,
    loadProviderProcess: {
      modulePath: fileURLToPath(new URL('./fixtures/isolated-load-provider.mjs', import.meta.url)),
      exportName: 'sample',
      context: { mode: 'hang' },
    },
  });

  const startedAt = Date.now();
  const result = await workers.autoscaleNow();
  assert.equal(result.load, null);
  assert.ok(Date.now() - startedAt < 500);
  await workers.close();
});

test('hash worker pool terminates an isolated provider grandchild on Windows timeout', async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows process-tree cleanup is covered on Windows runners'); return; }
  const markerDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hash-worker-grandchild-'));
  const markerPath = path.join(markerDir, 'grandchild.pid');
  const workers = new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 1,
    loadProviderTimeoutMs: 2_000,
    scaleIntervalMs: 60_000,
    loadProviderProcess: {
      modulePath: fileURLToPath(new URL('./fixtures/isolated-load-provider.mjs', import.meta.url)),
      exportName: 'sample',
      context: { mode: 'grandchild-hang', markerPath },
    },
  });
  try {
    const operation = workers.autoscaleNow();
    const markerContents = await waitForFile(markerPath);
    const result = await operation;
    assert.equal(result.load, null);
    const grandchildPid = Number(markerContents.trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    const deadline = Date.now() + 3_000;
    let alive = true;
    while (alive && Date.now() < deadline) {
      try { process.kill(grandchildPid, 0); await new Promise((resolve) => setTimeout(resolve, 50)); }
      catch { alive = false; }
    }
    assert.equal(alive, false, `grandchild process ${grandchildPid} survived process-tree cleanup`);
  } finally {
    await workers.close();
    await fs.rm(markerDir, { recursive: true, force: true });
  }
});

test('hash worker pool fails closed when an isolated provider cannot start', async () => {
  const workers = new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 1,
    loadProviderTimeoutMs: 250,
    scaleIntervalMs: 60_000,
    loadProviderProcess: {
      modulePath: fileURLToPath(new URL('./fixtures/missing-load-provider.mjs', import.meta.url)),
      context: {},
    },
  });

  const result = await workers.autoscaleNow();
  assert.equal(result.load, null);
  await workers.close();
});
