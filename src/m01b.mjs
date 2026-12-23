import board from '../engine/m01b/board.json' with { type: 'json' };

const workerUrl = new URL('../engine/m01b/worker.mjs', import.meta.url);
const timeout = 30000;

export async function runM01b(image, { maxSteps = board.defaultBudget } = {}) {
  if (!(image instanceof Uint8Array) || !image.byteLength || image.byteLength % 2 ||
      image.byteLength > board.imageSize) {
    throw new RangeError(`Expected a non-empty, even-length raw image of at most ${board.imageSize} bytes`);
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 0 || maxSteps > 0xffffffff) {
    throw new RangeError('Expected an unsigned 32-bit instruction budget');
  }
  const data = { image: Uint8Array.from(image), maxSteps };
  const isNode = typeof process !== 'undefined' && process.versions?.node;
  if (!isNode && !globalThis.crossOriginIsolated) {
    throw new Error('Wasm engine requires cross-origin isolation (COOP/COEP)');
  }
  const worker = isNode
    ? new (await import('node:worker_threads')).Worker(workerUrl, { workerData: data })
    : new Worker(workerUrl, { type: 'module' });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      const receive = ({ result, error }) => error ? reject(new Error(error)) : resolve(result);
      const fail = error => reject(new Error(`Wasm worker failed: ${error.message}`));
      timer = setTimeout(() => reject(new Error('Wasm engine timed out without an observation')), timeout);
      if (isNode) {
        worker.once('message', receive);
        worker.once('error', fail);
        worker.once('exit', code => reject(new Error(`Wasm worker exited without an observation (status ${code})`)));
      } else {
        worker.addEventListener('message', event => receive(event.data), { once: true });
        worker.addEventListener('error', fail, { once: true });
        worker.postMessage(data, [data.image.buffer]);
      }
    });
  } finally {
    clearTimeout(timer);
    // QEMU's proxy-to-pthread Wasm runtime persists after main; each run uses a
    // disposable outer worker so termination tears down the whole session.
    await worker.terminate();
  }
}
