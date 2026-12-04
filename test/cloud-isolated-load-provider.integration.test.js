import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HashWorkerPool } from '../src/cloud/hash-workers.js';

const providerModule = fileURLToPath(new URL('./fixtures/isolated-load-provider.mjs', import.meta.url));

function crashPool(mode) {
  return new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 1,
    scaleIntervalMs: 60_000,
    loadProviderTimeoutMs: 250,
    loadProviderProcess: {
      modulePath: providerModule,
      exportName: 'sample',
      context: { mode },
    },
  });
}

test('isolated provider non-zero exit fails closed and the pool remains usable', async () => {
  const pool = crashPool('exit');
  try {
    const first = await pool.autoscaleNow();
    const second = await pool.autoscaleNow();
    assert.equal(first.load, null);
    assert.equal(second.load, null);
    assert.equal(pool.scalingStatus().autoscaleOperationsTotal, 2);
  } finally {
    await pool.close();
  }
});

test('isolated provider uncaught exception fails closed and the pool remains usable', async () => {
  const pool = crashPool('uncaught');
  try {
    const first = await pool.autoscaleNow();
    const second = await pool.autoscaleNow();
    assert.equal(first.load, null);
    assert.equal(second.load, null);
    assert.equal(pool.scalingStatus().autoscaleOperationsTotal, 2);
  } finally {
    await pool.close();
  }
});
