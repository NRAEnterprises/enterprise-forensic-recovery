#!/usr/bin/env node

import process from 'node:process';
import { HashWorkerPool } from '../src/cloud/hash-workers.js';
import { TransferableBufferPool } from '../src/cloud/buffer-pool.js';
import { HashWorkerMetricsServer } from '../src/cloud/metrics.js';

const DEFAULTS = {
  durationSeconds: 20,
  concurrency: 12,
  minWorkers: 1,
  maxWorkers: 4,
  transfersPerWorker: 2,
  chunkBytes: 256 * 1024,
  bufferSlots: 12,
  loadRatio: 0.95,
  port: 9465,
  sampleIntervalMs: 1000,
};

function usage() {
  console.log(`Usage: node scripts/load-test-hash-worker-alerts.mjs [options]

Runs real transferable-buffer hashing load and exposes scrapeable metrics.

Options:
  --duration-seconds=N       Stress duration (default: ${DEFAULTS.durationSeconds})
  --concurrency=N            Concurrent hash transfers (default: ${DEFAULTS.concurrency})
  --min-workers=N            Pool minimum workers (default: ${DEFAULTS.minWorkers})
  --max-workers=N            Pool maximum workers (default: ${DEFAULTS.maxWorkers})
  --transfers-per-worker=N   Autoscaler target (default: ${DEFAULTS.transfersPerWorker})
  --chunk-bytes=N            Bytes hashed per chunk (default: ${DEFAULTS.chunkBytes})
  --buffer-slots=N           Transferable buffer slots (default: ${DEFAULTS.bufferSlots})
  --load-ratio=N             Simulated normalized load, 0..1 (default: ${DEFAULTS.loadRatio})
  --port=N                   Metrics port; 0 selects an ephemeral port (default: ${DEFAULTS.port})
  --no-server                Do not start the local metrics server
  --help                     Show this help

The default profile holds the pool at high simulated host load and creates
critical transfer pressure. Prometheus must scrape the printed /metrics URL
to evaluate the alert rules. Rule "for:" durations still apply; use a run
at least as long as the relevant rule duration to verify a firing transition.
`);
}

function parseArgs(argv) {
  const options = { ...DEFAULTS, noServer: false };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    }
    if (arg === '--no-server') {
      options.noServer = true;
      continue;
    }
    const match = arg.match(/^--([a-z-]+)=(.+)$/);
    if (!match) throw new Error(`invalid argument: ${arg}`);
    const key = match[1].replaceAll(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (!(key in options)) throw new Error(`unknown option: ${arg}`);
    const value = Number(match[2]);
    if (!Number.isFinite(value)) throw new Error(`${match[1]} must be numeric`);
    options[key] = value;
  }
  for (const name of ['durationSeconds', 'concurrency', 'minWorkers', 'maxWorkers', 'transfersPerWorker', 'chunkBytes', 'bufferSlots', 'port', 'sampleIntervalMs']) {
    if (!Number.isSafeInteger(options[name]) || options[name] < 0) throw new Error(`${name} must be a non-negative integer`);
  }
  if (options.durationSeconds < 1) throw new Error('durationSeconds must be at least 1');
  if (options.concurrency < 1) throw new Error('concurrency must be at least 1');
  if (options.minWorkers < 1 || options.maxWorkers < options.minWorkers) throw new Error('worker bounds are invalid');
  if (options.transfersPerWorker < 1 || options.chunkBytes < 1 || options.bufferSlots < 1) throw new Error('pool sizes must be positive');
  if (options.loadRatio < 0 || options.loadRatio > 1) throw new Error('loadRatio must be between 0 and 1');
  if (options.port < 0 || options.port > 65535) throw new Error('port must be between 0 and 65535');
  return options;
}

function metricValue(text, name) {
  const match = text.match(new RegExp(`^${name}\\{[^}]*\\}\\s+(-?\\d+(?:\\.\\d+)?)$`, 'm'));
  return match ? Number(match[1]) : null;
}

