#!/usr/bin/env node

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTING_FILE = path.resolve(HERE, '../monitoring/alertmanager/routing-rules.json');
const ALERT_RULE_FILE = path.resolve(HERE, '../monitoring/prometheus/hash-worker-pool-alerts.yml');
const SCHEMA = 'recovery.alertmanager-webhook-simulation/v1';
const ALERT_SCHEMA = 'recovery.cloud-hash-worker-metrics/v1';

const SEVERITY_BY_ALERT = {
  HashWorkerPoolMetricsStale: 'critical',
  HashWorkerPoolLoadUnavailable: 'warning',
  HashWorkerPoolLoadHigh: 'warning',
  HashWorkerPoolLoadCritical: 'critical',
  HashWorkerPoolTransferPressureHigh: 'warning',
  HashWorkerPoolTransferPressureCritical: 'critical',
  HashWorkerPoolAtMaximumCapacity: 'warning',
  HashWorkerPoolBelowMinimum: 'critical',
  HashWorkerPoolAboveMaximum: 'critical',
  HashWorkerPoolTransfersWithoutWorkers: 'critical',
  HashWorkerPoolAutoscalingDisabledUnderPressure: 'info',
};

function usage() {
  console.log(`Usage: node scripts/test-alertmanager-routing.mjs [options]

Simulates Alertmanager webhook payloads locally and tests routing, grouping,
severity handling, resolved notifications, and the default receiver. No HTTP
requests or external notifications are sent.

Options:
  --json       Print one representative routed webhook payload as JSON
  --help       Show this help
`);
}

function alertNamesFromYaml(text) {
  return [...text.matchAll(/^\s+- alert:\s+([A-Za-z0-9_]+)/gm)].map((match) => match[1]);
}

function assertRuleCoverage(ruleText) {
  const names = alertNamesFromYaml(ruleText);
  const missing = names.filter((name) => !SEVERITY_BY_ALERT[name]);
  if (missing.length) throw new Error(`missing severity mapping for: ${missing.join(', ')}`);
  return names;
}

function fingerprint(alert) {
  return createHash('sha1').update(JSON.stringify(alert.labels)).digest('hex').slice(0, 16);
}

function makeAlert(name, { status = 'firing', instance = 'load-test.local:9465', startsAt = '2026-11-30T18:00:00Z' } = {}) {
  const severity = SEVERITY_BY_ALERT[name];
  if (!severity) throw new Error(`unknown simulated alert: ${name}`);
  const labels = {
    alertname: name,
    component: 'hash-worker-pool',
    instance,
    schema: ALERT_SCHEMA,
    severity,
  };
  const annotations = {
    summary: `${name} simulation`,
    description: `Synthetic ${status} notification for ${name}.`,
  };
  return {
    status,
    labels,
    annotations,
    startsAt,
    endsAt: status === 'resolved' ? '2026-11-30T18:05:00Z' : '0001-01-01T00:00:00Z',
    generatorURL: `http://${instance}/graph?g0.expr=${encodeURIComponent(name)}`,
    fingerprint: fingerprint({ labels }),
  };
}

function valuesEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function matchesRoute(alert, route) {
  if (route.status && route.status !== alert.status) return false;
  return Object.entries(route.match || {}).every(([key, expected]) => alert.labels[key] === expected);
}

function routeAlert(alert, config) {
  const route = config.routes.find((candidate) => matchesRoute(alert, candidate));
  return {
    receiver: route?.receiver || config.defaultReceiver,
    route: route?.name || 'default',
  };
}

function commonValues(alerts, field) {
  if (!alerts.length) return {};
  const keys = Object.keys(alerts[0][field]);
  return Object.fromEntries(keys
    .filter((key) => alerts.every((alert) => alert[field][key] === alerts[0][field][key]))
    .map((key) => [key, alerts[0][field][key]]));
}

function groupKey(alerts, config) {
  const values = Object.fromEntries(config.groupBy.map((key) => [key, alerts[0].labels[key] || '']));
  return createHash('sha1').update(JSON.stringify(values)).digest('hex').slice(0, 12);
}

function buildWebhook(alerts, config) {
  if (!alerts.length) throw new Error('cannot build an empty webhook payload');
  const status = alerts.some((alert) => alert.status === 'firing') ? 'firing' : 'resolved';
  const routed = routeAlert(alerts[0], config);
  return {
    schema: SCHEMA,
    version: '4',
    receiver: routed.receiver,
    status,
    alerts,
    groupLabels: Object.fromEntries(config.groupBy.map((key) => [key, alerts[0].labels[key] || ''])),
    commonLabels: commonValues(alerts, 'labels'),
    commonAnnotations: commonValues(alerts, 'annotations'),
    externalURL: 'http://alertmanager.local',
    groupKey: `${groupKey(alerts, config)}:${routed.receiver}`,
    truncatedAlerts: 0,
    routing: {
      route: routed.route,
      receiver: routed.receiver,
    },
  };
}

