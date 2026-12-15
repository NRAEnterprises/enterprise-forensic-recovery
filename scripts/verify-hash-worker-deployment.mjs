#!/usr/bin/env node

import process from 'node:process';

const BASE_URL = (process.env.HASH_WORKER_METRICS_URL || process.argv[2] || 'http://127.0.0.1:9464').replace(/\/$/, '');
const STATUS_SCHEMA = 'recovery.cloud-hash-worker-pool/v2';
const METRICS_SCHEMA = 'recovery.cloud-hash-worker-metrics/v1';
const MAX_SAMPLE_AGE_SECONDS = Number(process.env.MAX_SAMPLE_AGE_SECONDS || 30);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 15_000);
const REQUIRED_METRICS = [
  'recovery_hash_worker_pool_workers',
  'recovery_hash_worker_pool_min_workers',
  'recovery_hash_worker_pool_max_workers',
  'recovery_hash_worker_pool_active_transfers',
  'recovery_hash_worker_pool_load_ratio',
  'recovery_hash_worker_pool_autoscale',
  'recovery_hash_worker_pool_autoscale_requests_total',
  'recovery_hash_worker_pool_autoscale_operations_total',
  'recovery_hash_worker_pool_autoscale_coalesced_requests_total',
  'recovery_hash_worker_pool_autoscale_in_flight',
  'recovery_hash_worker_pool_autoscale_pending',
  'recovery_hash_worker_pool_last_sample_timestamp_seconds',
];

function fail(message) {
  throw new Error(message);
}

