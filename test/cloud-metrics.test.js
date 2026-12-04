import assert from 'node:assert/strict';
import test from 'node:test';
import { HashWorkerMetricsServer } from '../src/cloud/metrics.js';

function fakePool() {
  return {
    scalingStatus() {
      return { schema: 'recovery.cloud-hash-worker-pool/v2', workerCount: 2, minWorkers: 1, maxWorkers: 4, activeTransfers: 3, load: 0.42, autoscale: true };
    },
  };
}

test('hash worker metrics server exposes dashboard, JSON status, and Prometheus metrics', async () => {
  const server = new HashWorkerMetricsServer({ pool: fakePool(), port: 0, sampleIntervalMs: 10 });
  const address = await server.start();
  try {
    const status = await fetch(`http://127.0.0.1:${address.port}/status`);
    assert.equal(status.status, 200);
    const json = await status.json();
    assert.equal(json.workerCount, 2);
    assert.equal(json.activeTransfers, 3);
    assert.equal(Array.isArray(json.history), true);

    const metrics = await fetch(`http://127.0.0.1:${address.port}/metrics`);
    const text = await metrics.text();
    assert.match(text, /recovery_hash_worker_pool_workers\{.*\} 2/);
    assert.match(text, /recovery_hash_worker_pool_active_transfers\{.*\} 3/);
    assert.match(text, /recovery_hash_worker_pool_load_ratio\{.*\} 0\.42/);
    assert.match(text, /recovery_hash_worker_pool_autoscale_requests_total\{.*\} 0/);
    assert.match(text, /recovery_hash_worker_pool_autoscale_operations_total\{.*\} 0/);
    assert.match(text, /recovery_hash_worker_pool_autoscale_coalesced_requests_total\{.*\} 0/);
    assert.match(text, /recovery_hash_worker_pool_autoscale_in_flight\{.*\} 0/);
    assert.match(text, /recovery_hash_worker_pool_autoscale_pending\{.*\} 0/);

    const dashboard = await fetch(`http://127.0.0.1:${address.port}/`);
    assert.equal(dashboard.status, 200);
    assert.match(await dashboard.text(), /Hash Worker Pool/);

    const method = await fetch(`http://127.0.0.1:${address.port}/status`, { method: 'POST' });
    assert.equal(method.status, 405);
  } finally {
    await server.stop();
  }
});
