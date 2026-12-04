#!/usr/bin/env node

import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { HashWorkerPool } from '../src/cloud/hash-workers.js';

const requestCount = Number(process.env.AUTOSCALE_BENCHMARK_REQUESTS || 10_000);
const providerDelayMs = Number(process.env.AUTOSCALE_BENCHMARK_PROVIDER_DELAY_MS || 1);
const outputPath = process.env.AUTOSCALE_BENCHMARK_OUTPUT || 'reports/autoscale-coalescing-benchmark.json';

if (!Number.isSafeInteger(requestCount) || requestCount < 1) throw new TypeError('AUTOSCALE_BENCHMARK_REQUESTS must be a positive integer');
if (!Number.isFinite(providerDelayMs) || providerDelayMs < 0) throw new TypeError('AUTOSCALE_BENCHMARK_PROVIDER_DELAY_MS must be non-negative');

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function percentile(values, percentage) {
  if (!values.length) return 0;
  const index = Math.min(values.length - 1, Math.ceil((percentage / 100) * values.length) - 1);
  return values[index];
}

function summarizeLatencies(latencies) {
  const sorted = [...latencies].sort((left, right) => left - right);
  return {
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted.at(-1) || 0,
  };
}

function makeProvider(delayMs) {
  const state = { calls: 0, inFlight: 0, maxInFlight: 0 };
  const provider = async () => {
    state.calls += 1;
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    if (delayMs) await sleep(delayMs);
    state.inFlight -= 1;
    return 0.42;
  };
  return { state, provider };
}

async function runUnboundedConcurrent() {
  const { state, provider } = makeProvider(providerDelayMs);
  const latencies = [];
  const startedAt = performance.now();
  await Promise.all(Array.from({ length: requestCount }, async () => {
    const requestStartedAt = performance.now();
    await provider();
    latencies.push(performance.now() - requestStartedAt);
  }));
  return {
    mode: 'unbounded-concurrent',
    durationMs: performance.now() - startedAt,
    latency: summarizeLatencies(latencies),
    providerCalls: state.calls,
    providerMaxInFlight: state.maxInFlight,
    executedOperations: state.calls,
    coalescedRequests: 0,
    coalescingRatio: 0,
  };
}

async function runUnboundedMutex() {
  const { state, provider } = makeProvider(providerDelayMs);
  const latencies = [];
  let queue = Promise.resolve();
  const startedAt = performance.now();
  const requests = Array.from({ length: requestCount }, () => {
    const requestStartedAt = performance.now();
    const operation = queue.then(provider);
    queue = operation.catch(() => {});
    return operation.then(() => {
      latencies.push(performance.now() - requestStartedAt);
    });
  });
  await Promise.all(requests);
  return {
    mode: 'unbounded-mutex',
    durationMs: performance.now() - startedAt,
    latency: summarizeLatencies(latencies),
    providerCalls: state.calls,
    providerMaxInFlight: state.maxInFlight,
    executedOperations: state.calls,
    coalescedRequests: 0,
    coalescingRatio: 0,
  };
}

async function runBoundedCoalesced() {
  const { state, provider } = makeProvider(providerDelayMs);
  const pool = new HashWorkerPool({
    minWorkers: 1,
    maxWorkers: 1,
    scaleIntervalMs: 60_000,
    loadProviderTimeoutMs: Math.max(1_000, providerDelayMs * 10 + 100),
    loadProvider: provider,
  });
  const latencies = [];
  const startedAt = performance.now();
  try {
    const results = await Promise.all(Array.from({ length: requestCount }, async () => {
      const requestStartedAt = performance.now();
      const result = await pool.autoscaleNow();
      latencies.push(performance.now() - requestStartedAt);
      return result;
    }));
    const status = pool.scalingStatus();
    return {
      mode: 'bounded-coalesced',
      durationMs: performance.now() - startedAt,
      latency: summarizeLatencies(latencies),
      providerCalls: state.calls,
      providerMaxInFlight: state.maxInFlight,
      executedOperations: status.autoscaleOperationsTotal,
      coalescedRequests: status.autoscaleCoalescedRequestsTotal,
      coalescingRatio: status.autoscaleCoalescedRequestsTotal / status.autoscaleRequestsTotal,
      uniqueLoads: new Set(results.map((result) => result.load)).size,
      telemetry: {
        autoscaleRequestsTotal: status.autoscaleRequestsTotal,
        autoscaleOperationsTotal: status.autoscaleOperationsTotal,
        autoscaleCoalescedRequestsTotal: status.autoscaleCoalescedRequestsTotal,
      },
    };
  } finally {
    await pool.close();
  }
}

async function run() {
  const before = process.memoryUsage();
  const scenarios = [
    await runUnboundedConcurrent(),
    await runUnboundedMutex(),
    await runBoundedCoalesced(),
  ];
  const after = process.memoryUsage();
  const report = {
    schema: 'recovery.autoscale-coalescing-benchmark/v1',
    generatedAt: new Date().toISOString(),
    parameters: {
      requestCount,
      providerDelayMs,
      nodeVersion: process.version,
    },
    scenarios,
    memory: {
      heapUsedDeltaBytes: after.heapUsed - before.heapUsed,
      rssDeltaBytes: after.rss - before.rss,
      before,
      after,
    },
  };
  await mkdir(outputPath.substring(0, outputPath.lastIndexOf('/')) || '.', { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
}

run().catch((error) => {
  console.error(`benchmark-autoscale-coalescing: ${error.message}`);
  process.exitCode = 1;
});
