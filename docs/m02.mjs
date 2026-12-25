import { createUv008NativeSession, createUv008Session } from './runtime/m02/bridge.mjs';

const imageInput = document.querySelector('#image');
const engineSelect = document.querySelector('#engine');
const bootButton = document.querySelector('#boot');
const resetButton = document.querySelector('#reset');
const statusNode = document.querySelector('#status');
const metricsNode = document.querySelector('#metrics');
const canvas = document.querySelector('#lcd');
const context = canvas.getContext('2d', { alpha: false });
const imageData = context.createImageData(160, 128);

const metrics = {
  frames: 0,
  pixels: 0,
  nonzero: 0,
  fbHash: '00000000',
  lastKey: '',
};
globalThis.m02Metrics = metrics;

function fnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function updateMetrics() {
  metricsNode.textContent = JSON.stringify(metrics, null, 2);
}

function renderFrame(frame) {
  const bytes = frame.rgb565;
  const rgba = imageData.data;
  for (let i = 0, j = 0; i < 160 * 128; i++, j += 2) {
    const p = bytes[j] | (bytes[j + 1] << 8);
    const out = i * 4;
    rgba[out] = ((p >> 11) & 0x1f) * 255 / 31;
    rgba[out + 1] = ((p >> 5) & 0x3f) * 255 / 63;
    rgba[out + 2] = (p & 0x1f) * 255 / 31;
    rgba[out + 3] = 255;
  }
  context.putImageData(imageData, 0, 0);
  metrics.frames = frame.seq;
  metrics.pixels = frame.pixels;
  metrics.nonzero = frame.nonzero;
  metrics.fbHash = fnv1a(bytes);
  updateMetrics();
}

function resetMetrics() {
  metrics.frames = 0;
  metrics.pixels = 0;
  metrics.nonzero = 0;
  metrics.fbHash = '00000000';
  updateMetrics();
}

let session = null;

function engineKind() {
  return engineSelect.value === 'native' ? 'native' : 'wasm';
}

function createSession(kind) {
  const callbacks = {
    onFrame: renderFrame,
    onStatus(message) {
      statusNode.textContent = message;
    },
    onError(message) {
      statusNode.textContent = `error: ${message}`;
    },
  };
  return kind === 'native' ? createUv008NativeSession(callbacks) : createUv008Session(callbacks);
}

function replaceSession(kind = engineKind()) {
  if (session) {
    session.destroy();
  }
  session = createSession(kind);
  resetMetrics();
  resetButton.disabled = true;
}

function selectedEngineIsUsable() {
  return engineKind() === 'native' || globalThis.crossOriginIsolated;
}

async function configureEngines() {
  let nativeAvailable = false;
  try {
    const response = await fetch('/api/m02/capabilities');
    if (response.ok) {
      const capabilities = await response.json();
      nativeAvailable = capabilities.native === true;
    }
  } catch {
    nativeAvailable = false;
  }
  const nativeOption = engineSelect.querySelector('option[value="native"]');
  nativeOption.disabled = !nativeAvailable;
  engineSelect.value = nativeAvailable ? 'native' : 'wasm';
  replaceSession(engineSelect.value);
  if (nativeAvailable) {
    statusNode.textContent = `engine: ${engineSelect.value}`;
  } else if (globalThis.crossOriginIsolated) {
    statusNode.textContent = 'engine: wasm (static mode)';
  } else if ('serviceWorker' in navigator && !sessionStorage.getItem('coi-reloaded')) {
    statusNode.textContent = 'enabling cross-origin isolation for Wasm...';
  } else {
    statusNode.textContent = 'error: crossOriginIsolated is false — Wasm requires HTTPS or localhost with COOP/COEP headers';
  }
}

engineSelect.addEventListener('change', () => {
  replaceSession();
  statusNode.textContent = `engine: ${engineKind()}`;
});

bootButton.addEventListener('click', async () => {
  await engineReady;
  if (!selectedEngineIsUsable()) {
    statusNode.textContent = 'error: crossOriginIsolated is false — Wasm requires HTTPS or localhost with COOP/COEP headers';
    return;
  }
  const file = imageInput.files?.[0];
  if (!file) {
    statusNode.textContent = 'select a firmware image first';
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  resetMetrics();
  session.boot(bytes);
  resetButton.disabled = false;
  statusNode.textContent = 'boot requested';
});
resetButton.addEventListener('click', () => {
  resetMetrics();
  session.reset();
});

let keyMask = 0;
let buttonMask = 0;
const active = new Set();

function sendInput() {
  session?.setInput(keyMask, buttonMask);
}

function press(control) {
  if (active.has(control.id)) return;
  active.add(control.id);
  control.classList.add('active');
  if (control.dataset.matrix !== undefined) {
    keyMask |= 1 << Number(control.dataset.matrix);
    metrics.lastKey = `matrix ${control.dataset.matrix}`;
  } else {
    buttonMask |= Number(control.dataset.button);
    metrics.lastKey = `button ${control.dataset.button}`;
  }
  updateMetrics();
  sendInput();
}

function release(control) {
  if (!active.has(control.id)) return;
  active.delete(control.id);
  control.classList.remove('active');
  if (control.dataset.matrix !== undefined) {
    keyMask &= ~(1 << Number(control.dataset.matrix));
  } else {
    buttonMask &= ~Number(control.dataset.button);
  }
  sendInput();
}

for (const control of document.querySelectorAll('[data-matrix], [data-button]')) {
  control.addEventListener('pointerdown', event => {
    event.preventDefault();
    try {
      control.setPointerCapture?.(event.pointerId);
    } catch {
      /* Synthetic Marionette events have no active pointer capture target. */
    }
    press(control);
  });
  control.addEventListener('mousedown', event => {
    event.preventDefault();
    press(control);
  });
  for (const name of ['pointerup', 'mouseup', 'pointerleave', 'pointercancel']) {
    control.addEventListener(name, () => release(control));
  }
}

updateMetrics();
const engineReady = configureEngines();
