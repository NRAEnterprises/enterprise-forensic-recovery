const POOL_SCHEMA = 'recovery.cloud-buffer-pool/v1';

function assertPositiveSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
}

function assertArrayBuffer(value, name = 'arrayBuffer') {
  if (!(value instanceof ArrayBuffer)) {
    throw new TypeError(`${name} must be an ArrayBuffer`);
  }
}

/**
 * Fixed-size ArrayBuffer pool for streaming transfers.
 *
 * A lease owns one pool slot. The lease's ArrayBuffer can be transferred to a
 * worker without copying. The worker must return that same transferred
 * ArrayBuffer together with the slot id and generation. Returning the buffer
 * replaces the detached main-thread reference and makes the slot available
 * again without allocating or copying payload bytes.
 */
export class TransferableBufferPool {
  constructor({ slotBytes, slots }) {
    assertPositiveSafeInteger(slotBytes, 'slotBytes');
    assertPositiveSafeInteger(slots, 'slots');

    this.schema = POOL_SCHEMA;
    this.slotBytes = slotBytes;
    this.capacity = slots;
    this.#slots = Array.from({ length: slots }, (_, id) => ({
      id,
      generation: 0,
      state: 'available',
      arrayBuffer: new ArrayBuffer(slotBytes),
    }));
    this.#available = this.#slots.map((slot) => slot.id);
    this.#waiters = [];
    this.#closed = false;
  }

  #slots;
  #available;
  #waiters;
  #closed;

  get availableSlots() {
    return this.#available.length;
  }

  get inUseSlots() {
    return this.#slots.filter((slot) => slot.state !== 'available').length;
  }

  get closed() {
    return this.#closed;
  }

  async acquire({ signal } = {}) {
    this.#assertOpen();
    if (signal?.aborted) throw abortError();

    const available = this.#takeAvailable();
    if (available) return this.#lease(available);

    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      waiter.onAbort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index !== -1) this.#waiters.splice(index, 1);
        reject(abortError());
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  /**
   * Mark a lease as transferred to a worker and return a message payload and
   * transfer list suitable for worker.postMessage(). The underlying bytes are
   * moved, not cloned.
   */
  transfer(lease, { length = lease.byteLength } = {}) {
    const slot = this.#validateLease(lease, 'acquired');
    if (!Number.isSafeInteger(length) || length < 0 || length > this.slotBytes) {
      throw new RangeError('transfer length must fit within the pool slot');
    }

    slot.state = 'transferred';
    return {
      message: {
        schema: POOL_SCHEMA,
        slotId: slot.id,
        generation: slot.generation,
        byteLength: length,
        arrayBuffer: slot.arrayBuffer,
      },
      transferList: [slot.arrayBuffer],
    };
  }

  /**
   * Return a transferred ArrayBuffer from a worker. No payload copy occurs;
   * the returned ArrayBuffer becomes the slot's new backing store.
   */
  returnFromWorker({ slotId, generation, arrayBuffer }) {
    if (this.#closed) throw new Error('buffer pool is closed');
    assertArrayBuffer(arrayBuffer);

    const slot = this.#getSlot(slotId);
    if (slot.generation !== generation || slot.state !== 'transferred') {
      throw new Error('stale or invalid transferable buffer return');
    }
    if (arrayBuffer.byteLength !== this.slotBytes) {
      throw new RangeError('returned ArrayBuffer has an unexpected size');
    }

    slot.arrayBuffer = arrayBuffer;
    slot.state = 'available';
    this.#wakeWaiterOrQueue(slot.id);
  }

  /**
   * Release a lease without transferring it. This is the normal path when a
   * consumer has finished with a buffer on the current thread.
   */
  release(lease) {
    const slot = this.#validateLease(lease, 'acquired');
    if (lease.buffer.byteLength !== this.slotBytes) {
      throw new Error('cannot release a detached or invalid buffer lease');
    }

    slot.state = 'available';
    this.#wakeWaiterOrQueue(slot.id);
  }

  close({ rejectWaiters = true } = {}) {
    if (this.#closed) return;
    this.#closed = true;
    if (rejectWaiters) {
      const error = new Error('buffer pool is closed');
      error.code = 'BUFFER_POOL_CLOSED';
      for (const waiter of this.#waiters.splice(0)) {
        waiter.signal?.removeEventListener('abort', waiter.onAbort);
        waiter.reject(error);
      }
    }
  }

  #takeAvailable() {
    const id = this.#available.shift();
    return id === undefined ? null : this.#slots[id];
  }

  #lease(slot) {
    slot.state = 'acquired';
    slot.generation += 1;
    const buffer = Buffer.from(slot.arrayBuffer);
    return Object.freeze({
      schema: POOL_SCHEMA,
      pool: this,
      slotId: slot.id,
      generation: slot.generation,
      buffer,
      byteLength: buffer.byteLength,
    });
  }

  #validateLease(lease, expectedState) {
    if (!lease || lease.pool !== this || !Number.isSafeInteger(lease.slotId)) {
      throw new TypeError('lease does not belong to this buffer pool');
    }

    const slot = this.#getSlot(lease.slotId);
    if (slot.generation !== lease.generation || slot.state !== expectedState) {
      throw new Error('stale or already-consumed buffer lease');
    }
    return slot;
  }

  #getSlot(slotId) {
    if (!Number.isSafeInteger(slotId) || slotId < 0 || slotId >= this.#slots.length) {
      throw new RangeError('invalid buffer pool slot id');
    }
    return this.#slots[slotId];
  }

  #wakeWaiterOrQueue(slotId) {
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      const slot = this.#slots[slotId];
      waiter.resolve(this.#lease(slot));
    } else {
      this.#available.push(slotId);
    }
  }

  #assertOpen() {
    if (this.#closed) throw new Error('buffer pool is closed');
  }
}

function abortError() {
  const error = new Error('buffer pool acquire was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

export { POOL_SCHEMA };
