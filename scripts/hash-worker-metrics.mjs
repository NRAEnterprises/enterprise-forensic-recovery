import { HashWorkerPool } from '../src/cloud/hash-workers.js';
import { HashWorkerMetricsServer } from '../src/cloud/metrics.js';

const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, value] = arg.replace(/^--/, '').split('=');
  return [key, value ?? true];
}));

const host = String(args.host ?? process.env.HASH_METRICS_HOST ?? '127.0.0.1');
const port = Number(args.port ?? process.env.HASH_METRICS_PORT ?? 9464);
const minWorkers = Number(args['min-workers'] ?? process.env.HASH_MIN_WORKERS ?? 1);
const maxWorkers = Number(args['max-workers'] ?? process.env.HASH_MAX_WORKERS ?? Math.min(8, 4));
const sampleMs = Number(args['sample-ms'] ?? process.env.HASH_METRICS_SAMPLE_MS ?? 1000);

const hashWorkers = new HashWorkerPool({ minWorkers, maxWorkers });
const metrics = new HashWorkerMetricsServer({ pool: hashWorkers, host, port, sampleIntervalMs: sampleMs });
const address = await metrics.start();

console.log(JSON.stringify({
  schema: 'recovery.hash-worker-metrics-server/v1',
  address,
  endpoints: {
    dashboard: `http://${host}:${address.port}/`,
    status: `http://${host}:${address.port}/status`,
    prometheus: `http://${host}:${address.port}/metrics`,
  },
}, null, 2));

async function shutdown() {
  await metrics.stop();
  await hashWorkers.close();
}

process.once('SIGINT', () => { shutdown().finally(() => process.exit(0)); });
process.once('SIGTERM', () => { shutdown().finally(() => process.exit(0)); });
