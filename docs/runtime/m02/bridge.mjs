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

function decodeBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function createUv008NativeSession({ onFrame = () => {}, onStatus = () => {}, onError = () => {} } = {}) {
  let events = null;
  let lastImage = null;
  let destroyed = false;

  function reportError(error) {
    onError(error instanceof Error ? error.message : String(error));
  }

  function connectEvents() {
    events = new EventSource('/api/m02/events');
    events.addEventListener('frame', event => {
      if (destroyed) return;
      try {
        const frame = JSON.parse(event.data);
        frame.rgb565 = decodeBase64(frame.rgb565);
        onFrame(frame);
      } catch (error) {
        reportError(error);
      }
    });
    events.addEventListener('status', event => {
      if (destroyed) return;
      try {
        const status = JSON.parse(event.data);
        onStatus(status.message || 'native status');
      } catch (error) {
        reportError(error);
      }
    });
    events.addEventListener('error', event => {
      if (destroyed) return;
      if (event.data) {
        try {
          const payload = JSON.parse(event.data);
          onError(payload.message || 'native QEMU error');
          return;
        } catch {
          /* Fall through to the transport error below. */
        }
      }
      onError('native event stream error');
    });
  }

  async function boot(imageBytes) {
    lastImage = new Uint8Array(imageBytes);
    try {
      const response = await fetch('/api/m02/boot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: lastImage,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.ok !== true) {
        throw new Error(payload.error || `native boot failed with HTTP ${response.status}`);
      }
      onStatus('booting');
    } catch (error) {
      reportError(error);
    }
  }

  connectEvents();
  return {
    boot,
    setInput(keyMask, buttonMask) {
      fetch('/api/m02/input', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keyMask: keyMask >>> 0, buttonMask: buttonMask >>> 0 }),
      }).then(async response => {
        if (!response.ok) {
          const payload = await response.json().catch(() => ({}));
          throw new Error(payload.error || `native input failed with HTTP ${response.status}`);
        }
      }).catch(reportError);
    },
    reset() {
      if (!lastImage) return;
      boot(lastImage);
      onStatus('reset');
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      events?.close();
      fetch('/api/m02/stop', { method: 'POST', keepalive: true }).catch(() => {});
    },
  };
}
