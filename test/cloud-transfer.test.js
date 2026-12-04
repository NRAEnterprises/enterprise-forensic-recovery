import assert from 'node:assert/strict';
import test from 'node:test';
import { TransferableBufferPool } from '../src/cloud/buffer-pool.js';
import { JointCommitBarrier, writeChunkThroughPool } from '../src/cloud/transfer.js';

class DelayedSink {
  constructor(delayMs = 5) {
    this.delayMs = delayMs;
    this.bytes = Buffer.alloc(0);
    this.activeWrites = 0;
    this.maxActiveWrites = 0;
    this.committed = null;
    this.aborted = null;
  }

  async writeChunk(chunk) {
    this.activeWrites += 1;
    this.maxActiveWrites = Math.max(this.maxActiveWrites, this.activeWrites);
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    this.bytes = Buffer.concat([this.bytes, Buffer.from(chunk)]);
    this.activeWrites -= 1;
  }

  async commit(value) {
    this.committed = value;
  }

  async abort(value) {
    this.aborted = value;
  }
}

test('shared pool serializes pooled byte staging across concurrent provider transfers', async () => {
  const pool = new TransferableBufferPool({ slotBytes: 4, slots: 1 });
  const firstSink = new DelayedSink();
  const secondSink = new DelayedSink();
  const first = new JointCommitBarrier({ sink: firstSink, expectedSize: 4 });
  const second = new JointCommitBarrier({ sink: secondSink, expectedSize: 4 });

  await Promise.all([
    writeChunkThroughPool({ chunk: Buffer.from('one!'), bufferPool: pool, barrier: first }),
    writeChunkThroughPool({ chunk: Buffer.from('two?'), bufferPool: pool, barrier: second }),
  ]);

  await Promise.all([first.commit({}), second.commit({})]);
  assert.equal(firstSink.bytes.toString(), 'one!');
  assert.equal(secondSink.bytes.toString(), 'two?');
  assert.equal(pool.availableSlots, 1);
  assert.equal(pool.inUseSlots, 0);
  pool.close();
});

test('joint commit waits for staged disk and hash acknowledgement', async () => {
  const sink = new DelayedSink(10);
  const barrier = new JointCommitBarrier({ sink, expectedSize: 4 });
  let hashed = false;
  const write = writeChunkThroughPool({
    chunk: Buffer.from('data'),
    barrier,
    afterWrite: () => { hashed = true; },
  });
  const commit = barrier.commit({ status: 'verified' });

  await Promise.all([write, commit]);
  assert.equal(hashed, true);
  assert.deepEqual(sink.committed, { status: 'verified' });
  assert.equal(sink.bytes.toString(), 'data');
});
