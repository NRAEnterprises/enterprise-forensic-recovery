import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const rawArgs = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, value] = arg.replace(/^--/, '').split('=');
  return [key, value ?? true];
}));

const mode = String(rawArgs.mode ?? 'all');
const operations = Number(rawArgs.operations ?? 200);
const concurrency = Number(rawArgs.concurrency ?? 32);
const payloadBytes = Number(rawArgs['payload-bytes'] ?? 1024 * 1024);
const chunkBytes = Number(rawArgs['chunk-bytes'] ?? 64 * 1024);
const sampleMs = Number(rawArgs['sample-ms'] ?? 5);

const validModes = new Set(['concat-single', 'concat-dual', 'preallocated-single', 'preallocated-dual', 'all']);
if (!validModes.has(mode)) throw new RangeError(`--mode must be one of ${[...validModes].join(', ')}`);
if (!Number.isSafeInteger(operations) || operations < 1) throw new RangeError('--operations must be a positive integer');
if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError('--concurrency must be a positive integer');
if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 1) throw new RangeError('--payload-bytes must be a positive integer');
if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1) throw new RangeError('--chunk-bytes must be a positive integer');
if (!Number.isFinite(sampleMs) || sampleMs <= 0) throw new RangeError('--sample-ms must be positive');

const variants = ['concat-single', 'concat-dual', 'preallocated-single', 'preallocated-dual'];

function parseMode(value) {
  return {
    concat: value.startsWith('concat'),
    dualHash: value.endsWith('dual'),
  };
}

function createPayload() {
  const payload = Buffer.allocUnsafe(payloadBytes);
  for (let offset = 0; offset < payload.length; offset += 1) payload[offset] = (offset * 31 + 0x5a) & 0xff;
  return payload;
}

class ConcatSink {
  constructor() {
    this.bytes = Buffer.alloc(0);
  }

  write(chunk) {
    // Deliberately matches the profiled implementation, including the
    // Buffer.from() input copy before Buffer.concat().
    this.bytes = Buffer.concat([this.bytes, Buffer.from(chunk)]);
  }

  finish() {
    return this.bytes;
  }
}

class PreallocatedSink {
  constructor(size) {
    this.bytes = Buffer.allocUnsafe(size);
    this.offset = 0;
  }

  write(chunk) {
    if (this.offset + chunk.length > this.bytes.length) throw new RangeError('preallocated sink overflow');
    chunk.copy(this.bytes, this.offset);
    this.offset += chunk.length;
  }

  finish() {
    if (this.offset !== this.bytes.length) throw new Error('preallocated sink incomplete');
    return this.bytes;
  }
}

function digestPayload(buffer, dualHash) {
  const sha256 = crypto.createHash('sha256');
  const md5 = dualHash ? crypto.createHash('md5') : null;
  sha256.update(buffer);
  md5?.update(buffer);
  return { sha256: sha256.digest('hex'), md5: md5?.digest('hex') ?? null };
}

function expectedDigests(payload, dualHash) {
  return digestPayload(payload, dualHash);
}

async function runOne(payload, expected, { concat, dualHash }) {
  const sink = concat ? new ConcatSink() : new PreallocatedSink(payload.length);
  const sha256 = crypto.createHash('sha256');
  const md5 = dualHash ? crypto.createHash('md5') : null;

  for (let offset = 0; offset < payload.length; offset += chunkBytes) {
    const chunk = payload.subarray(offset, Math.min(offset + chunkBytes, payload.length));
    sink.write(chunk);
    sha256.update(chunk);
    md5?.update(chunk);
    // Interleave active downloads at chunk boundaries so the sampled memory
    // reflects concurrent in-flight sinks rather than one serial operation.
    await Promise.resolve();
  }

  const result = sink.finish();
  const digests = { sha256: sha256.digest('hex'), md5: md5?.digest('hex') ?? null };
  if (digests.sha256 !== expected.sha256 || digests.md5 !== expected.md5) throw new Error('digest verification failed');
  if (result.length !== payload.length) throw new Error('sink length verification failed');
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
}

