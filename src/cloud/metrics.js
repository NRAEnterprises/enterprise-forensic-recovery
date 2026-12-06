import http from 'node:http';

const METRICS_SCHEMA = 'recovery.cloud-hash-worker-metrics/v1';

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive safe integer`);
  return value;
}

function contentType(type) {
  return { 'content-type': type, 'cache-control': 'no-store' };
}

function escapeHelp(value) {
  return String(value).replaceAll('\\', '\\\\').replaceAll('\n', '\\n');
}

function prometheus(status) {
  const labels = `schema="${METRICS_SCHEMA}"`;
  const bool = (value) => value ? 1 : 0;
  const numberOrZero = (value) => Number.isFinite(value) ? value : 0;
  const lines = [
    '# HELP recovery_hash_worker_pool_workers Current number of hash workers.',
    '# TYPE recovery_hash_worker_pool_workers gauge',
    `recovery_hash_worker_pool_workers{${labels}} ${status.workerCount}`,
    '# HELP recovery_hash_worker_pool_min_workers Configured minimum worker count.',
    '# TYPE recovery_hash_worker_pool_min_workers gauge',
    `recovery_hash_worker_pool_min_workers{${labels}} ${status.minWorkers}`,
    '# HELP recovery_hash_worker_pool_max_workers Configured maximum worker count.',
    '# TYPE recovery_hash_worker_pool_max_workers gauge',
    `recovery_hash_worker_pool_max_workers{${labels}} ${status.maxWorkers}`,
    '# HELP recovery_hash_worker_pool_active_transfers Active ordered hash transfers.',
    '# TYPE recovery_hash_worker_pool_active_transfers gauge',
    `recovery_hash_worker_pool_active_transfers{${labels}} ${status.activeTransfers}`,
    '# HELP recovery_hash_worker_pool_load_ratio Normalized host load ratio, or -1 when unavailable.',
    '# TYPE recovery_hash_worker_pool_load_ratio gauge',
    `recovery_hash_worker_pool_load_ratio{${labels}} ${status.load === null ? -1 : status.load}`,
    '# HELP recovery_hash_worker_pool_autoscale Whether adaptive worker sizing is enabled.',
    '# TYPE recovery_hash_worker_pool_autoscale gauge',
    `recovery_hash_worker_pool_autoscale{${labels}} ${bool(status.autoscale)}`,
    '# HELP recovery_hash_worker_pool_autoscale_requests_total Total autoscaleNow requests, including coalesced requests.',
    '# TYPE recovery_hash_worker_pool_autoscale_requests_total counter',
    `recovery_hash_worker_pool_autoscale_requests_total{${labels}} ${numberOrZero(status.autoscaleRequestsTotal)}`,
    '# HELP recovery_hash_worker_pool_autoscale_operations_total Autoscale operations actually executed.',
    '# TYPE recovery_hash_worker_pool_autoscale_operations_total counter',
    `recovery_hash_worker_pool_autoscale_operations_total{${labels}} ${numberOrZero(status.autoscaleOperationsTotal)}`,
    '# HELP recovery_hash_worker_pool_autoscale_coalesced_requests_total Autoscale requests served by a coalesced refresh.',
    '# TYPE recovery_hash_worker_pool_autoscale_coalesced_requests_total counter',
    `recovery_hash_worker_pool_autoscale_coalesced_requests_total{${labels}} ${numberOrZero(status.autoscaleCoalescedRequestsTotal)}`,
    '# HELP recovery_hash_worker_pool_autoscale_in_flight Whether an autoscale operation is currently executing.',
    '# TYPE recovery_hash_worker_pool_autoscale_in_flight gauge',
    `recovery_hash_worker_pool_autoscale_in_flight{${labels}} ${bool(status.autoscaleInFlight)}`,
    '# HELP recovery_hash_worker_pool_autoscale_pending Whether a coalesced autoscale refresh is pending.',
    '# TYPE recovery_hash_worker_pool_autoscale_pending gauge',
    `recovery_hash_worker_pool_autoscale_pending{${labels}} ${bool(status.autoscalePending)}`,
    '# HELP recovery_hash_worker_pool_last_sample_timestamp_seconds Unix timestamp of the last status sample.',
    '# TYPE recovery_hash_worker_pool_last_sample_timestamp_seconds gauge',
    `recovery_hash_worker_pool_last_sample_timestamp_seconds{${labels}} ${status.observedAt / 1000}`,
  ];
  return `${lines.join('\n')}\n`;
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hash Worker Pool</title>
<style>
body{font:16px system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;color:#17202a;background:#f6f8fa}
main{background:white;border:1px solid #d0d7de;border-radius:8px;padding:1.5rem}
h1{margin-top:0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:1rem}
.card{border:1px solid #d8dee4;border-radius:6px;padding:1rem}.label{color:#57606a;font-size:.85rem}.value{font-size:1.8rem;font-weight:650;margin-top:.3rem}
pre{background:#f6f8fa;padding:1rem;overflow:auto;border-radius:6px}
</style>
</head>
<body><main><h1>Hash Worker Pool</h1><div id="cards" class="grid"></div><h2>Raw status</h2><pre id="raw">Loading...</pre></main>
<script>
const fields=[['workerCount','Workers'],['activeTransfers','Active transfers'],['minWorkers','Minimum workers'],['maxWorkers','Maximum workers'],['load','Load ratio'],['autoscale','Autoscaling']];
async function refresh(){const data=await fetch('/status',{cache:'no-store'}).then(r=>r.json());document.querySelector('#cards').innerHTML=fields.map(([k,l])=>'<div class="card"><div class="label">'+l+'</div><div class="value">'+(data[k]===null?'unavailable':data[k])+'</div></div>').join('');document.querySelector('#raw').textContent=JSON.stringify(data,null,2)}
refresh();setInterval(refresh,2000);
</script></body></html>`;

