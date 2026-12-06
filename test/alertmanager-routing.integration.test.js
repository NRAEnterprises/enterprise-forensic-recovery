import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildWebhook, makeAlert, routeAlert } from '../scripts/test-alertmanager-routing.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTING_FILE = path.resolve(HERE, '../monitoring/alertmanager/routing-rules.json');

async function readJson(request) {
  let body = '';
  for await (const chunk of request) body += chunk;
  return JSON.parse(body);
}

function createMockReceiver(name, pathName) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== pathName) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    try {
      const payload = await readJson(request);
      requests.push({
        method: request.method,
        path: request.url,
        contentType: request.headers['content-type'],
        payload,
      });
      response.writeHead(202, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ accepted: true, receiver: name }));
    } catch (error) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  return { name, pathName, requests, server };
}

async function startReceiver(receiver) {
  await new Promise((resolve, reject) => {
    receiver.server.once('error', reject);
    receiver.server.listen(0, '127.0.0.1', resolve);
  });
  const address = receiver.server.address();
  receiver.url = `http://127.0.0.1:${address.port}${receiver.pathName}`;
  return receiver;
}

async function stopReceiver(receiver) {
  if (!receiver?.server.listening) return;
  await new Promise((resolve, reject) => receiver.server.close((error) => error ? reject(error) : resolve()));
}

async function postJson(url, payload) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const responseBody = await response.json();
  assert.equal(response.status, 202);
  return responseBody;
}

function slackPayload(webhook) {
  const names = webhook.alerts.map((alert) => alert.labels.alertname).join(', ');
  const severity = webhook.alerts[0].labels.severity;
  return {
    text: `[${severity}] ${webhook.status}: ${names}`,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*${webhook.status.toUpperCase()}* ${names}\\nSeverity: ${severity}`,
        },
      },
    ],
    alertmanager: {
      groupKey: webhook.groupKey,
      status: webhook.status,
      alerts: webhook.alerts,
    },
  };
}

function pagerDutyPayload(webhook) {
  const alert = webhook.alerts[0];
  return {
    routing_key: 'mock-pagerduty-routing-key',
    event_action: webhook.status === 'resolved' ? 'resolve' : 'trigger',
    dedup_key: alert.fingerprint,
    payload: {
      summary: webhook.commonAnnotations.summary,
      source: alert.labels.instance,
      severity: alert.labels.severity,
      custom_details: {
        alertmanager_group_key: webhook.groupKey,
        alertname: alert.labels.alertname,
        component: alert.labels.component,
      },
    },
  };
}

describe('Alertmanager notification routing integration', () => {
  let routing;
  let slack;
  let pagerDuty;

  before(async () => {
    routing = JSON.parse(await fs.readFile(ROUTING_FILE, 'utf8'));
    slack = await startReceiver(createMockReceiver('slack-mock', '/services/mock-slack-webhook'));
    pagerDuty = await startReceiver(createMockReceiver('pagerduty-mock', '/v2/enqueue'));
  });

  after(async () => {
    await Promise.all([stopReceiver(slack), stopReceiver(pagerDuty)]);
  });

  test('critical firing alert reaches the PagerDuty Events API mock', async () => {
    const webhook = buildWebhook([makeAlert('HashWorkerPoolLoadCritical')], routing);
    const route = routeAlert(webhook.alerts[0], routing);
    assert.equal(route.receiver, 'hash-worker-critical');

    await postJson(pagerDuty.url, pagerDutyPayload(webhook));
    assert.equal(pagerDuty.requests.length, 1);
    const request = pagerDuty.requests[0];
    assert.equal(request.method, 'POST');
    assert.match(request.contentType, /^application\/json/);
    assert.equal(request.payload.event_action, 'trigger');
    assert.equal(request.payload.routing_key, 'mock-pagerduty-routing-key');
    assert.equal(request.payload.payload.severity, 'critical');
    assert.equal(request.payload.payload.custom_details.alertname, 'HashWorkerPoolLoadCritical');
  });

  test('resolved critical alert sends a PagerDuty resolve event with the same dedup key', async () => {
    const firing = buildWebhook([makeAlert('HashWorkerPoolTransferPressureCritical')], routing);
    const resolved = buildWebhook([makeAlert('HashWorkerPoolTransferPressureCritical', { status: 'resolved' })], routing);
    const firingEvent = pagerDutyPayload(firing);
    const resolvedEvent = pagerDutyPayload(resolved);

    assert.equal(routeAlert(resolved.alerts[0], routing).receiver, 'hash-worker-resolved');
    assert.equal(firingEvent.dedup_key, resolvedEvent.dedup_key);
    assert.equal(resolvedEvent.event_action, 'resolve');

    await postJson(pagerDuty.url, resolvedEvent);
    assert.equal(pagerDuty.requests.length, 2);
    assert.equal(pagerDuty.requests[1].payload.event_action, 'resolve');
    assert.equal(pagerDuty.requests[1].payload.dedup_key, firingEvent.dedup_key);
  });

  test('warning alert reaches the Slack incoming-webhook mock', async () => {
    const webhook = buildWebhook([makeAlert('HashWorkerPoolLoadHigh')], routing);
    assert.equal(routeAlert(webhook.alerts[0], routing).receiver, 'hash-worker-warning');

    const notification = slackPayload(webhook);
    await postJson(slack.url, notification);
    assert.equal(slack.requests.length, 1);
    const request = slack.requests[0];
    assert.match(request.contentType, /^application\/json/);
    assert.match(request.payload.text, /HashWorkerPoolLoadHigh/);
    assert.equal(request.payload.alertmanager.status, 'firing');
    assert.equal(request.payload.blocks[0].type, 'section');
  });

  test('informational fixed-mode pressure alert routes to Slack', async () => {
    const webhook = buildWebhook([makeAlert('HashWorkerPoolAutoscalingDisabledUnderPressure')], routing);
    assert.equal(routeAlert(webhook.alerts[0], routing).receiver, 'hash-worker-info');

    await postJson(slack.url, slackPayload(webhook));
    assert.equal(slack.requests.length, 2);
    assert.match(slack.requests[1].payload.text, /HashWorkerPoolAutoscalingDisabledUnderPressure/);
    assert.match(slack.requests[1].payload.text, /info/);
  });

  test('same-severity alerts are delivered as one grouped Slack notification', async () => {
    const first = makeAlert('HashWorkerPoolLoadHigh', { instance: 'worker-a.local:9465' });
    const second = makeAlert('HashWorkerPoolLoadHigh', { instance: 'worker-b.local:9465' });
    const webhook = buildWebhook([first, second], routing);
    assert.equal(webhook.alerts.length, 2);
    assert.equal(webhook.receiver, 'hash-worker-warning');

    await postJson(slack.url, slackPayload(webhook));
    assert.equal(slack.requests.length, 3);
    assert.equal(slack.requests[2].payload.alertmanager.alerts.length, 2);
  });
});
