#!/usr/bin/env node

import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildWebhook, makeAlert, routeAlert } from './test-alertmanager-routing.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTING_FILE = path.resolve(HERE, '../monitoring/alertmanager/routing-rules.json');

function usage() {
  console.log(`Usage: node scripts/chaos-alert-routing.mjs [options]

Simulates network partitions between a Prometheus API and an Alertmanager API.
The harness uses localhost HTTP servers only; it sends no external requests.

Options:
  --json       Print the complete event log as JSON
  --help       Show this help

The scenario verifies:
  1. Healthy firing delivery
  2. Alertmanager partition with durable retry queue
  3. Prometheus partition without alert loss
  4. Recovery replay exactly once
  5. Resolved notification delivery after recovery
`);
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) body += chunk;
  return JSON.parse(body);
}

function createPrometheusMock() {
  const state = { partitioned: false, alerts: [] };
  const server = http.createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/api/v1/alerts') {
      response.writeHead(404);
      response.end();
      return;
    }
    if (state.partitioned) {
      request.socket.destroy();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'success', data: { alerts: state.alerts } }));
  });
  return { state, server };
}

function createAlertmanagerMock() {
  const state = { partitioned: false, deliveries: [] };
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/api/v2/alerts') {
      response.writeHead(404);
      response.end();
      return;
    }
    if (state.partitioned) {
      request.socket.destroy();
      return;
    }
    try {
      const payload = await readJson(request);
      state.deliveries.push(payload);
      response.writeHead(202, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'accepted' }));
    } catch (error) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  return { state, server };
}