async function get(path, expectedType) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(`${BASE_URL}${path}`, { headers: { accept: expectedType }, signal: controller.signal });
    if (!response.ok) fail(`${path} returned HTTP ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

function parseMetricSamples(text) {
  const samples = new Map();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+(\S+)$/);
    if (match) samples.set(match[1], Number(match[2]));
  }
  return samples;
}

function assertFinite(value, name) {
  if (!Number.isFinite(value)) fail(`${name} must be finite; received ${value}`);
}

function assertFiniteNonNegative(value, name) {
  assertFinite(value, name);
  if (value < 0) fail(`${name} must be non-negative; received ${value}`);
}

function assertInteger(value, name) {
  if (!Number.isInteger(value)) fail(`${name} must be an integer; received ${value}`);
}

function assertMetric(samples, name, check) {
  if (!samples.has(name)) fail(`missing or unparsable Prometheus metric: ${name}`);
  check(samples.get(name), name);
}

function assertFresh(timestampMs, name) {
  assertFinite(timestampMs, name);
  const ageSeconds = (Date.now() - timestampMs) / 1000;
  if (ageSeconds < -5) fail(`${name} is more than five seconds in the future`);
  if (ageSeconds > MAX_SAMPLE_AGE_SECONDS) {
    fail(`${name} is stale: age ${ageSeconds.toFixed(1)}s exceeds ${MAX_SAMPLE_AGE_SECONDS}s`);
  }
}

function validateMetricSamples(samples) {
  const nonNegative = ['recovery_hash_worker_pool_active_transfers',
    'recovery_hash_worker_pool_autoscale_requests_total',
    'recovery_hash_worker_pool_autoscale_operations_total',
    'recovery_hash_worker_pool_autoscale_coalesced_requests_total'];
  for (const name of nonNegative) assertMetric(samples, name, assertFiniteNonNegative);

  for (const name of ['recovery_hash_worker_pool_workers',
    'recovery_hash_worker_pool_min_workers',
    'recovery_hash_worker_pool_max_workers']) {
    assertMetric(samples, name, (value, metricName) => {
      assertFiniteNonNegative(value, metricName);
      assertInteger(value, metricName);
    });
  }

  const minWorkers = samples.get('recovery_hash_worker_pool_min_workers');
  const maxWorkers = samples.get('recovery_hash_worker_pool_max_workers');
  if (minWorkers > maxWorkers) fail(`Prometheus minWorkers ${minWorkers} exceeds maxWorkers ${maxWorkers}`);
  const workers = samples.get('recovery_hash_worker_pool_workers');
  if (workers < minWorkers || workers > maxWorkers) fail(`Prometheus worker count ${workers} is outside [${minWorkers}, ${maxWorkers}]`);

  assertMetric(samples, 'recovery_hash_worker_pool_load_ratio', (value, name) => {
    assertFinite(value, name);
    if (value < -1 || value > 1) fail(`${name} must be between -1 and 1; received ${value}`);
  });
  for (const name of ['recovery_hash_worker_pool_autoscale',
    'recovery_hash_worker_pool_autoscale_in_flight',
    'recovery_hash_worker_pool_autoscale_pending']) {
    assertMetric(samples, name, (value, metricName) => {
      if (![0, 1].includes(value)) fail(`${metricName} must be 0 or 1; received ${value}`);
    });
  }
  assertMetric(samples, 'recovery_hash_worker_pool_last_sample_timestamp_seconds', (value, name) => {
    assertFresh(value * 1000, name);
  });
}

async function main() {
  if (!Number.isFinite(MAX_SAMPLE_AGE_SECONDS) || MAX_SAMPLE_AGE_SECONDS <= 0) {
    fail('MAX_SAMPLE_AGE_SECONDS must be a positive number');
  }
  if (!Number.isFinite(REQUEST_TIMEOUT_MS) || REQUEST_TIMEOUT_MS <= 0) {
    fail('REQUEST_TIMEOUT_MS must be a positive number');
  }

  const status = JSON.parse(await get('/status', 'application/json'));
  const metricsText = await get('/metrics', 'text/plain');
  const samples = parseMetricSamples(metricsText);

  if (status.schema !== STATUS_SCHEMA) fail(`unexpected status schema: ${status.schema}`);
  for (const field of ['workerCount', 'minWorkers', 'maxWorkers', 'activeTransfers', 'autoscale']) {
    if (!(field in status)) fail(`/status is missing ${field}`);
  }
  for (const field of ['workerCount', 'minWorkers', 'maxWorkers']) assertInteger(status[field], field);
  if (status.minWorkers < 0 || status.maxWorkers < 0) fail('worker bounds must be non-negative');
  if (status.minWorkers > status.maxWorkers) fail(`minWorkers ${status.minWorkers} exceeds maxWorkers ${status.maxWorkers}`);
  if (status.workerCount < status.minWorkers) fail(`worker count ${status.workerCount} is below minimum ${status.minWorkers}`);
  if (status.workerCount > status.maxWorkers) fail(`worker count ${status.workerCount} exceeds maximum ${status.maxWorkers}`);
  assertFiniteNonNegative(status.activeTransfers, 'activeTransfers');
  if (status.activeTransfers > 0 && status.workerCount < 1) fail('active transfers exist while worker count is zero');
  if (typeof status.autoscale !== 'boolean') fail('autoscale must be boolean');
  for (const field of ['autoscaleInFlight', 'autoscalePending']) {
    if (field in status && typeof status[field] !== 'boolean') fail(`${field} must be boolean`);
  }
  if (status.load !== null) {
    assertFinite(status.load, 'status.load');
    if (status.load < 0 || status.load > 1) fail(`status.load must be between 0 and 1; received ${status.load}`);
  }
  if (!Number.isFinite(status.observedAt)) fail('/status observedAt must be finite');
  assertFresh(status.observedAt, '/status observedAt');

  const missing = REQUIRED_METRICS.filter((name) => !samples.has(name));
  if (missing.length) fail(`missing Prometheus metrics: ${missing.join(', ')}`);
  if (samples.has('grecovery_hash_worker_pool_min_workers')) fail('misspelled metric prefix is present');
  if (!metricsText.includes(`schema="${METRICS_SCHEMA}"`)) fail(`missing metrics schema ${METRICS_SCHEMA}`);
  validateMetricSamples(samples);

  const warnings = [];
  if (status.autoscale && status.load === null) warnings.push('load provider is unavailable; transfer-demand sizing is active');
  if (status.activeTransfers / Math.max(status.workerCount, 1) > 4) warnings.push('critical transfer pressure is currently present');
  if (status.workerCount === status.maxWorkers && status.activeTransfers > 2 * status.workerCount) warnings.push('pool is at maximum capacity under demand');

  console.log(`PASS hash-worker deployment health: ${BASE_URL}`);
  console.log(`PASS metric prefix and schema contract: ${REQUIRED_METRICS.length} metrics`);
  console.log(`PASS sample freshness: <= ${MAX_SAMPLE_AGE_SECONDS}s`);
  console.log(`PASS numeric bounds and worker consistency: ${status.workerCount} workers in [${status.minWorkers}, ${status.maxWorkers}]`);
  console.log(`PASS transfer safety: ${status.activeTransfers} active transfers`);
  if (warnings.length) {
    for (const warning of warnings) console.log(`WARN ${warning}`);
    if (process.env.FAIL_ON_WARNING === '1') process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(`FAIL post-deployment verification: ${error.message}`);
  process.exitCode = 1;
});
