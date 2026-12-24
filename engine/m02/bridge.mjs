export function createUv008Session({ onFrame = () => {}, onStatus = () => {}, onError = () => {} } = {}) {
  let worker = null;
  let lastImage = null;
  let destroyed = false;

  function spawn() {
    worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
    worker.addEventListener('message', event => {
      const message = event.data;
      if (message?.type === 'frame') {
        onFrame(message);
      } else if (message?.type === 'status') {
        onStatus(message.message);
      } else if (message?.type === 'error') {
        onError(message.message);
      }
    });
    worker.addEventListener('error', event => {
      onError(event.message || 'UV008 worker error');
    });
  }

  function boot(imageBytes) {
    lastImage = new Uint8Array(imageBytes);
    const image = new Uint8Array(lastImage);
    worker.postMessage({ type: 'boot', image }, [image.buffer]);
    onStatus('booting');
  }

  spawn();
  return {
    boot,
    setInput(keyMask, buttonMask) {
      worker.postMessage({ type: 'input', keyMask: keyMask >>> 0, buttonMask: buttonMask >>> 0 });
    },
    reset() {
      if (!lastImage) return;
      worker.terminate();
      spawn();
      boot(lastImage);
      onStatus('reset');
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      worker.terminate();
    },
  };
}
