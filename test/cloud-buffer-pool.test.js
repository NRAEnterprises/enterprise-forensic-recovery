import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { TransferableBufferPool } from '../src/cloud/buffer-pool.js';

test('buffer pool allocates fixed slots and returns released leases without copying', async () => {
  const pool = new TransferableBufferPool({ slotBytes: 1024, slots: 1 });
  const first = await pool.acquire();
  first.buffer.fill(0x7a, 0, 16);
  assert.equal(pool.availableSlots, 0);
  assert.equal(pool.inUseSlots, 1);

  const waiting = pool.acquire();
  pool.release(first);
  const second = await waiting;

  assert.equal(second.slotId, first.slotId);
  assert.equal(second.buffer.readUInt8(0), 0x7a);
  assert.equal(pool.availableSlots, 0);
  pool.release(second);
  assert.equal(pool.availableSlots, 1);
  pool.close();
});

test('buffer pool rejects stale and double lease release', async () => {
  const pool = new TransferableBufferPool({ slotBytes: 64, slots: 1 });
  const lease = await pool.acquire();
  pool.release(lease);
  assert.throws(() => pool.release(lease), /stale or already-consumed/);
  pool.close();
});

test('buffer pool acquire supports AbortSignal while exhausted', async () => {
  const pool = new TransferableBufferPool({ slotBytes: 64, slots: 1 });
  const held = await pool.acquire();
  const controller = new AbortController();
  const waiting = pool.acquire({ signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError', code: 'ABORT_ERR' });
  pool.release(held);
  pool.close();
});

test('transferred ArrayBuffer returns to the same slot without a payload copy', async () => {
  const pool = new TransferableBufferPool({ slotBytes: 4096, slots: 1 });
  const lease = await pool.acquire();
  lease.buffer.fill(0x42, 0, 32);
  const originalArrayBuffer = lease.buffer.buffer;
  const transfer = pool.transfer(lease, { length: 32 });

  assert.deepEqual(transfer.transferList, [originalArrayBuffer]);

  const worker = new Worker(`
    const { parentPort } = require('node:worker_threads');
    parentPort.on('message', (message) => {
      const view = new Uint8Array(message.arrayBuffer, 0, message.byteLength);
      if (view[0] !== 0x42 || view[31] !== 0x42) throw new Error('payload changed');
      parentPort.postMessage({
        slotId: message.slotId,
        generation: message.generation,
        arrayBuffer: message.arrayBuffer,
      }, [message.arrayBuffer]);
    });
  `, { eval: true });

  const returned = once(worker, 'message');
  worker.postMessage(transfer.message, transfer.transferList);
  assert.equal(lease.buffer.byteLength, 0, 'transferred lease must be detached locally');
  const [message] = await returned;
  pool.returnFromWorker(message);

  const reused = await pool.acquire();
  assert.equal(reused.slotId, lease.slotId);
  assert.equal(reused.generation, lease.generation + 1);
  assert.equal(reused.buffer.byteLength, 4096);
  assert.equal(reused.buffer[0], 0x42);
  pool.release(reused);
  await worker.terminate();
  pool.close();
});

test('buffer pool rejects a stale worker return', async () => {
  const pool = new TransferableBufferPool({ slotBytes: 128, slots: 1 });
  const lease = await pool.acquire();
  const transfer = pool.transfer(lease);
  const returned = new ArrayBuffer(128);
  assert.throws(() => pool.returnFromWorker({
    slotId: transfer.message.slotId,
    generation: transfer.message.generation - 1,
    arrayBuffer: returned,
  }), /stale or invalid/);
  // The valid transfer is still in flight; close avoids leaving a live lease.
  pool.close();
});
