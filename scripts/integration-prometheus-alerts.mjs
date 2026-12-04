#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';
import process from 'node:process';
import { expectedHashWorkerAlertNames } from './prometheus-alert-rule-set.mjs';

const run = promisify(execFile);
const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const composeFile = `${root}/monitoring/integration/docker-compose.yml`;
const compose = ['compose', '-f', composeFile];
const prometheus = process.env.PROMETHEUS_URL || 'http://127.0.0.1:19090';
const alertmanager = process.env.ALERTMANAGER_URL || 'http://127.0.0.1:19093';
const fixture = process.env.FIXTURE_URL || 'http://127.0.0.1:19464';
const timeoutSeconds = Number(process.env.INTEGRATION_TIMEOUT_SECONDS || 600);
if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
  throw new TypeError('INTEGRATION_TIMEOUT_SECONDS must be a positive number');
}
const keep = process.argv.includes('--keep');
let integrationDeadline;
let integrationStartedAt;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function docker(args, options = {}) {
  const timeout = options.timeout ?? (integrationDeadline ? remainingMs() : undefined);
  return run('docker', [...args], {
    cwd: root,
    maxBuffer: 4 * 1024 * 1024,
    ...options,
    ...(timeout === undefined ? {} : { timeout }),
  });
}

function remainingMs() {
  if (!integrationDeadline) throw new Error('Integration deadline has not been initialized');
  return Math.max(1, integrationDeadline - Date.now());
}

async function fetchWithDeadline(url, options = {}) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(remainingMs()) });
}

async function getJson(url) {
  const response = await fetchWithDeadline(url);
  const text = await response.text();
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}: ${text}`);
  return JSON.parse(text);
}

async function postJson(url, body) {
  const response = await fetchWithDeadline(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}: ${text}`);
  return JSON.parse(text);
}

async function waitFor(label, check) {
  let lastError;
  while (Date.now() < integrationDeadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(1000);
  }
  const elapsedSeconds = Math.round((Date.now() - integrationStartedAt) / 1000);
  throw new Error(`Global integration deadline exceeded while waiting for ${label} after ${elapsedSeconds}s${lastError ? `: ${lastError.message}` : ''}`);
}

function alertNames(alertResponse) {
  const alerts = Array.isArray(alertResponse.data?.alerts)
    ? alertResponse.data.alerts
    : Array.isArray(alertResponse.data)
      ? alertResponse.data
      : [];
  return new Set(alerts.map((alert) => alert.labels?.alertname).filter(Boolean));
}

function notificationAlerts(notifications, status) {
  return notifications
    .filter((entry) => entry.payload?.status === status)
    .flatMap((entry) => entry.payload?.alerts || []);
}

async function main() {
  await access(composeFile);
  try {
    await docker(['compose', 'version']);
  } catch {
    throw new Error('Docker with the Compose plugin is required. Install Docker Desktop/Engine and re-run npm run integration:prometheus-alerts.');
  }

  integrationStartedAt = Date.now();
  integrationDeadline = integrationStartedAt + timeoutSeconds * 1000;
  console.log(`Global integration deadline: ${new Date(integrationDeadline).toISOString()} (${timeoutSeconds}s)`);

  let started = false;
  try {
    console.log('Starting Prometheus, Alertmanager, and the local metrics fixture...');
    // Mark the cleanup path before invoking Docker: a timed-out `up` can
    // have created containers even when execFile never returns successfully.
    started = true;
    await docker([...compose, 'up', '-d', '--build']);

    await waitFor('fixture health', async () => (await getJson(`${fixture}/health`)).ok);
    await waitFor('Prometheus readiness', async () => (await fetchWithDeadline(`${prometheus}/-/ready`)).ok);
    await waitFor('Alertmanager readiness', async () => (await fetchWithDeadline(`${alertmanager}/-/ready`)).ok);

    const targets = await waitFor('Prometheus fixture target', async () => {
      const result = await getJson(`${prometheus}/api/v1/targets`);
      return result.data?.activeTargets?.some((target) => target.health === 'up');
    });
    if (!targets) throw new Error('Prometheus did not report a healthy fixture target');

    const rules = await getJson(`${prometheus}/api/v1/rules?type=alert`);
    const loadedRuleNames = (rules.data?.groups || [])
      .flatMap((group) => group.rules || [])
      .map((rule) => rule.name)
      .sort();
    const expectedRuleNames = [...expectedHashWorkerAlertNames].sort();
    const missingRules = expectedRuleNames.filter((name) => !loadedRuleNames.includes(name));
    const unexpectedRules = loadedRuleNames.filter((name) => !expectedRuleNames.includes(name));
    if (missingRules.length || unexpectedRules.length || loadedRuleNames.length !== expectedRuleNames.length) {
      throw new Error(`Prometheus alert-rule inventory mismatch: ${JSON.stringify({
        expectedCount: expectedRuleNames.length,
        loadedCount: loadedRuleNames.length,
        missingRules,
        unexpectedRules,
      })}`);
    }
    console.log(`Prometheus loaded the complete alert-rule inventory: ${loadedRuleNames.length} rules.`);

    await postJson(`${fixture}/control`, { profile: 'high' });
    console.log('Fixture set to high load; waiting for live PromQL alerts to fire...');
    const firing = await waitFor('critical Prometheus alerts', async () => {
      const result = await getJson(`${prometheus}/api/v1/alerts`);
      const names = alertNames(result);
      return names.has('HashWorkerPoolTransferPressureCritical') && names.has('HashWorkerPoolLoadCritical') ? names : false;
    });
    console.log(`Prometheus reports firing alerts: ${[...firing].join(', ')}`);

    await waitFor('Alertmanager firing webhook', async () => {
      const notifications = await getJson(`${fixture}/notifications`);
      const names = new Set(notificationAlerts(notifications, 'firing').map((alert) => alert.labels?.alertname));
      return names.has('HashWorkerPoolTransferPressureCritical') && names.has('HashWorkerPoolLoadCritical');
    });
    console.log('Alertmanager delivered firing notifications to the local capture endpoint.');

    await postJson(`${fixture}/control`, { profile: 'normal' });
    console.log('Fixture restored to normal; waiting for live alerts to resolve...');
    await waitFor('resolved Alertmanager webhook', async () => {
      const notifications = await getJson(`${fixture}/notifications`);
      const names = new Set(notificationAlerts(notifications, 'resolved').map((alert) => alert.labels?.alertname));
      return names.has('HashWorkerPoolTransferPressureCritical') && names.has('HashWorkerPoolLoadCritical');
    });
    console.log('Alertmanager delivered resolved notifications to the local capture endpoint.');

    const query = await getJson(`${prometheus}/api/v1/query?query=${encodeURIComponent('recovery_hash_worker_pool_load_ratio{schema="recovery.cloud-hash-worker-metrics/v1"}')}`);
    if (query.data?.resultType !== 'vector' || query.data.result.length !== 1) throw new Error('Prometheus instant query did not return the fixture load metric');
    console.log('Live Prometheus query path validated successfully.');
  } finally {
    if (started && !keep) {
      console.log('Tearing down integration containers...');
      await docker([...compose, 'down', '--volumes', '--remove-orphans'], { timeout: 60_000 })
        .catch((error) => console.error(error.stderr || error.message));
    } else if (started) {
      console.log('Keeping containers running (--keep).');
    }
  }
}

main().catch((error) => {
  console.error(`integration-prometheus-alerts: ${error.message}`);
  process.exitCode = 1;
});
