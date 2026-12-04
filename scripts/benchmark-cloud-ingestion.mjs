import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { OAuthAuthorizationBroker } from '../src/cloud/oauth.js';
import { ProviderAdapter, validateProviderPage } from '../src/cloud/provider.js';

const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, value] = arg.replace(/^--/, '').split('=');
  return [key, value ?? true];
}));
const operations = Number(args.operations ?? 5000);
const concurrency = Number(args.concurrency ?? 128);
const latencyMs = Number(args.latency ?? 1);
if (!Number.isSafeInteger(operations) || operations < 1) throw new RangeError('--operations must be a positive integer');
if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError('--concurrency must be a positive integer');
if (!Number.isFinite(latencyMs) || latencyMs < 0) throw new RangeError('--latency must be a non-negative number');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class MemoryCredentialStore {
  constructor() { this.records = new Map(); }
  async putCredential({ provider, accountId, metadata, secret }) {
    const ref = { schema: 'recovery.cloud-credential-ref/v1', provider, accountId, handleId: `benchmark:${provider}:${accountId}` };
    this.records.set(ref.handleId, { metadata, secret });
    return ref;
  }
  async getSecret(ref) { return this.records.get(ref.handleId)?.secret; }
  async delete(ref) { this.records.delete(ref.handleId); }
}

class BenchmarkTransport {
  constructor(delay) { this.delay = delay; this.requests = 0; }
  async request(request) {
    await sleep(this.delay);
    this.requests += 1;
    if (request.url.endsWith('/oauth/token')) return { status: 200, json: { access_token: 'benchmark-access-token', refresh_token: 'benchmark-refresh-token', account_id: 'benchmark-account', scope: 'files.readonly' } };
    if (request.headers?.authorization !== 'Bearer benchmark-access-token') return { status: 401, json: { error: 'invalid_token' } };
    if (request.url.includes('/files/')) return { status: 200, json: { provider: 'benchmark-provider', objectId: request.url.split('/files/')[1], name: 'evidence.bin', size: 1024 } };
    return { status: 200, json: { items: [{ provider: 'benchmark-provider', objectId: 'file-1', name: 'evidence.bin', size: 1024 }], nextCursor: null } };
  }
}

class BenchmarkAdapter extends ProviderAdapter {
  constructor(options) {
    super({ ...options, providerId: 'benchmark-provider', capabilities: { listSources: true, objectMetadata: true, versions: true, resumableDownloads: true, providerChecksums: ['sha256'], exports: [] } });
  }
  async #headers(reference) {
    const { credentialStore } = this.requireAuthorization();
    const secret = await credentialStore.getSecret(reference);
    return { authorization: `Bearer ${secret.accessToken}` };
  }
  async listSources(reference) {
    const response = await this.requireTransport().request({ method: 'GET', url: 'https://benchmark.example/files', headers: await this.#headers(reference) });
    return validateProviderPage(response.json);
  }
  async getObject(reference, objectId) {
    const response = await this.requireTransport().request({ method: 'GET', url: `https://benchmark.example/files/${objectId}`, headers: await this.#headers(reference) });
    return response.json;
  }
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}

async function runConcurrent(total, limit, operation) {
  const latencies = [];
  let next = 0;
  let errors = 0;
  async function worker() {
    while (true) {
      const index = next;
      next += 1;
      if (index >= total) return;
      const started = performance.now();
      try { await operation(index); } catch { errors += 1; }
      latencies.push(performance.now() - started);
    }
  }
  await Promise.all(Array.from({ length: Math.min(total, limit) }, worker));
  return { latencies, errors };
}

const transport = new BenchmarkTransport(latencyMs);
const credentialStore = new MemoryCredentialStore();
const broker = new OAuthAuthorizationBroker({ provider: 'benchmark-provider', clientId: 'benchmark-client', authorizeEndpoint: 'https://benchmark.example/authorize', tokenEndpoint: 'https://benchmark.example/oauth/token', redirectUri: 'http://127.0.0.1/callback', transport, credentialStore, randomBytes: (size) => Buffer.alloc(size, 3) });
const adapter = new BenchmarkAdapter({ transport, credentialStore, authorizationBroker: broker });

const authStart = performance.now();
const session = broker.begin({ requestedScopes: ['files.readonly'], operatorId: 'benchmark' });
const state = new URL(session.authorizationUrl).searchParams.get('state');
const authorization = await broker.complete(session.sessionId, { code: 'benchmark-code', state });
const authMs = performance.now() - authStart;

const benchmarkStart = performance.now();
const result = await runConcurrent(operations, concurrency, (index) => index % 2 === 0
  ? adapter.listSources(authorization.credential)
  : adapter.getObject(authorization.credential, `file-${index}`));
const elapsedMs = performance.now() - benchmarkStart;
const throughput = (operations / elapsedMs) * 1000;

const output = {
  schema: 'recovery.cloud-ingestion-benchmark/v1',
  simulated: true,
  operations,
  concurrency: Math.min(operations, concurrency),
  simulatedLatencyMs: latencyMs,
  authorizationMs: Number(authMs.toFixed(3)),
  elapsedMs: Number(elapsedMs.toFixed(3)),
  throughputPerSecond: Number(throughput.toFixed(2)),
  errors: result.errors,
  requestCount: transport.requests,
  latencyMs: {
    p50: Number(percentile(result.latencies, 0.50).toFixed(3)),
    p95: Number(percentile(result.latencies, 0.95).toFixed(3)),
    p99: Number(percentile(result.latencies, 0.99).toFixed(3)),
    max: Number(Math.max(...result.latencies).toFixed(3)),
  },
};
console.log(JSON.stringify(output, null, 2));
if (result.errors > 0) process.exitCode = 1;
