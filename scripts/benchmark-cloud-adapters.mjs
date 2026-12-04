import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { GoogleDriveAdapter } from '../src/cloud/google-drive.js';
import { OneDriveAdapter } from '../src/cloud/onedrive.js';
import { providerErrorFromResponse } from '../src/cloud/provider.js';

const operations = Number(process.env.BENCH_OPERATIONS || 100);
const concurrency = Number(process.env.BENCH_CONCURRENCY || 20);
const latencyMs = Number(process.env.BENCH_LATENCY_MS || 4);
const payloadSize = Number(process.env.BENCH_PAYLOAD_BYTES || 256 * 1024);
const payload = Buffer.alloc(payloadSize, 0x5a);
const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
const md5 = crypto.createHash('md5').update(payload).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Store { async getSecret() { return { accessToken: 'benchmark-token', scopes: ['read-only'] }; } }
class Sink { constructor() { this.bytes = Buffer.alloc(0); this.committed = null; this.aborted = null; } async writeChunk(chunk) { this.bytes = Buffer.concat([this.bytes, Buffer.from(chunk)]); } async commit(result) { this.committed = result; } async abort(result) { this.aborted = result; } async readCommittedBytes(length) { return this.bytes.subarray(0, length); } }

class DropboxBenchmarkAdapter {
  constructor({ transport, credentialStore }) { this.transport = transport; this.credentialStore = credentialStore; }
  async downloadObject(reference, request, sink, options = {}) {
    const { maxRetries = 3, baseDelayMs = 0, maxDelayMs = 0, jitter = () => 0, sleep = async () => {} } = options;
    const secret = await this.credentialStore.getSecret(reference);
    const headers = { authorization: `Bearer ${secret.accessToken}` };
    const metadataUrl = `https://api.dropboxapi.com/2/files/get_metadata?path=${encodeURIComponent(`/benchmark/${request.objectId}.bin`)}`;
    const initial = await this.transport.request({ method: 'GET', url: metadataUrl, headers: { ...headers, accept: 'application/json' } });
    if (initial.status !== 200) throw providerErrorFromResponse({ provider: 'dropbox', status: initial.status, objectId: request.objectId });
    let transferred = 0; let retries = 0; let response; let localSha256 = null; let attempt = 0;
    const hash = crypto.createHash('sha256');
    try {
      while (true) {
        const contentHeaders = { ...headers, 'dropbox-api-arg': JSON.stringify({ path: `/benchmark/${request.objectId}.bin` }) };
        if (transferred) contentHeaders.range = `bytes=${transferred}-`;
        try {
          response = await this.transport.request({ method: 'POST', url: 'https://content.dropboxapi.com/2/files/download', headers: contentHeaders });
          if (response.status < 200 || response.status >= 300) throw providerErrorFromResponse({ provider: 'dropbox', status: response.status, objectId: request.objectId });
          if (transferred && response.status !== 206) throw providerErrorFromResponse({ provider: 'dropbox', status: 409, objectId: request.objectId });
          const body = Buffer.from(response.body); hash.update(body); await sink.writeChunk(body); transferred += body.length; break;
        } catch (error) {
          if (!error.retryable || attempt >= maxRetries) throw error;
          await sleep(Math.round(Math.min(maxDelayMs, baseDelayMs * (2 ** attempt)) * (0.5 + Math.max(0, Math.min(1, jitter()))))); retries += 1; attempt += 1;
        }
      }
      localSha256 = hash.digest('hex');
      if (transferred !== request.expectedSize || localSha256 !== sha256) throw new Error('Dropbox benchmark checksum mismatch');
      const final = await this.transport.request({ method: 'GET', url: metadataUrl, headers: { ...headers, accept: 'application/json' } });
      if (final.status !== 200) throw providerErrorFromResponse({ provider: 'dropbox', status: final.status, objectId: request.objectId });
      await sink.commit({ bytesTransferred: transferred, localSha256 });
      return { retries, rateLimitEvents: 0 };
    } catch (error) {
      await sink.abort({ checkpoint: { committedBytes: transferred, localSha256: localSha256 || hash.copy().digest('hex') }, error });
      throw error;
    }
  }
}

class SimulatedTransport {
  constructor(adapter, failFirst) { this.adapter = adapter; this.failFirst = failFirst; this.failed = new Set(); this.requests = 0; this.retryFailures = 0; }
  async request(request) {
    await sleep(latencyMs);
    this.requests += 1;
    const url = new URL(request.url);
    if (request.headers?.authorization !== 'Bearer benchmark-token') return { status: 401, json: {} };
    const dropboxPath = request.headers?.['dropbox-api-arg'] ? JSON.parse(request.headers['dropbox-api-arg']).path : '';
    const index = url.pathname.match(/(?:files|items)\/(item-\d+)/)?.[1] || dropboxPath.match(/(item-\d+)/)?.[1] || 'item-0';
    const objectId = index;
    if (this.adapter === 'google-drive') {
      if (url.pathname.endsWith('/files/' + objectId) && url.searchParams.get('alt') === 'media') return this.#content(request, objectId, 'google');
      if (url.pathname.endsWith('/files/' + objectId)) return { status: 200, json: { id: objectId, name: `${objectId}.bin`, size: payloadSize, headRevisionId: `rev-${objectId}`, md5Checksum: md5, file: { mimeType: 'application/octet-stream' } } };
    } else if (this.adapter === 'onedrive') {
      if (url.pathname.endsWith('/content')) return this.#content(request, objectId, 'onedrive');
      if (url.pathname.endsWith('/items/' + objectId)) return { status: 200, json: { id: objectId, name: `${objectId}.bin`, size: payloadSize, eTag: `etag-${objectId}`, file: { mimeType: 'application/octet-stream', hashes: { sha256Hash: sha256 } } } };
    } else {
      if (url.pathname.endsWith('/download')) return this.#content(request, objectId, 'dropbox');
      if (url.pathname.endsWith('/get_metadata')) return { status: 200, json: { id: objectId, name: `${objectId}.bin`, size: payloadSize } };
    }
    return { status: 404, json: {} };
  }
  #content(request, objectId, provider) {
    if (this.failFirst && !this.failed.has(objectId)) { this.failed.add(objectId); this.retryFailures += 1; return { status: 503, json: { error: 'simulated_transient_failure' } }; }
    const offset = Number(request.headers?.range?.match(/bytes=(\d+)-/)?.[1] || 0);
    return { status: offset ? 206 : 200, body: payload.subarray(offset), requestId: `${provider}-request-${objectId}` };
  }
}