export class HashWorkerMetricsServer {
  constructor({ pool, host = '127.0.0.1', port = 9464, sampleIntervalMs = 1000, maxSamples = 120 } = {}) {
    if (!pool || typeof pool.scalingStatus !== 'function') throw new TypeError('metrics server requires a hash worker pool');
    if (typeof host !== 'string' || !host) throw new TypeError('host must be a non-empty string');
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('port must be between 0 and 65535');
    this.pool = pool;
    this.host = host;
    this.port = port;
    this.sampleIntervalMs = positiveInteger(sampleIntervalMs, 'sampleIntervalMs');
    this.maxSamples = positiveInteger(maxSamples, 'maxSamples');
    this.server = null;
    this.timer = null;
    this.samples = [];
    this.startedAt = null;
  }

  async start() {
    if (this.server) return this.address();
    this.server = http.createServer((request, response) => this.#handle(request, response));
    await new Promise((resolve, reject) => {
      const onError = (error) => { this.server.off('listening', onListening); reject(error); };
      const onListening = () => { this.server.off('error', onError); resolve(); };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.port, this.host);
    });
    this.startedAt = Date.now();
    this.#sample();
    this.timer = setInterval(() => this.#sample(), this.sampleIntervalMs);
    this.timer.unref?.();
    return this.address();
  }

  async stop() {
    if (!this.server) return;
    clearInterval(this.timer);
    this.timer = null;
    await new Promise((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve()));
    this.server = null;
  }

  address() {
    const address = this.server?.address();
    if (!address || typeof address === 'string') return address;
    return { host: this.host, port: address.port };
  }

  status() {
    const current = this.samples.at(-1) || this.#sample();
    return {
      schema: METRICS_SCHEMA,
      observedAt: current.observedAt,
      uptimeSeconds: this.startedAt ? (current.observedAt - this.startedAt) / 1000 : 0,
      ...current.status,
      history: this.samples,
    };
  }

  #sample() {
    const status = this.pool.scalingStatus();
    const sample = { observedAt: Date.now(), status };
    this.samples.push(sample);
    if (this.samples.length > this.maxSamples) this.samples.splice(0, this.samples.length - this.maxSamples);
    return sample;
  }

  #handle(request, response) {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' });
      response.end('Method Not Allowed\n');
      return;
    }
    if (url.pathname === '/metrics') {
      const current = this.#sample();
      response.writeHead(200, contentType('text/plain; version=0.0.4; charset=utf-8'));
      response.end(prometheus({ ...current.status, observedAt: current.observedAt }));
      return;
    }
    if (url.pathname === '/status') {
      response.writeHead(200, contentType('application/json; charset=utf-8'));
      response.end(JSON.stringify(this.status()));
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      response.writeHead(200, contentType('text/html; charset=utf-8'));
      response.end(DASHBOARD_HTML);
      return;
    }
    response.writeHead(404, contentType('text/plain; charset=utf-8'));
    response.end('Not Found\n');
  }
}

export { METRICS_SCHEMA, prometheus };
