#!/usr/bin/env node

import http from 'node:http';

const port = Number(process.env.PORT || 9464);
const schema = 'recovery.cloud-hash-worker-metrics/v1';
const state = {
  profile: process.env.PROFILE || 'normal',
  notifications: [],
};
const startedAt = Date.now();

const profiles = {
  normal: { workers: 2, minWorkers: 1, maxWorkers: 4, activeTransfers: 0, load: 0.2, autoscale: 1, autoscaleRequests: 0, autoscaleOperations: 0, autoscaleCoalesced: 0, autoscaleInFlight: 0, autoscalePending: 0 },
  high: { workers: 1, minWorkers: 1, maxWorkers: 4, activeTransfers: 12, load: 0.95, autoscale: 1, autoscaleRequests: 12, autoscaleOperations: 2, autoscaleCoalesced: 10, autoscaleInFlight: 0, autoscalePending: 0 },
  unavailable: { workers: 1, minWorkers: 1, maxWorkers: 4, activeTransfers: 0, load: -1, autoscale: 1, autoscaleRequests: 1, autoscaleOperations: 1, autoscaleCoalesced: 0, autoscaleInFlight: 0, autoscalePending: 0 },
  fixed: { workers: 2, minWorkers: 2, maxWorkers: 2, activeTransfers: 6, load: 0.95, autoscale: 0, autoscaleRequests: 0, autoscaleOperations: 0, autoscaleCoalesced: 0, autoscaleInFlight: 0, autoscalePending: 0 },
};

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function metrics() {
  const current = profiles[state.profile] || profiles.normal;
  const labels = `schema="${schema}"`;
  const timestamp = Date.now() / 1000;
  return [
    '# HELP recovery_hash_worker_pool_workers Current number of hash workers.',
    '# TYPE recovery_hash_worker_pool_workers gauge',
    `recovery_hash_worker_pool_workers{${labels}} ${current.workers}`,
    '# HELP recovery_hash_worker_pool_min_workers Configured minimum worker count.',
    '# TYPE recovery_hash_worker_pool_min_workers gauge',
    `recovery_hash_worker_pool_min_workers{${labels}} ${current.minWorkers}`,
    '# HELP recovery_hash_worker_pool_max_workers Configured maximum worker count.',
    '# TYPE recovery_hash_worker_pool_max_workers gauge',
    `recovery_hash_worker_pool_max_workers{${labels}} ${current.maxWorkers}`,
    '# HELP recovery_hash_worker_pool_active_transfers Active ordered hash transfers.',
    '# TYPE recovery_hash_worker_pool_active_transfers gauge',
    `recovery_hash_worker_pool_active_transfers{${labels}} ${current.activeTransfers}`,
    '# HELP recovery_hash_worker_pool_load_ratio Normalized host load ratio, or -1 when unavailable.',
    '# TYPE recovery_hash_worker_pool_load_ratio gauge',
    `recovery_hash_worker_pool_load_ratio{${labels}} ${current.load}`,
    '# HELP recovery_hash_worker_pool_autoscale Whether adaptive worker sizing is enabled.',
    '# TYPE recovery_hash_worker_pool_autoscale gauge',
    `recovery_hash_worker_pool_autoscale{${labels}} ${current.autoscale}`,
    '# HELP recovery_hash_worker_pool_autoscale_requests_total Total autoscaleNow requests, including coalesced requests.',
    '# TYPE recovery_hash_worker_pool_autoscale_requests_total counter',
    `recovery_hash_worker_pool_autoscale_requests_total{${labels}} ${current.autoscaleRequests}`,
    '# HELP recovery_hash_worker_pool_autoscale_operations_total Autoscale operations actually executed.',
    '# TYPE recovery_hash_worker_pool_autoscale_operations_total counter',
    `recovery_hash_worker_pool_autoscale_operations_total{${labels}} ${current.autoscaleOperations}`,
    '# HELP recovery_hash_worker_pool_autoscale_coalesced_requests_total Autoscale requests served by a coalesced refresh.',
    '# TYPE recovery_hash_worker_pool_autoscale_coalesced_requests_total counter',
    `recovery_hash_worker_pool_autoscale_coalesced_requests_total{${labels}} ${current.autoscaleCoalesced}`,
    '# HELP recovery_hash_worker_pool_autoscale_in_flight Whether an autoscale operation is currently executing.',
    '# TYPE recovery_hash_worker_pool_autoscale_in_flight gauge',
    `recovery_hash_worker_pool_autoscale_in_flight{${labels}} ${current.autoscaleInFlight}`,
    '# HELP recovery_hash_worker_pool_autoscale_pending Whether a coalesced autoscale refresh is pending.',
    '# TYPE recovery_hash_worker_pool_autoscale_pending gauge',
    `recovery_hash_worker_pool_autoscale_pending{${labels}} ${current.autoscalePending}`,
    '# HELP recovery_hash_worker_pool_last_sample_timestamp_seconds Unix timestamp of the last status sample.',
    '# TYPE recovery_hash_worker_pool_last_sample_timestamp_seconds gauge',
    `recovery_hash_worker_pool_last_sample_timestamp_seconds{${labels}} ${timestamp}`,
    '',
  ].join('\n');
}

function status() {
  const current = profiles[state.profile] || profiles.normal;
  return {
    schema: 'recovery.cloud-hash-worker-pool/v2',
    observedAt: Date.now(),
    uptimeSeconds: (Date.now() - startedAt) / 1000,
    workerCount: current.workers,
    minWorkers: current.minWorkers,
    maxWorkers: current.maxWorkers,
    activeTransfers: current.activeTransfers,
    load: current.load < 0 ? null : current.load,
    autoscale: Boolean(current.autoscale),
    autoscaleInFlight: Boolean(current.autoscaleInFlight),
    autoscalePending: Boolean(current.autoscalePending),
  };
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) body += chunk;
  return JSON.parse(body || '{}');
}

const server = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/metrics') {
    response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    response.end(metrics());
    return;
  }
  if (request.method === 'GET' && request.url === '/health') {
    json(response, 200, { ok: true, profile: state.profile });
    return;
  }
  if (request.method === 'GET' && request.url === '/status') {
    json(response, 200, status());
    return;
  }
  if (request.method === 'GET' && request.url === '/state') {
    json(response, 200, { profile: state.profile, notifications: state.notifications });
    return;
  }
  if (request.method === 'GET' && request.url === '/notifications') {
    json(response, 200, state.notifications);
    return;
  }
  if (request.method === 'POST' && request.url === '/control') {
    try {
      const body = await readJson(request);
      if (!Object.hasOwn(profiles, body.profile)) return json(response, 400, { error: `unknown profile: ${body.profile}` });
      state.profile = body.profile;
      json(response, 200, { profile: state.profile });
    } catch (error) {
      json(response, 400, { error: error.message });
    }
    return;
  }
  if (request.method === 'POST' && request.url === '/alertmanager') {
    try {
      const payload = await readJson(request);
      state.notifications.push({ receivedAt: new Date().toISOString(), payload });
      json(response, 200, { status: 'accepted' });
    } catch (error) {
      json(response, 400, { error: error.message });
    }
    return;
  }
  json(response, 404, { error: 'not found' });
});

server.listen(port, '0.0.0.0', () => {
  console.log(`prometheus alert fixture listening on ${port}`);
});
