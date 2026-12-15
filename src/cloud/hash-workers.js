import os from 'node:os';
import { execFile, fork } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { POOL_SCHEMA } from './buffer-pool.js';

const HASH_POOL_SCHEMA = 'recovery.cloud-hash-worker-pool/v2';
const workerUrl = new URL('./hash-worker.js', import.meta.url);
const loadProviderChildUrl = new URL('./load-provider-child.js', import.meta.url);
const availableCores = () => Math.max(1, os.availableParallelism?.() || 2);
const CHILD_EXIT_WAIT_MS = 250;
const WINDOWS_TASKKILL_TIMEOUT_MS = 1000;
const WINDOWS_POST_KILL_WAIT_MS = 2000;

function waitForChildExit(child, timeoutMs = CHILD_EXIT_WAIT_MS) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let timer;
    const done = () => {
      clearTimeout(timer);
      child.off('exit', done);
      child.off('close', done);
      resolve();
    };
    timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    child.once('exit', done);
    child.once('close', done);
  });
}

function runWindowsTaskkill(pid) {
  if (process.platform !== 'win32' || !pid) return Promise.resolve();
  return new Promise((resolve) => {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: WINDOWS_TASKKILL_TIMEOUT_MS }, () => resolve());
  });
}

async function stopChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    await runWindowsTaskkill(child.pid);
    await waitForChildExit(child, WINDOWS_POST_KILL_WAIT_MS);
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch { /* the child exited during teardown */ }
      await waitForChildExit(child, WINDOWS_POST_KILL_WAIT_MS);
    }
  } else {
    try { child.kill('SIGKILL'); } catch { /* the child exited during teardown */ }
  }
  await waitForChildExit(child);
}