async function runVariant(variant) {
  const payload = createPayload();
  const options = parseMode(variant);
  const expected = expectedDigests(payload, options.dualHash);
  const memorySamples = [];
  const latencies = [];
  let next = 0;
  let errors = 0;
  const cpuStart = process.cpuUsage();

  const sample = () => {
    const memory = process.memoryUsage();
    memorySamples.push({
      rss: memory.rss,
      heapUsed: memory.heapUsed,
      external: memory.external,
      arrayBuffers: memory.arrayBuffers,
    });
  };

  sample();
  const sampler = setInterval(sample, sampleMs);
  const started = performance.now();

  async function worker() {
    while (true) {
      const index = next;
      next += 1;
      if (index >= operations) return;
      const began = performance.now();
      try {
        await runOne(payload, expected, options);
      } catch {
        errors += 1;
      }
      latencies.push(performance.now() - began);
      // Yield so memory sampling and other workers can run between operations.
      await Promise.resolve();
    }
  }

  await Promise.all(Array.from({ length: Math.min(operations, concurrency) }, worker));
  const elapsedMs = performance.now() - started;
  clearInterval(sampler);
  sample();

  const cpu = process.cpuUsage(cpuStart);
  const peak = (key) => Math.max(...memorySamples.map((sampleValue) => sampleValue[key]));
  const cpuTotalMs = (cpu.user + cpu.system) / 1000;
  const values = [...latencies].sort((a, b) => a - b);

  return {
    variant,
    operations,
    concurrency: Math.min(operations, concurrency),
    payloadBytes,
    chunkBytes,
    chunksPerFile: Math.ceil(payloadBytes / chunkBytes),
    elapsedMs: Number(elapsedMs.toFixed(3)),
    throughputFilesPerSecond: Number((operations / (elapsedMs / 1000)).toFixed(2)),
    throughputMiBPerSecond: Number(((operations * payloadBytes / 1024 / 1024) / (elapsedMs / 1000)).toFixed(2)),
    errors,
    p50Ms: Number(percentile(values, 0.50).toFixed(3)),
    p95Ms: Number(percentile(values, 0.95).toFixed(3)),
    cpuUserMs: Number((cpu.user / 1000).toFixed(3)),
    cpuSystemMs: Number((cpu.system / 1000).toFixed(3)),
    cpuTotalMs: Number(cpuTotalMs.toFixed(3)),
    cpuPercentOfOneCore: Number(((cpuTotalMs / elapsedMs) * 100).toFixed(2)),
    peakRssMiB: Number((peak('rss') / 1024 / 1024).toFixed(2)),
    peakHeapUsedMiB: Number((peak('heapUsed') / 1024 / 1024).toFixed(2)),
    peakExternalMiB: Number((peak('external') / 1024 / 1024).toFixed(2)),
    peakArrayBuffersMiB: Number((peak('arrayBuffers') / 1024 / 1024).toFixed(2)),
  };
}

if (mode === 'all') {
  const results = [];
  for (const variant of variants) {
    const childArgs = process.argv.slice(2).filter((arg) => !arg.startsWith('--mode'));
    childArgs.push(`--mode=${variant}`);
    const child = spawnSync(process.execPath, [process.argv[1], ...childArgs], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.status !== 0) {
      process.stderr.write(child.stderr || child.stdout);
      process.exit(child.status || 1);
    }
    results.push(JSON.parse(child.stdout));
  }

  console.log(JSON.stringify({
    schema: 'recovery.sink-hashing-benchmark/v1',
    simulated: true,
    isolatedProcesses: true,
    generatedAt: new Date().toISOString(),
    configuration: { operations, concurrency, payloadBytes, chunkBytes, sampleMs },
    results,
  }, null, 2));
} else {
  console.log(JSON.stringify(await runVariant(mode), null, 2));
}