function groupAlerts(alerts, config) {
  const groups = new Map();
  for (const alert of alerts) {
    const key = `${groupKey([alert], config)}:${routeAlert(alert, config).receiver}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(alert);
  }
  return [...groups.values()].map((group) => buildWebhook(group, config));
}

function assertWebhookShape(payload) {
  for (const key of ['version', 'receiver', 'status', 'alerts', 'groupLabels', 'commonLabels', 'commonAnnotations', 'externalURL', 'groupKey']) {
    if (!(key in payload)) throw new Error(`webhook missing field: ${key}`);
  }
  if (!Array.isArray(payload.alerts) || payload.alerts.length === 0) throw new Error('webhook alerts must be non-empty');
  if (!['firing', 'resolved'].includes(payload.status)) throw new Error(`invalid webhook status: ${payload.status}`);
  for (const alert of payload.alerts) {
    for (const key of ['status', 'labels', 'annotations', 'startsAt', 'endsAt', 'generatorURL', 'fingerprint']) {
      if (!(key in alert)) throw new Error(`alert missing field: ${key}`);
    }
  }
}

function test(name, callback) {
  try {
    callback();
    console.log(`PASS ${name}`);
    return true;
  } catch (error) {
    console.log(`FAIL ${name}: ${error.message}`);
    return false;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    usage();
    return;
  }
  const routing = JSON.parse(await fs.readFile(ROUTING_FILE, 'utf8'));
  const alertRuleText = await fs.readFile(ALERT_RULE_FILE, 'utf8');
  const alertNames = assertRuleCoverage(alertRuleText);
  const tests = [];

  tests.push(test('all Prometheus alerts have routing severity mappings', () => {
    if (alertNames.length !== Object.keys(SEVERITY_BY_ALERT).length) throw new Error('alert mapping count differs from Prometheus rules');
  }));
  tests.push(test('critical firing alert routes to critical receiver', () => {
    const payload = buildWebhook([makeAlert('HashWorkerPoolLoadCritical')], routing);
    assertWebhookShape(payload);
    if (payload.receiver !== 'hash-worker-critical' || payload.routing.route !== 'critical-hash-worker') throw new Error(`unexpected route: ${payload.receiver}`);
  }));
  tests.push(test('warning firing alert routes to warning receiver', () => {
    const payload = buildWebhook([makeAlert('HashWorkerPoolLoadHigh')], routing);
    if (payload.receiver !== 'hash-worker-warning') throw new Error(`unexpected receiver: ${payload.receiver}`);
  }));
  tests.push(test('info firing alert routes to info receiver', () => {
    const payload = buildWebhook([makeAlert('HashWorkerPoolAutoscalingDisabledUnderPressure')], routing);
    if (payload.receiver !== 'hash-worker-info') throw new Error(`unexpected receiver: ${payload.receiver}`);
  }));
  tests.push(test('resolved critical alert routes to resolved receiver', () => {
    const payload = buildWebhook([makeAlert('HashWorkerPoolLoadCritical', { status: 'resolved' })], routing);
    if (payload.status !== 'resolved' || payload.receiver !== 'hash-worker-resolved') throw new Error(`unexpected resolved route: ${payload.receiver}`);
  }));
  tests.push(test('unknown component uses default receiver', () => {
    const alert = makeAlert('HashWorkerPoolLoadHigh');
    alert.labels.component = 'other-component';
    const payload = buildWebhook([alert], routing);
    if (payload.receiver !== 'hash-worker-default') throw new Error(`unexpected fallback receiver: ${payload.receiver}`);
  }));
  tests.push(test('same route and group labels produce one grouped webhook', () => {
    const first = makeAlert('HashWorkerPoolLoadHigh', { instance: 'worker-a.local:9465' });
    const second = makeAlert('HashWorkerPoolLoadHigh', { instance: 'worker-b.local:9465' });
    const payloads = groupAlerts([first, second], routing);
    if (payloads.length !== 1 || payloads[0].alerts.length !== 2) throw new Error(`expected one two-alert group, got ${payloads.length}`);
    assertWebhookShape(payloads[0]);
  }));
  tests.push(test('different severity values remain in separate groups', () => {
    const payloads = groupAlerts([
      makeAlert('HashWorkerPoolLoadCritical'),
      makeAlert('HashWorkerPoolLoadHigh'),
    ], routing);
    if (payloads.length !== 2) throw new Error(`expected two groups, got ${payloads.length}`);
  }));
  tests.push(test('payload status becomes firing when a group contains a firing alert', () => {
    const payloads = groupAlerts([
      makeAlert('HashWorkerPoolLoadCritical', { status: 'resolved' }),
      makeAlert('HashWorkerPoolLoadCritical', { status: 'firing' }),
    ], routing);
    if (payloads.length !== 2 || !payloads.some((payload) => payload.status === 'firing')) throw new Error('firing group status was not preserved');
  }));
  tests.push(test('group labels and common labels are calculated', () => {
    const payload = buildWebhook([
      makeAlert('HashWorkerPoolLoadHigh'),
      makeAlert('HashWorkerPoolTransferPressureHigh'),
    ], routing);
    if (payload.groupLabels.component !== 'hash-worker-pool' || payload.groupLabels.severity !== 'warning') throw new Error('group labels are incorrect');
    if (payload.commonLabels.instance !== 'load-test.local:9465') throw new Error('common labels are incorrect');
    if ('alertname' in payload.commonLabels) throw new Error('alertname should not be common across different alerts');
  }));

  const passed = tests.filter(Boolean).length;
  console.log(`\n${passed}/${tests.length} routing scenarios passed; ${alertNames.length} Prometheus alerts covered.`);
  if (args.includes('--json')) {
    const sample = buildWebhook([makeAlert('HashWorkerPoolLoadCritical')], routing);
    console.log('\nRepresentative routed webhook payload:');
    console.log(JSON.stringify(sample, null, 2));
  }
  if (passed !== tests.length) process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(`Alertmanager routing simulation failed: ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}

export { buildWebhook, makeAlert, routeAlert };