async function startServer(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function stopServer(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function prometheusAlert(alert) {
  return {
    labels: alert.labels,
    annotations: alert.annotations,
    state: alert.status,
    activeAt: alert.startsAt,
    value: alert.status === 'firing' ? '1' : '0',
  };
}

function alertmanagerAlert(alert) {
  return {
    status: alert.state,
    labels: alert.labels,
    annotations: alert.annotations,
    startsAt: alert.activeAt,
    endsAt: alert.state === 'resolved' ? '2026-12-01T10:05:00Z' : '0001-01-01T00:00:00Z',
    generatorURL: `http://prometheus.local/graph?g0.expr=${encodeURIComponent(alert.labels.alertname)}`,
    fingerprint: alert.labels.alertname + ':' + alert.labels.instance,
  };
}

class AlertForwarder {
  constructor({ prometheusUrl, alertmanagerUrl, routing }) {
    this.prometheusUrl = prometheusUrl;
    this.alertmanagerUrl = alertmanagerUrl;
    this.routing = routing;
    this.pending = new Map();
    this.delivered = new Map();
    this.events = [];
  }

  async cycle(label) {
    let response;
    try {
      response = await fetch(`${this.prometheusUrl}/api/v1/alerts`);
      if (!response.ok) throw new Error(`Prometheus returned HTTP ${response.status}`);
    } catch (error) {
      this.events.push({ event: 'prometheus-unreachable', label, error: error.message, pending: this.pending.size });
      return;
    }

    const body = await response.json();
    for (const sourceAlert of body.data.alerts) {
      const alert = alertmanagerAlert(sourceAlert);
      const key = alert.fingerprint;
      const stateKey = `${key}:${alert.status}`;
      if (this.delivered.has(stateKey)) continue;
      this.pending.set(stateKey, alert);
    }

    for (const [stateKey, alert] of [...this.pending]) {
      const route = routeAlert(alert, this.routing);
      const webhook = buildWebhook([{
        status: alert.status,
        labels: alert.labels,
        annotations: alert.annotations,
        startsAt: alert.startsAt,
        endsAt: alert.endsAt,
        generatorURL: alert.generatorURL,
        fingerprint: alert.fingerprint,
      }], this.routing);
      try {
        const notification = {
          receiver: route.receiver,
          status: webhook.status,
          alerts: webhook.alerts,
          groupLabels: webhook.groupLabels,
          groupKey: webhook.groupKey,
        };
        const delivery = await fetch(`${this.alertmanagerUrl}/api/v2/alerts`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(notification),
        });
        if (!delivery.ok) throw new Error(`Alertmanager returned HTTP ${delivery.status}`);
        this.pending.delete(stateKey);
        if (!this.delivered.has(stateKey)) {
          this.delivered.set(stateKey, notification);
          this.events.push({ event: 'delivered', label, alert: alert.labels.alertname, status: alert.status, receiver: route.receiver });
        } else {
          this.events.push({ event: 'deduplicated', label, alert: alert.labels.alertname, status: alert.status });
        }
      } catch (error) {
        this.events.push({ event: 'alertmanager-unreachable', label, error: error.message, alert: alert.labels.alertname, status: alert.status, pending: this.pending.size });
      }
    }
  }
}

function count(deliveries, alertname, status) {
  return deliveries.filter((delivery) => delivery.alerts?.some((alert) => alert.labels.alertname === alertname && alert.status === status)).length;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    usage();
    return;
  }
  const routing = JSON.parse(await fs.readFile(ROUTING_FILE, 'utf8'));
  const prometheus = createPrometheusMock();
  const alertmanager = createAlertmanagerMock();
  let prometheusUrl;
  let alertmanagerUrl;
  const events = [];
  try {
    prometheusUrl = await startServer(prometheus.server);
    alertmanagerUrl = await startServer(alertmanager.server);
    const forwarder = new AlertForwarder({ prometheusUrl, alertmanagerUrl, routing });

    const critical = makeAlert('HashWorkerPoolLoadCritical', { instance: 'chaos-load-test:9465' });
    const warning = makeAlert('HashWorkerPoolLoadHigh', { instance: 'chaos-load-test:9465' });
    const resolved = makeAlert('HashWorkerPoolLoadCritical', { status: 'resolved', instance: 'chaos-load-test:9465' });

    prometheus.state.alerts = [prometheusAlert(critical)];
    await forwarder.cycle('healthy firing');
    assert.equal(count(alertmanager.state.deliveries, critical.labels.alertname, 'firing'), 1);

    alertmanager.state.partitioned = true;
    prometheus.state.alerts = [prometheusAlert(critical), prometheusAlert(warning)];
    await forwarder.cycle('alertmanager partition');
    assert.equal(count(alertmanager.state.deliveries, warning.labels.alertname, 'firing'), 0);
    assert.equal(forwarder.pending.size, 1);

    prometheus.state.partitioned = true;
    await forwarder.cycle('prometheus partition');
    assert.equal(forwarder.pending.size, 1);

    prometheus.state.partitioned = false;
    await forwarder.cycle('prometheus recovered alertmanager partition remains');
    assert.equal(count(alertmanager.state.deliveries, warning.labels.alertname, 'firing'), 0);
    assert.equal(forwarder.pending.size, 1);

    alertmanager.state.partitioned = false;
    await forwarder.cycle('both recovered');
    assert.equal(count(alertmanager.state.deliveries, critical.labels.alertname, 'firing'), 1);
    assert.equal(count(alertmanager.state.deliveries, warning.labels.alertname, 'firing'), 1);
    assert.equal(forwarder.pending.size, 0);

    await forwarder.cycle('steady state deduplication');
    assert.equal(count(alertmanager.state.deliveries, warning.labels.alertname, 'firing'), 1);

    prometheus.state.alerts = [prometheusAlert(resolved)];
    alertmanager.state.partitioned = true;
    await forwarder.cycle('resolve during alertmanager partition');
    assert.equal(count(alertmanager.state.deliveries, resolved.labels.alertname, 'resolved'), 0);
    assert.equal(forwarder.pending.size, 1);

    alertmanager.state.partitioned = false;
    await forwarder.cycle('resolved recovery');
    assert.equal(count(alertmanager.state.deliveries, resolved.labels.alertname, 'resolved'), 1);
    assert.equal(forwarder.pending.size, 0);

    events.push(...forwarder.events);
    const summary = {
      prometheusUrl,
      alertmanagerUrl,
      deliveries: alertmanager.state.deliveries.length,
      pendingAfterRecovery: forwarder.pending.size,
      events,
      assertions: {
        healthyDelivery: true,
        alertmanagerPartitionQueued: true,
        prometheusPartitionRetainedQueue: true,
        recoveryReplayedExactlyOnce: true,
        resolvedAlertReplayed: true,
      },
    };
    console.log(JSON.stringify(summary, null, 2));
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'recovery.alert-routing-chaos/v1', ...summary }));
  } finally {
    await Promise.all([stopServer(prometheus.server), stopServer(alertmanager.server)]);
  }
}

main().catch((error) => {
  console.error(`alert routing chaos test failed: ${error.stack || error.message}`);
  process.exitCode = 1;
});
