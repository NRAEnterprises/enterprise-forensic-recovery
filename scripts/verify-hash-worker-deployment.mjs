#!/usr/bin/env node

import process from 'node:process';

const BASE_URL = (process.env.HASH_WORKER_METRICS_URL || process.argv[2] || 'http://127.0.0.1:9464').replace(/\/$/, '');
const STATUS_SCHEMA = 'recovery.cloud-hash-worker-pool/v2';
const METRICS_SCHEMA = 'recovery.cloud-hash-worker-metrics/v1';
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
  const response = await fetch(`${BASE_URL}${path}`, { headers: { accept: expectedType } });
  if (!response.ok) fail(`${path} returned HTTP ${response.status}`);
  return response.text();
}

function parseMetricNames(text) {
  return new Set(text.split('\n')
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)[\{\s]/)?.[1])
    .filter(Boolean));
}

function assertFiniteNonNegative(value, name) {
  if (!Number.isFinite(value) || value < 0) fail(`${name} must be a finite non-negative number; received ${value}`);
}

async function main() {
  const status = JSON.parse(await get('/status', 'application/json'));
  const metricsText = await get('/metrics', 'text/plain');

  if (status.schema !== STATUS_SCHEMA) fail(`unexpected status schema: ${status.schema}`);
  for (const field of ['workerCount', 'minWorkers', 'maxWorkers', 'activeTransfers', 'autoscale']) {
    if (!(field in status)) fail(`/status is missing ${field}`);
  }
  if (!Number.isInteger(status.workerCount) || !Number.isInteger(status.minWorkers) || !Number.isInteger(status.maxWorkers)) {
    fail('worker counts must be integers');
  }
  if (status.workerCount < status.minWorkers) fail(`worker count ${status.workerCount} is below minimum ${status.minWorkers}`);
  if (status.workerCount > status.maxWorkers) fail(`worker count ${status.workerCount} exceeds maximum ${status.maxWorkers}`);
  assertFiniteNonNegative(status.activeTransfers, 'activeTransfers');
  if (status.activeTransfers > 0 && status.workerCount < 1) fail('active transfers exist while worker count is zero');
  if (typeof status.autoscale !== 'boolean') fail('autoscale must be boolean');
  for (const field of ['autoscaleInFlight', 'autoscalePending']) {
    if (field in status && typeof status[field] !== 'boolean') fail(`${field} must be boolean`);
  }

  const metricNames = parseMetricNames(metricsText);
  const missing = REQUIRED_METRICS.filter((name) => !metricNames.has(name));
  if (missing.length) fail(`missing Prometheus metrics: ${missing.join(', ')}`);
  if (metricNames.has('grecovery_hash_worker_pool_min_workers')) fail('misspelled metric prefix is present');
  if (!metricsText.includes(`schema="${METRICS_SCHEMA}"`)) fail(`missing metrics schema ${METRICS_SCHEMA}`);

  const warnings = [];
  if (status.load === null) warnings.push('load provider is unavailable; transfer-demand sizing is active');
  if (status.activeTransfers / Math.max(status.workerCount, 1) > 4) warnings.push('critical transfer pressure is currently present');
  if (status.workerCount === status.maxWorkers && status.activeTransfers > 2 * status.workerCount) warnings.push('pool is at maximum capacity under demand');

  console.log(`PASS hash-worker deployment health: ${BASE_URL}`);
  console.log(`PASS metric prefix and schema contract: ${REQUIRED_METRICS.length} metrics`);
  console.log(`PASS worker bounds: ${status.workerCount} workers in [${status.minWorkers}, ${status.maxWorkers}]`);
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