function evaluateAlertConditions(metrics) {
  const pressure = metrics.activeTransfers / Math.max(metrics.workerCount, 1);
  return {
    loadCritical: metrics.load > 0.85,
    pressureHigh: pressure > 2,
    pressureCritical: pressure > 4,
    atMaximumCapacity: metrics.workerCount >= metrics.maxWorkers
      && metrics.activeTransfers > 2 * metrics.workerCount,
    transfersWithoutWorkers: metrics.activeTransfers > 0 && metrics.workerCount < 1,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function hashLoop({ id, pool, bufferPool, deadline, chunkBytes, stats }) {
  const transferId = `alert-load-${id}`;
  await pool.begin(transferId);
  try {
    while (Date.now() < deadline) {
      const lease = await bufferPool.acquire();
      lease.buffer.fill((stats.chunks + id) & 0xff, 0, chunkBytes);
      await pool.updateLease({ transferId, bufferPool, lease, length: chunkBytes });
      stats.chunks += 1;
      stats.bytes += chunkBytes;
    }
    await pool.finish(transferId);
  } catch (error) {
    await pool.abort(transferId);
    throw error;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const stats = { chunks: 0, bytes: 0 };
  const pool = new HashWorkerPool({
    minWorkers: options.minWorkers,
    maxWorkers: options.maxWorkers,
    transfersPerWorker: options.transfersPerWorker,
    scaleIntervalMs: 250,
    loadProvider: async () => options.loadRatio,
  });
  const bufferPool = new TransferableBufferPool({
    slotBytes: options.chunkBytes,
    slots: Math.max(options.bufferSlots, options.concurrency),
  });

  // scalingStatus(load) is intentionally supplied through this read-only view
  // so the test endpoint exposes the deterministic load profile used by the
  // test. Production applications should expose their real load provider.
  const metricsView = {
    scalingStatus: () => pool.scalingStatus(options.loadRatio),
  };
  const metricsServer = options.noServer ? null : new HashWorkerMetricsServer({
    pool: metricsView,
    host: '127.0.0.1',
    port: options.port,
    sampleIntervalMs: options.sampleIntervalMs,
  });

  let address = null;
  let peakStatus = pool.scalingStatus(options.loadRatio);
  let peakTimer = null;
  const startedAt = Date.now();
  try {
    if (metricsServer) {
      address = await metricsServer.start();
      console.log(`metrics: http://${address.host}:${address.port}/metrics`);
      console.log(`status:  http://${address.host}:${address.port}/status`);
    }
    console.log(JSON.stringify({
      event: 'stress-start',
      durationSeconds: options.durationSeconds,
      concurrency: options.concurrency,
      workers: `${options.minWorkers}-${options.maxWorkers}`,
      loadRatio: options.loadRatio,
      chunkBytes: options.chunkBytes,
    }));

    const deadline = Date.now() + options.durationSeconds * 1000;
    peakTimer = setInterval(() => {
      const status = pool.scalingStatus(options.loadRatio);
      if (status.activeTransfers > peakStatus.activeTransfers) peakStatus = status;
    }, 10);
    const jobs = Array.from({ length: options.concurrency }, (_, id) => hashLoop({
      id,
      pool,
      bufferPool,
      deadline,
      chunkBytes: options.chunkBytes,
      stats,
    }));
    const results = await Promise.allSettled(jobs);
    const rejected = results.filter((result) => result.status === 'rejected');
    if (rejected.length) throw rejected[0].reason;

    const status = pool.scalingStatus(options.loadRatio);
    clearInterval(peakTimer);
    peakTimer = null;
    const conditions = evaluateAlertConditions(peakStatus);
    console.log(JSON.stringify({
      event: 'stress-complete',
      elapsedSeconds: (Date.now() - startedAt) / 1000,
      chunksHashed: stats.chunks,
      bytesHashed: stats.bytes,
      finalStatus: status,
      peakInFlightStatus: peakStatus,
      alertConditions: conditions,
      note: 'Prometheus evaluates alert for: durations independently; this output verifies the source expressions are true under load.',
    }, null, 2));

    if (!conditions.loadCritical || !conditions.pressureCritical) {
      throw new Error('stress profile did not reach expected critical load and transfer-pressure conditions');
    }
  } finally {
    clearInterval(peakTimer);
    await metricsServer?.stop();
    bufferPool.close();
    await pool.close();
  }
}

main().catch((error) => {
  console.error(`hash-worker alert load test failed: ${error.stack || error.message}`);
  process.exitCode = 1;
});