function setup(provider, failFirst) {
  const transport = new SimulatedTransport(provider, failFirst);
  const common = { transport, credentialStore: new Store(), authorizationBroker: { refresh() {}, revoke() {} } };
  const adapter = provider === 'google-drive' ? new GoogleDriveAdapter(common) : provider === 'onedrive' ? new OneDriveAdapter(common) : new DropboxBenchmarkAdapter(common);
  return { adapter, transport };
}

async function runConcurrent(adapter, provider, failFirst) {
  const setupState = setup(provider, failFirst);
  const latencies = [];
  let next = 0;
  let errors = 0;
  const cpuStart = process.cpuUsage();
  const memorySamples = [];
  const sampleMemory = () => {
    const memory = process.memoryUsage();
    memorySamples.push({ rss: memory.rss, heapUsed: memory.heapUsed, external: memory.external, arrayBuffers: memory.arrayBuffers });
  };
  sampleMemory();
  const sampler = setInterval(sampleMemory, Number(process.env.BENCH_MEMORY_SAMPLE_MS || 5));
  const started = performance.now();
  async function worker() {
    while (true) {
      const index = next++;
      if (index >= operations) return;
      const sink = new Sink();
      const objectId = `item-${index}`;
      const began = performance.now();
      try {
        const request = { objectId, destination: `benchmark/${provider}/${objectId}.bin`, expectedSize: payloadSize, authorizationRecordId: 'benchmark-auth', providerChecksum: provider === 'google-drive' ? { algorithm: 'md5', value: md5 } : { algorithm: 'sha256', value: sha256 } };
        const result = await setupState.adapter.downloadObject({ schema: 'recovery.cloud-credential-ref/v1', provider, accountId: 'benchmark', handleId: `benchmark:${provider}` }, request, sink, { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 0, jitter: () => 0, sleep: async () => {} });
        latencies.push({ ms: performance.now() - began, retries: result.retries, rateLimitEvents: result.rateLimitEvents });
      } catch { errors += 1; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, operations) }, worker));
  const elapsedMs = performance.now() - started;
  clearInterval(sampler);
  sampleMemory();
  const cpu = process.cpuUsage(cpuStart);
  const peak = (key) => Math.max(...memorySamples.map((sample) => sample[key]));
  const values = latencies.map((entry) => entry.ms).sort((a, b) => a - b);
  const percentile = (fraction) => values[Math.min(values.length - 1, Math.floor(values.length * fraction))] || 0;
  return { provider, scenario: failFirst ? 'transient-failure-recovery' : 'baseline', operations, concurrency: Math.min(concurrency, operations), simulatedLatencyMs: latencyMs, payloadBytes: payloadSize, elapsedMs, throughputPerSecond: operations / (elapsedMs / 1000), errors, transportRequests: setupState.transport.requests, injectedFailures: setupState.transport.retryFailures, retryOperations: latencies.filter((entry) => entry.retries > 0).length, totalRetries: latencies.reduce((sum, entry) => sum + entry.retries, 0), p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99), maxMs: values.at(-1) || 0, cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000, cpuTotalMs: (cpu.user + cpu.system) / 1000, cpuPercentOfOneCore: ((cpu.user + cpu.system) / 1000 / elapsedMs) * 100, peakRssMiB: peak('rss') / 1024 / 1024, peakHeapUsedMiB: peak('heapUsed') / 1024 / 1024, peakExternalMiB: peak('external') / 1024 / 1024, peakArrayBuffersMiB: peak('arrayBuffers') / 1024 / 1024 };
}

const providers = process.env.BENCH_PROVIDER ? [process.env.BENCH_PROVIDER] : ['google-drive', 'onedrive', 'dropbox'];
const scenarios = process.env.BENCH_SCENARIO === 'baseline' ? [false] : process.env.BENCH_SCENARIO === 'transient-failure-recovery' ? [true] : [false, true];
const results = [];
for (const provider of providers) {
  for (const failFirst of scenarios) results.push(await runConcurrent(null, provider, failFirst));
}
console.log(JSON.stringify({ schema: 'recovery.cloud-adapter-benchmark/v1', simulated: true, generatedAt: new Date().toISOString(), results }, null, 2));
