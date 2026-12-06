import { TransferableBufferPool } from './buffer-pool.js';

export class JointCommitBarrier {
  constructor({ sink, initialBytes = 0, expectedSize = null } = {}) {
    if (!sink || typeof sink.writeChunk !== 'function' || typeof sink.commit !== 'function' || typeof sink.abort !== 'function') {
      throw new TypeError('JointCommitBarrier requires a complete download sink');
    }
    if (!Number.isSafeInteger(initialBytes) || initialBytes < 0) throw new TypeError('initialBytes must be a non-negative safe integer');
    if (expectedSize !== null && (!Number.isSafeInteger(expectedSize) || expectedSize < initialBytes)) throw new TypeError('expectedSize must be null or at least initialBytes');
    this.sink = sink;
    this.bytes = initialBytes;
    this.expectedSize = expectedSize;
    this.pending = new Set();
    this.failed = null;
    this.committed = false;
  }

  async writeChunk(chunk, { afterWrite } = {}) {
    if (this.committed) throw new Error('download commit barrier is already committed');
    if (this.failed) throw this.failed;
    if (!(chunk instanceof Uint8Array)) throw new TypeError('barrier chunks must be Uint8Array values');
    if (this.expectedSize !== null && this.bytes + chunk.byteLength > this.expectedSize) throw new RangeError('download exceeds expected size');

    const operation = this.#writeAndAcknowledge(chunk, afterWrite);
    this.pending.add(operation);
    try {
      return await operation;
    } catch (error) {
      this.failed = error;
      throw error;
    } finally {
      this.pending.delete(operation);
    }
  }

  async commit(result) {
    if (this.committed) throw new Error('download commit barrier was already committed');
    if (this.failed) throw this.failed;
    if (this.pending.size) await Promise.all([...this.pending]);
    if (this.expectedSize !== null && this.bytes !== this.expectedSize) throw new Error(`cannot commit ${this.bytes} bytes; expected ${this.expectedSize}`);
    const committed = await this.sink.commit(result);
    this.committed = true;
    return committed;
  }

  async abort(result) {
    this.failed ||= result?.error || result;
    if (this.pending.size) await Promise.allSettled([...this.pending]);
    return this.sink.abort(result);
  }

  async #writeAndAcknowledge(chunk, afterWrite) {
    const length = chunk.byteLength;
    await this.sink.writeChunk(chunk);
    if (afterWrite) await afterWrite(chunk);
    this.bytes += length;
    return length;
  }
}

/**
 * Stage a provider chunk through a shared fixed-size pool and pass each staged
 * slice through the joint disk/hash barrier. The pool reserves one complete
 * slot per active slice, so slots provide a conservative shared byte budget.
 */
export async function writeChunkThroughPool({ chunk, bufferPool = null, barrier, afterWrite, hashWorkerPool = null, hashTransferId = null } = {}) {
  if (!barrier || typeof barrier.writeChunk !== 'function') throw new TypeError('writeChunkThroughPool requires a JointCommitBarrier');
  if (!(chunk instanceof Uint8Array)) throw new TypeError('provider chunk must be a Uint8Array');
  if (bufferPool !== null && !(bufferPool instanceof TransferableBufferPool)) throw new TypeError('bufferPool must be a TransferableBufferPool');
  if (hashWorkerPool && (typeof hashWorkerPool.updateLease !== 'function' || typeof hashWorkerPool.begin !== 'function')) throw new TypeError('hashWorkerPool must provide the hash worker pool contract');
  if (hashWorkerPool && typeof hashTransferId !== 'string') throw new TypeError('hashTransferId is required when hashWorkerPool is configured');
  if (hashWorkerPool && !bufferPool) throw new TypeError('hashWorkerPool requires bufferPool staging');

  if (!bufferPool) return barrier.writeChunk(chunk, { afterWrite });

  let written = 0;
  while (written < chunk.byteLength) {
    const lease = await bufferPool.acquire();
    const length = Math.min(bufferPool.slotBytes, chunk.byteLength - written);
    let transferredToHashWorker = false;
    try {
      const source = Buffer.from(chunk.buffer, chunk.byteOffset + written, length);
      source.copy(lease.buffer, 0, 0, length);
      const staged = lease.buffer.subarray(0, length);
      await barrier.writeChunk(staged, {
        afterWrite: hashWorkerPool
          ? async () => { transferredToHashWorker = true; return hashWorkerPool.updateLease({ transferId: hashTransferId, bufferPool, lease, length }); }
          : afterWrite,
      });
      if (hashWorkerPool) {
        // The worker has returned the transferred ArrayBuffer, so the lease
        // is already available and must not be released a second time.
        written += length;
        continue;
      }
      written += length;
    } finally {
      if (!transferredToHashWorker) bufferPool.release(lease);
    }
  }
  return written;
}

export async function hashChunkThroughPool({ chunk, bufferPool, hashWorkerPool, hashTransferId } = {}) {
  if (!(chunk instanceof Uint8Array)) throw new TypeError('prefix chunk must be a Uint8Array');
  if (!bufferPool || !hashWorkerPool || typeof hashWorkerPool.updateLease !== 'function') throw new TypeError('hashChunkThroughPool requires a buffer pool and hash worker pool');
  let hashed = 0;
  while (hashed < chunk.byteLength) {
    const lease = await bufferPool.acquire();
    const length = Math.min(bufferPool.slotBytes, chunk.byteLength - hashed);
    try {
      Buffer.from(chunk.buffer, chunk.byteOffset + hashed, length).copy(lease.buffer, 0, 0, length);
      await hashWorkerPool.updateLease({ transferId: hashTransferId, bufferPool, lease, length });
      hashed += length;
    } catch (error) {
      // updateLease owns the lease after transferring it. If it did not
      // transfer, return it here; normal worker acknowledgements return it.
      if (lease.buffer.byteLength === bufferPool.slotBytes) bufferPool.release(lease);
      throw error;
    } finally {
      if (lease.buffer.byteLength === bufferPool.slotBytes) {
        try { bufferPool.release(lease); } catch { /* already returned */ }
      }
    }
  }
  return hashed;
}