async function disconnectChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (child.connected) {
    try { child.disconnect(); } catch { /* the IPC channel closed during teardown */ }
  }
  await waitForChildExit(child);
  if (child.exitCode === null && child.signalCode === null) await stopChildProcess(child);
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive safe integer`);
  return value;
}

function boundedNumber(value, name) {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new TypeError(`${name} must be between 0 and 1`);
  return value;
}

class LoadProviderTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`load provider timed out after ${timeoutMs}ms`);
    this.name = 'LoadProviderTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

function defaultLoadProvider() {
  const load = os.loadavg?.()[0];
  return Number.isFinite(load) ? Math.max(0, Math.min(1, load / availableCores())) : null;
}

export class HashWorkerPool {
  constructor(options = {}) {
    const fixedWorkers = options.workers !== undefined;
    const minimum = options.minWorkers ?? (fixedWorkers ? options.workers : 1);
    const maximum = options.maxWorkers ?? (fixedWorkers ? options.workers : Math.min(availableCores(), 8));
    this.minWorkers = positiveInteger(minimum, 'minWorkers');
    this.maxWorkers = positiveInteger(maximum, 'maxWorkers');
    if (this.minWorkers > this.maxWorkers) throw new RangeError('minWorkers cannot exceed maxWorkers');
    if (fixedWorkers && options.workers !== this.minWorkers) throw new RangeError('workers must equal minWorkers when fixed mode is used');

    this.schema = HASH_POOL_SCHEMA;
    this.autoscale = options.autoscale ?? !fixedWorkers;
    this.scaleIntervalMs = options.scaleIntervalMs ?? 1000;
    this.loadProviderTimeoutMs = options.loadProviderTimeoutMs ?? 1000;
    this.transfersPerWorker = options.transfersPerWorker ?? 2;
    this.scaleUpLoad = options.scaleUpLoad ?? 0.65;
    this.scaleDownLoad = options.scaleDownLoad ?? 0.85;
    this.loadProvider = options.loadProvider || defaultLoadProvider;
    this.loadProviderProcess = options.loadProviderProcess || null;
    if (this.loadProviderProcess) {
      if (options.loadProvider) throw new TypeError('loadProvider and loadProviderProcess are mutually exclusive');
      if (typeof this.loadProviderProcess.modulePath !== 'string' || !this.loadProviderProcess.modulePath) {
        throw new TypeError('loadProviderProcess.modulePath must be a non-empty string');
      }
      if (this.loadProviderProcess.exportName !== undefined && (typeof this.loadProviderProcess.exportName !== 'string' || !this.loadProviderProcess.exportName)) {
        throw new TypeError('loadProviderProcess.exportName must be a non-empty string');
      }
      const moduleSpecifier = this.loadProviderProcess.modulePath.startsWith('file:')
        ? this.loadProviderProcess.modulePath
        : pathToFileURL(this.loadProviderProcess.modulePath).href;
      const exportName = this.loadProviderProcess.exportName || 'default';
      const context = this.loadProviderProcess.context;
      this.loadProvider = ({ signal } = {}) => this.#readIsolatedLoad(moduleSpecifier, exportName, context, signal);
    }
    this.workers = [];
    this.transfers = new Map();
    this.nextWorker = 0;
    this.closed = false;
    this.closing = false;
    this.closePromise = null;
    this.scaleTimer = null;
    this.lastLoad = null;
    this.autoscaleInFlight = null;
    this.autoscalePending = null;
    this.autoscaleRequestsTotal = 0;
    this.autoscaleOperationsTotal = 0;
    this.autoscaleCoalescedRequestsTotal = 0;
    this.isolatedCleanup = new Set();

    positiveInteger(this.scaleIntervalMs, 'scaleIntervalMs');
    positiveInteger(this.loadProviderTimeoutMs, 'loadProviderTimeoutMs');
    positiveInteger(this.transfersPerWorker, 'transfersPerWorker');
    boundedNumber(this.scaleUpLoad, 'scaleUpLoad');
    boundedNumber(this.scaleDownLoad, 'scaleDownLoad');
    if (this.scaleUpLoad > this.scaleDownLoad) throw new RangeError('scaleUpLoad cannot exceed scaleDownLoad');

    for (let index = 0; index < this.minWorkers; index += 1) this.#addWorker();
    if (this.autoscale) {
      this.scaleTimer = setInterval(() => { this.autoscaleNow().catch(() => {}); }, this.scaleIntervalMs);
      this.scaleTimer.unref?.();
    }
  }

  schema;
  minWorkers;
  maxWorkers;
  autoscale;
  scaleIntervalMs;
  loadProviderTimeoutMs;
  transfersPerWorker;
  scaleUpLoad;
  scaleDownLoad;
  loadProvider;
  loadProviderProcess;
  workers;
  transfers;
  nextWorker;
  closed;
  closing;
  closePromise;
  scaleTimer;
  lastLoad;
  autoscaleInFlight;
  autoscalePending;
  autoscaleRequestsTotal;
  autoscaleOperationsTotal;
  autoscaleCoalescedRequestsTotal;
  isolatedCleanup;

  get workerCount() {
    return this.workers.length;
  }

  get activeTransfers() {
    return this.transfers.size;
  }

  async begin(transferId, { dualHash = false } = {}) {
    this.#assertOpen();
    this.#assertTransferId(transferId);
    if (this.transfers.has(transferId)) throw new Error(`hash transfer already exists: ${transferId}`);
    const workerState = this.#selectWorker();
    const ready = this.#request(workerState, { type: 'begin', transferId, dualHash });
    const transfer = { workerState, sequence: 0, pending: new Map(), ready, finishResolve: null, finishReject: null, snapshotResolve: null, snapshotReject: null };
    this.transfers.set(transferId, transfer);
    workerState.transferIds.add(transferId);
    await ready;
    await this.autoscaleNow();
  }

  async updateLease({ transferId, bufferPool, lease, length = lease?.byteLength } = {}) {
    this.#assertOpen();
    if (!bufferPool || typeof bufferPool.transfer !== 'function' || typeof bufferPool.returnFromWorker !== 'function') throw new TypeError('updateLease requires a transferable buffer pool');
    if (bufferPool.schema !== POOL_SCHEMA) throw new TypeError('updateLease received an incompatible buffer pool');
    const transfer = this.#getTransfer(transferId);
    await transfer.ready;
    if (!Number.isSafeInteger(length) || length < 0 || length > bufferPool.slotBytes) throw new RangeError('hash transfer length exceeds pool slot');

    const sequence = transfer.sequence++;
    const moved = bufferPool.transfer(lease, { length });
    const promise = new Promise((resolve, reject) => {
      transfer.pending.set(sequence, { resolve, reject, bufferPool, promise: null });
      try {
        transfer.workerState.worker.postMessage({ type: 'chunk', transferId, sequence, slotId: moved.message.slotId, generation: moved.message.generation, byteLength: moved.message.byteLength, arrayBuffer: moved.message.arrayBuffer }, moved.transferList);
      } catch (error) {
        transfer.pending.delete(sequence);
        reject(error);
      }
    });
    transfer.pending.get(sequence).promise = promise;
    return promise;
  }

  async finish(transferId) {
    this.#assertOpen();
    const transfer = this.#getTransfer(transferId);
    await transfer.ready;
    if (transfer.pending.size) await Promise.all([...transfer.pending.values()].map(({ promise }) => promise).filter(Boolean));
    const result = await new Promise((resolve, reject) => {
      transfer.finishResolve = resolve;
      transfer.finishReject = reject;
      try { transfer.workerState.worker.postMessage({ type: 'finish', transferId }); } catch (error) { reject(error); }
    });
    this.#removeTransfer(transferId, transfer);
    await this.autoscaleNow();
    return result;
  }

  async snapshot(transferId) {
    this.#assertOpen();
    const transfer = this.#getTransfer(transferId);
    await transfer.ready;
    if (transfer.pending.size) await Promise.all([...transfer.pending.values()].map(({ promise }) => promise).filter(Boolean));
    return new Promise((resolve, reject) => {
      transfer.snapshotResolve = resolve;
      transfer.snapshotReject = reject;
      try { transfer.workerState.worker.postMessage({ type: 'snapshot', transferId }); } catch (error) { reject(error); }
    });
  }

  async abort(transferId) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) return;
    const pending = [...transfer.pending.values()].map(({ promise }) => promise).filter(Boolean);
    await Promise.allSettled(pending);
    try { transfer.workerState.worker.postMessage({ type: 'abort', transferId }); } catch { /* worker is already stopping */ }
    this.#removeTransfer(transferId, transfer);
    await this.autoscaleNow();
  }

  async autoscaleNow() {
    this.#assertOpen();
    this.autoscaleRequestsTotal += 1;
    if (this.autoscaleInFlight) {
      // Load shedding: callers arriving during an active sample share one
      // pending refresh rather than extending an unbounded promise queue.
      this.autoscaleCoalescedRequestsTotal += 1;
      if (!this.autoscalePending) {
        let resolve;
        let reject;
        const promise = new Promise((resolvePromise, rejectPromise) => {
          resolve = resolvePromise;
          reject = rejectPromise;
        });
        this.autoscalePending = { promise, resolve, reject };
      }
      return this.autoscalePending.promise;
    }
    return this.#startAutoscale();
  }

  #startAutoscale() {
    this.autoscaleOperationsTotal += 1;
    const operation = this.#runAutoscale();
    this.autoscaleInFlight = operation;
    operation.then(
      (result) => this.#finishAutoscale(operation, null, result),
      (error) => this.#finishAutoscale(operation, error),
    );
    return operation;
  }

  #finishAutoscale(operation, error, result) {
    if (this.autoscaleInFlight !== operation) return;
    this.autoscaleInFlight = null;
    const pending = this.autoscalePending;
    this.autoscalePending = null;
    if (!pending) return;

    const next = this.#startAutoscale();
    next.then(pending.resolve, pending.reject);
  }

  async #runAutoscale() {
    this.#assertOpen();
    if (!this.autoscale) return this.scalingStatus();
    let load = null;
    try {
      load = await this.#readLoadWithTimeout();
    } catch {
      load = null;
    }
    if (load !== null && (!Number.isFinite(load) || load < 0 || load > 1)) load = null;
    this.lastLoad = load;

    const active = this.transfers.size;
    const concurrencyTarget = Math.max(this.minWorkers, Math.min(this.maxWorkers, Math.ceil(active / this.transfersPerWorker) || this.minWorkers));
    let desired = this.workerCount;
    if (load === null || load <= this.scaleUpLoad) desired = concurrencyTarget;
    else if (load >= this.scaleDownLoad) desired = Math.min(desired, concurrencyTarget);
    desired = Math.max(this.minWorkers, Math.min(this.maxWorkers, desired));

    while (this.workerCount < desired) this.#addWorker();
    while (this.workerCount > desired) {
      const idle = this.workers.find((worker) => worker.transferIds.size === 0);
      if (!idle) break;
      await this.#removeWorker(idle);
    }
    return this.scalingStatus();
  }

  async #readLoadWithTimeout() {
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new LoadProviderTimeoutError(this.loadProviderTimeoutMs));
        }, this.loadProviderTimeoutMs);
        timer.unref?.();
      });
      return await Promise.race([
        Promise.resolve().then(() => this.loadProvider({ signal: controller.signal })),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  #trackIsolatedCleanup(cleanup) {
    const tracked = Promise.resolve().then(cleanup).catch(() => {});
    this.isolatedCleanup.add(tracked);
    tracked.then(() => this.isolatedCleanup.delete(tracked), () => this.isolatedCleanup.delete(tracked));
  }

  #readIsolatedLoad(moduleSpecifier, exportName, context, signal) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      const settle = (error, value, { forceStop = false } = {}) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        child?.removeAllListeners('message');
        child?.removeAllListeners('error');
        child?.removeAllListeners('exit');
        child?.removeAllListeners('close');
        if (child) this.#trackIsolatedCleanup(() => forceStop ? stopChildProcess(child) : disconnectChildProcess(child));
        if (error) reject(error);
        else resolve(value);
      };
      const abort = () => {
        const error = new Error('isolated load provider aborted');
        error.name = 'AbortError';
        settle(error, undefined, { forceStop: true });
      };
      signal?.addEventListener('abort', abort, { once: true });
      const start = async () => {
        await Promise.allSettled([...this.isolatedCleanup]);
        if (signal?.aborted) return;
        child = fork(fileURLToPath(loadProviderChildUrl), [moduleSpecifier, exportName], {
          cwd: process.cwd(),
          env: {
            PATH: process.env.PATH || '',
            ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
          },
          execArgv: [],
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        child.on('message', (message) => {
          if (message?.type === 'result') settle(null, message.value);
          else if (message?.type === 'error' || message?.type === 'startup-error') {
            const error = new Error(message.message);
            error.name = message.name || 'LoadProviderError';
            settle(error);
          }
        });
        child.on('error', (error) => settle(error));
        child.on('exit', (code, signalName) => {
          if (!settled) settle(new Error(`isolated load provider exited before responding (${signalName || code})`));
        });
        try {
          child.send({ type: 'sample', context }, (error) => {
            if (error) settle(error);
          });
        } catch (error) {
          settle(error);
        }
      };
      start().catch((error) => settle(error));
    });
  }

  scalingStatus(load = this.lastLoad) {
    return {
      schema: HASH_POOL_SCHEMA,
      workerCount: this.workerCount,
      minWorkers: this.minWorkers,
      maxWorkers: this.maxWorkers,
      activeTransfers: this.activeTransfers,
      load,
      autoscale: this.autoscale,
      autoscaleRequestsTotal: this.autoscaleRequestsTotal,
      autoscaleOperationsTotal: this.autoscaleOperationsTotal,
      autoscaleCoalescedRequestsTotal: this.autoscaleCoalescedRequestsTotal,
      autoscaleInFlight: Boolean(this.autoscaleInFlight),
      autoscalePending: Boolean(this.autoscalePending),
    };
  }

  async close() {
    if (this.closed) return;
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.#close();
    return this.closePromise;
  }

  async #close() {
    if (this.scaleTimer) clearInterval(this.scaleTimer);
    for (const transferId of [...this.transfers.keys()]) await this.abort(transferId);
    this.closing = true;
    const autoscaleOperations = [
      this.autoscaleInFlight,
      this.autoscalePending?.promise,
    ].filter(Boolean);
    await Promise.allSettled(autoscaleOperations);
    await Promise.allSettled([...this.isolatedCleanup]);
    this.closed = true;
    await Promise.all(this.workers.map(({ worker }) => worker.terminate()));
    this.workers = [];
  }

  #addWorker() {
    const index = this.workers.length;
    const state = { index, worker: new Worker(workerUrl), requests: new Map(), transferIds: new Set() };
    state.worker.on('message', (message) => this.#onMessage(state, message));
    state.worker.on('error', (error) => this.#onWorkerError(state, error));
    state.worker.on('exit', (code) => { if (code !== 0 && !this.closed) this.#onWorkerError(state, new Error(`hash worker exited with code ${code}`)); });
    this.workers.push(state);
    return state;
  }

  async #removeWorker(state) {
    if (state.transferIds.size !== 0) return false;
    const index = this.workers.indexOf(state);
    if (index === -1) return false;
    this.workers.splice(index, 1);
    await state.worker.terminate();
    return true;
  }

  #selectWorker() {
    if (!this.workers.length) this.#addWorker();
    const worker = this.workers[this.nextWorker++ % this.workers.length];
    return worker;
  }

  #removeTransfer(transferId, transfer) {
    if (this.transfers.get(transferId) !== transfer) return;
    this.transfers.delete(transferId);
    transfer.workerState.transferIds.delete(transferId);
  }

  #request(workerState, message) {
    const key = `${message.type}:${message.transferId}:${Date.now()}:${Math.random()}`;
    return new Promise((resolve, reject) => {
      workerState.requests.set(key, { resolve, reject, message });
      try { workerState.worker.postMessage({ ...message, requestKey: key }); } catch (error) { workerState.requests.delete(key); reject(error); }
    });
  }

  #onMessage(workerState, message) {
    if (message.type === 'ready') {
      const request = [...workerState.requests.entries()].find(([, value]) => value.message.type === 'begin' && value.message.transferId === message.transferId);
      if (request) { workerState.requests.delete(request[0]); request[1].resolve(); }
      return;
    }
    if (message.type === 'chunk-ack') {
      const transfer = this.transfers.get(message.transferId);
      const pending = transfer?.pending.get(message.sequence);
      if (!transfer || !pending) return;
      transfer.pending.delete(message.sequence);
      try { pending.bufferPool.returnFromWorker(message); pending.resolve({ bytes: message.byteLength, sequence: message.sequence }); } catch (error) { pending.reject(error); }
      return;
    }
    if (message.type === 'complete') {
      const transfer = this.transfers.get(message.transferId);
      if (!transfer) return;
      transfer.finishResolve?.({ bytes: message.bytes, sha256: message.sha256, md5: message.md5 });
      transfer.finishResolve = null;
      transfer.finishReject = null;
      return;
    }
    if (message.type === 'snapshot') {
      const transfer = this.transfers.get(message.transferId);
      if (!transfer) return;
      transfer.snapshotResolve?.(message.sha256);
      transfer.snapshotResolve = null;
      transfer.snapshotReject = null;
      return;
    }
    if (message.type === 'error') {
      const transfer = this.transfers.get(message.transferId);
      const pending = transfer?.pending.get(message.sequence);
      const error = new Error(message.message);
      if (pending) { transfer.pending.delete(message.sequence); pending.reject(error); }
      else { transfer?.finishReject?.(error); transfer?.snapshotReject?.(error); }
    }
  }

  #onWorkerError(workerState, error) {
    for (const transfer of this.transfers.values()) {
      if (transfer.workerState !== workerState) continue;
      transfer.ready.catch(() => {});
      for (const pending of transfer.pending.values()) pending.reject(error);
      transfer.pending.clear();
      transfer.finishReject?.(error);
      transfer.snapshotReject?.(error);
    }
    for (const request of workerState.requests.values()) request.reject(error);
    workerState.requests.clear();
  }

  #getTransfer(transferId) {
    this.#assertTransferId(transferId);
    const transfer = this.transfers.get(transferId);
    if (!transfer) throw new Error(`unknown hash transfer: ${transferId}`);
    return transfer;
  }

  #assertTransferId(transferId) {
    if (typeof transferId !== 'string' || transferId.length === 0) throw new TypeError('transferId must be a non-empty string');
  }

  #assertOpen() {
    if (this.closed || this.closing) throw new Error('hash worker pool is closed');
  }
}

export { HASH_POOL_SCHEMA };
