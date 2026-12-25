import { executeFixture } from './bridge.mjs';

async function run({ image, maxSteps }, send) {
  try {
    send({ result: await executeFixture(image, maxSteps) });
  } catch (error) {
    send({ error: error.message });
  }
}

if (typeof process !== 'undefined' && process.versions?.node) {
  const { parentPort, workerData } = await import('node:worker_threads');
  await run(workerData, message => parentPort.postMessage(message));
} else {
  globalThis.addEventListener('message', ({ data }) => {
    void run(data, message => globalThis.postMessage(message));
  }, { once: true });
}
