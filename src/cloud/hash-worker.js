import crypto from 'node:crypto';
import { parentPort } from 'node:worker_threads';

const transfers = new Map();

function post(message, transferList = []) {
  parentPort.postMessage(message, transferList);
}

parentPort.on('message', (message) => {
  try {
    if (message.type === 'begin') {
      transfers.set(message.transferId, {
        nextSequence: 0,
        sha256: crypto.createHash('sha256'),
        md5: message.dualHash ? crypto.createHash('md5') : null,
        bytes: 0,
      });
      post({ type: 'ready', transferId: message.transferId });
      return;
    }

    const state = transfers.get(message.transferId);
    if (!state) throw new Error(`unknown hash transfer ${message.transferId}`);

    if (message.type === 'chunk') {
      if (message.sequence !== state.nextSequence) throw new Error(`unexpected hash sequence ${message.sequence}; expected ${state.nextSequence}`);
      const view = new Uint8Array(message.arrayBuffer, 0, message.byteLength);
      state.sha256.update(view);
      state.md5?.update(view);
      state.bytes += view.byteLength;
      state.nextSequence += 1;
      post({ type: 'chunk-ack', transferId: message.transferId, sequence: message.sequence, slotId: message.slotId, generation: message.generation, arrayBuffer: message.arrayBuffer }, [message.arrayBuffer]);
      return;
    }

    if (message.type === 'finish') {
      post({ type: 'complete', transferId: message.transferId, bytes: state.bytes, sha256: state.sha256.digest('hex'), md5: state.md5?.digest('hex') ?? null });
      transfers.delete(message.transferId);
      return;
    }

    if (message.type === 'snapshot') {
      post({ type: 'snapshot', transferId: message.transferId, sha256: state.sha256.copy().digest('hex') });
      return;
    }

    if (message.type === 'abort') {
      transfers.delete(message.transferId);
      post({ type: 'aborted', transferId: message.transferId });
      return;
    }

    throw new Error(`unknown hash worker message type ${message.type}`);
  } catch (error) {
    post({ type: 'error', transferId: message.transferId, sequence: message.sequence ?? null, message: error?.message || 'hash worker failure' });
  }
});
