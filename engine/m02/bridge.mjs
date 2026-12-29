import { makeBoardBootFixture, P02_FM_TX_PROFILE, P03_FM_PROFILE, parseFmTxBoardLine } from '../../src/fm-tx-validation.mjs';

function copyBytes(bytes) {
  if (bytes instanceof Uint8Array) return new Uint8Array(bytes);
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes.slice(0));
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  }
  if (Array.isArray(bytes)) return Uint8Array.from(bytes);
  throw new TypeError('firmware image must be bytes');
}

function decodeBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeBase64(bytes) {
  const view = copyBytes(bytes);
  let binary = '';
  const chunkSize = 8192;
  for (let offset = 0; offset < view.length; offset += chunkSize) {
    const chunk = view.subarray(offset, Math.min(offset + chunkSize, view.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function createCallbackHub(initial = {}) {
  const listeners = {
    input: new Set(),
    board: new Set(),
    register: new Set(),
    frame: new Set(),
    status: new Set(),
    error: new Set(),
    exit: new Set(),
  };
  const initialNames = {
    onInput: 'input',
    onRegister: 'register',
    onFrame: 'frame',
    onStatus: 'status',
    onError: 'error',
    onExit: 'exit',
  };
  for (const [optionName, type] of Object.entries(initialNames)) {
    if (typeof initial[optionName] === 'function') listeners[type].add(initial[optionName]);
  }

  function emit(type, payload) {
    for (const callback of [...listeners[type]]) {
      try {
        callback(payload);
      } catch (error) {
        if (type !== 'error') emit('error', error instanceof Error ? error.message : String(error));
      }
    }
  }

  function on(type, callback) {
    if (typeof callback !== 'function') throw new TypeError(`${type} callback must be a function`);
    listeners[type].add(callback);
    return () => listeners[type].delete(callback);
  }

  return {
    emit,
    onInput: callback => on('input', callback),
    onBoard: callback => on('board', callback),
    onRegister: callback => on('register', callback),
    onFrame: callback => on('frame', callback),
    onStatus: callback => on('status', callback),
    onError: callback => on('error', callback),
    onExit: callback => on('exit', callback),
  };
}

function normalizeInputUpdate(current, first, second) {
  const next = { ...current };
  if (first && typeof first === 'object') {
    if (first.keyMask !== undefined) next.keyMask = first.keyMask >>> 0;
    if (first.buttonMask !== undefined) next.buttonMask = first.buttonMask >>> 0;
    if (first.rotarySteps !== undefined) next.rotarySteps = Math.trunc(Number(first.rotarySteps)) | 0;
    if (first.volume !== undefined) next.volume = Math.trunc(Number(first.volume));
  } else {
    next.keyMask = Number(first) >>> 0;
    next.buttonMask = Number(second) >>> 0;
  }
  if (!Number.isFinite(next.rotarySteps)) next.rotarySteps = 0;
  if (!Number.isFinite(next.volume)) next.volume = 0;
  return next;
}

function bootOptionPayload(options = {}) {
  const payload = {};
  for (const name of ['schedule', 'stopTickMs', 'icountShift', 'paced', 'fmTxCase']) {
    if (options[name] !== undefined) payload[name] = options[name];
  }
  return payload;
}

function normalizeHashText(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return (value >>> 0).toString(16).padStart(8, '0');
  }
  return String(value).replace(/^0x/i, '').toLowerCase().padStart(8, '0');
}

/**
 * Preserve legacy field spellings while adding the fixed contract aliases.
 * The M02 worker/SSE transport uses compact names (`pixels`, `reg`, `addr`),
 * while the engine stdout contract names the same quantities explicitly.
 * Consumers may therefore use either spelling without a conversion layer.
 */
function enrichObservationPayload(type, payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const enriched = { ...payload };
  if (type === 'frame') {
    if (enriched.pixelsWritten === undefined && enriched.pixels !== undefined) {
      enriched.pixelsWritten = enriched.pixels;
    }
    if (enriched.pixels === undefined && enriched.pixelsWritten !== undefined) {
      enriched.pixels = enriched.pixelsWritten;
    }
    if (enriched.nonzeroPixels === undefined && enriched.nonzero !== undefined) {
      enriched.nonzeroPixels = enriched.nonzero;
    }
    if (enriched.nonzero === undefined && enriched.nonzeroPixels !== undefined) {
      enriched.nonzero = enriched.nonzeroPixels;
    }
    if (enriched.fbHashHex === undefined && enriched.fbHash !== undefined) {
      enriched.fbHashHex = normalizeHashText(enriched.fbHash);
    }
    if (enriched.fbHash === undefined && enriched.fbHashHex !== undefined) {
      enriched.fbHash = Number.parseInt(enriched.fbHashHex, 16);
    } else if (typeof enriched.fbHash === 'string') {
      enriched.fbHashHex = normalizeHashText(enriched.fbHash);
    }
  } else if (type === 'register') {
    if (enriched.regName === undefined && enriched.reg !== undefined) enriched.regName = enriched.reg;
    if (enriched.reg === undefined && enriched.regName !== undefined) enriched.reg = enriched.regName;
    if (enriched.address === undefined && enriched.addr !== undefined) enriched.address = enriched.addr;
    if (enriched.addr === undefined && enriched.address !== undefined) enriched.addr = enriched.address;
  }
  return enriched;
}

/**
 * Browser in-worker Wasm UV008 adapter.
 *
 * The positional-callback construction form and legacy two-argument
 * setInput(keyMask, buttonMask) form are retained for existing callers. The
 * returned object additionally implements the shared adapter contract consumed
 * by createSimulatorSession: object-form setInput(state), observation callback
 * registration methods, boot options passthrough, and onExit.
 */
export function createUv008Session({
  onFrame,
  onStatus,
  onError,
  onInput,
  onRegister,
  onExit,
} = {}) {
  const hub = createCallbackHub({ onFrame, onStatus, onError, onInput, onRegister, onExit });
  let worker = null;
  let lastImage = null;
  let lastBootOptions = {};
  let destroyed = false;
  let hasBooted = false;
  let workerExited = false;
  let inputState = { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 };
  let micMailbox = null;
  let micGeneration = 0;
  const liveMicBoots = new WeakMap();

  function writeMicGate(open) {
    if (!micMailbox) return false;
    Atomics.store(micMailbox, 0, 0);
    for (let index = 4; index <= 43; index++) {
      Atomics.store(micMailbox, index, 0);
    }
    micGeneration = (micGeneration + 2) >>> 0;
    if (micGeneration === 0) micGeneration = 2;
    if (open === true) Atomics.store(micMailbox, 0, micGeneration);
    return true;
  }

  function closeAndClearMicMailbox() {
    writeMicGate(false);
    micMailbox = null;
  }

  function acceptLiveMicReady(message) {
    const { buffer, offset } = message;
    if (typeof SharedArrayBuffer !== 'function' || !(buffer instanceof SharedArrayBuffer) ||
        !Number.isSafeInteger(offset) || offset < 0 || offset % 4 !== 0 ||
        offset + 192 > buffer.byteLength) {
      return;
    }
    closeAndClearMicMailbox();
    micMailbox = new Int32Array(buffer, offset, 48);
  }

  function spawn() {
    const spawnedWorker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
    worker = spawnedWorker;
    spawnedWorker.addEventListener('message', event => {
      if (spawnedWorker !== worker) return;
      const message = event.data;
      if (!message || typeof message !== 'object') return;
      if (message.type === 'frame') {
        hub.emit('frame', enrichObservationPayload('frame', message));
      } else if (message.type === 'input') {
        hub.emit('input', message);
      } else if (message.type === 'register') {
        hub.emit('register', enrichObservationPayload('register', message));
      } else if (message.type === 'board') {
        hub.emit('board', message.board);
      } else if (message.type === 'live-mic-ready') {
        if (liveMicBoots.get(spawnedWorker) === true) acceptLiveMicReady(message);
      } else if (message.type === 'status') {
        hub.emit('status', message.message ?? 'worker status');
      } else if (message.type === 'error') {
        hub.emit('error', message.message ?? 'UV008 worker error');
      } else if (message.type === 'exited') {
        closeAndClearMicMailbox();
        hasBooted = false;
        workerExited = true;
        inputState = { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 };
        hub.emit('exit', message);
      }
    });
    spawnedWorker.addEventListener('error', event => {
      if (spawnedWorker !== worker) return;
      hub.emit('error', event.message || 'UV008 worker error');
    });
  }

  function restartWorker() {
    closeAndClearMicMailbox();
    worker?.terminate();
    spawn();
    hasBooted = false;
    workerExited = false;
    inputState = { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 };
  }

  function boot(imageBytes, options = {}) {
    if (destroyed) throw new Error('UV008 Wasm session has been destroyed');
    if (options.fmTxProfile === P02_FM_TX_PROFILE) throw new Error('P02 FM TX is only supported by the native Node replay runner');
    if (options.fmTxProfile === P03_FM_PROFILE) throw new Error('P03 FM is only supported by the native Node replay runner');
    lastImage = copyBytes(imageBytes);
    lastBootOptions = { ...options };
    if (hasBooted || workerExited) restartWorker();
    const image = copyBytes(lastImage);
    const bootWorker = worker;
    const message = {
      type: 'boot',
      image,
      ...bootOptionPayload(options),
      ...(options.liveFmMic === true ? { liveFmMic: true } : {}),
    };
    liveMicBoots.set(bootWorker, options.liveFmMic === true);
    bootWorker.postMessage(message, [image.buffer]);
    hasBooted = true;
    hub.emit('status', 'booting');
  }

  spawn();
  return {
    boot,
    setInput(keyMaskOrState, buttonMask) {
      if (destroyed) throw new Error('UV008 Wasm session has been destroyed');
      inputState = normalizeInputUpdate(inputState, keyMaskOrState, buttonMask);
      worker.postMessage({ type: 'input', ...inputState });
    },
    reset() {
      if (!lastImage || destroyed) return;
      restartWorker();
      boot(lastImage, lastBootOptions);
      hub.emit('status', 'reset');
    },
    setMicGate(open) {
      return writeMicGate(open === true);
    },
    pushMicBlock(samples) {
      if (!(samples instanceof Int16Array)) throw new TypeError('microphone samples must be an Int16Array');
      if (samples.length !== 160) throw new RangeError('microphone block must contain 160 samples');
      if (!micMailbox) return false;
      const generation = Atomics.load(micMailbox, 0);
      const sequence = Atomics.load(micMailbox, 1);
      if (!generation || (generation & 1) || Atomics.load(micMailbox, 3) !== 1 ||
          sequence !== Atomics.load(micMailbox, 2)) {
        return false;
      }
      for (let index = 0; index < 40; index++) {
        const sample = index * 4;
        const first = Math.trunc((samples[sample] + samples[sample + 1]) / 2);
        const second = Math.trunc((samples[sample + 2] + samples[sample + 3]) / 2);
        Atomics.store(micMailbox, 4 + index, (first & 0xffff) | (second << 16));
      }
      Atomics.store(micMailbox, 1, (sequence + 1) | 0);
      return true;
    },
    getMicPortState() {
      return {
        ready: Boolean(micMailbox),
        active: Boolean(micMailbox && Atomics.load(micMailbox, 3)),
        consumedBlocks: micMailbox ? Atomics.load(micMailbox, 44) >>> 0 : 0,
      };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      closeAndClearMicMailbox();
      worker.terminate();
    },
    onInput: hub.onInput,
    onBoard: hub.onBoard,
    onRegister: hub.onRegister,
    onFrame: hub.onFrame,
    onStatus: hub.onStatus,
    onError: hub.onError,
    onExit: hub.onExit,
  };
}

/**
 * Browser HTTP/SSE native-QEMU adapter. Legacy positional callbacks and
 * two-column setInput remain valid; object input state and observation
 * registration methods implement the shared session adapter contract.
 */
export function createUv008NativeSession({
  onFrame,
  onStatus,
  onError,
  onInput,
  onRegister,
  onExit,
} = {}) {
  const hub = createCallbackHub({ onFrame, onStatus, onError, onInput, onRegister, onExit });
  let events = null;
  let lastImage = null;
  let lastBootOptions = {};
  let destroyed = false;
  let nativeRunning = false;
  let suppressReplacementExit = false;
  let inputState = { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 };

  function reportError(error) {
    hub.emit('error', error instanceof Error ? error.message : String(error));
  }

  function parseJsonEvent(event, label) {
    try {
      return JSON.parse(event.data);
    } catch (error) {
      reportError(new Error(`invalid native ${label} event: ${error.message}`));
      return null;
    }
  }

  function connectEvents() {
    events = new EventSource('/api/m02/events');
    events.addEventListener('frame', event => {
      if (destroyed) return;
      const frame = parseJsonEvent(event, 'frame');
      if (!frame) return;
      try {
        if (typeof frame.rgb565 === 'string') frame.rgb565 = decodeBase64(frame.rgb565);
        hub.emit('frame', enrichObservationPayload('frame', frame));
      } catch (error) {
        reportError(error);
      }
    });
    for (const name of ['input', 'register']) {
      events.addEventListener(name, event => {
        if (destroyed) return;
        const payload = parseJsonEvent(event, name);
        if (payload) hub.emit(name, enrichObservationPayload(name, payload));
      });
    }
    events.addEventListener('board', event => {
      if (destroyed) return;
      const payload = parseJsonEvent(event, 'board');
      const board = parseFmTxBoardLine(payload?.line);
      if (board) hub.emit('board', board);
    });
    events.addEventListener('status', event => {
      if (destroyed) return;
      const status = parseJsonEvent(event, 'status');
      if (status) hub.emit('status', status.message || 'native status');
    });
    events.addEventListener('exited', event => {
      if (destroyed) return;
      let payload = parseJsonEvent(event, 'exited') || { type: 'exited', code: null };
      if (suppressReplacementExit) {
        // /boot atomically stops any previous server-side QEMU before starting
        // the replacement. That close can race the boot response over SSE.
        // Forward it with explicit forced metadata so session replay can use
        // it as an old-boot boundary without mistaking it for the new engine's
        // stopTickMs exit.
        suppressReplacementExit = false;
        payload = { ...payload, forced: true, reason: 'terminated' };
      } else {
        nativeRunning = false;
      }
      hub.emit('exit', payload);
    });
    events.addEventListener('error', event => {
      if (destroyed) return;
      if (event.data) {
        const payload = parseJsonEvent(event, 'error');
        if (payload) hub.emit('error', payload.message || 'native QEMU error');
        // Malformed event payloads have already produced a precise parse error;
        // reserve the transport message for browser/EventSource failures with
        // no data payload.
        return;
      }
      hub.emit('error', 'native event stream error');
    });
  }

  async function boot(imageBytes, options = {}) {
    if (destroyed) throw new Error('UV008 native session has been destroyed');
    if (options.fmTxProfile === P02_FM_TX_PROFILE) throw new Error('P02 FM TX is only supported by the native Node replay runner');
    if (options.fmTxProfile === P03_FM_PROFILE) throw new Error('P03 FM is only supported by the native Node replay runner');
    lastImage = copyBytes(imageBytes);
    lastBootOptions = { ...options };
    inputState = { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 };
    const replacingRunningEngine = nativeRunning;
    if (replacingRunningEngine) suppressReplacementExit = true;
    try {
      const useJsonBoot = Object.hasOwn(options, 'schedule') || options.fmTxCase !== undefined;
      const fixture = options.fmTxCase === undefined ? null : makeBoardBootFixture(options.fmTxCase);
      const response = useJsonBoot
        ? await fetch('/api/m02/boot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            imageB64: encodeBase64(lastImage),
            ...bootOptionPayload(options),
            ...(fixture ? { fmMicB64: fixture.mic ? encodeBase64(fixture.mic) : null, fmAnalogB64: fixture.analog ? encodeBase64(fixture.analog) : null, fmM17RxB64: fixture.m17Rx ? encodeBase64(fixture.m17Rx) : null, fmFlashB64: fixture.flash ? encodeBase64(fixture.flash) : null } : {}),
          }),
        })
        : await fetch('/api/m02/boot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: lastImage,
        });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.ok !== true) {
        throw new Error(payload.error || `native boot failed with HTTP ${response.status}`);
      }
      nativeRunning = true;
      hub.emit('status', 'booting');
    } catch (error) {
      if (replacingRunningEngine) suppressReplacementExit = false;
      nativeRunning = false;
      // Preserve the historical interactive behavior: boot errors are reported
      // through onError rather than surfacing as an unhandled rejection in the
      // existing fire-and-forget UI click path.
      reportError(error);
    }
  }

  connectEvents();
  return {
    boot,
    setInput(keyMaskOrState, buttonMask) {
      if (destroyed) throw new Error('UV008 native session has been destroyed');
      inputState = normalizeInputUpdate(inputState, keyMaskOrState, buttonMask);
      fetch('/api/m02/input', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...inputState }),
      }).then(async response => {
        if (!response.ok) {
          const payload = await response.json().catch(() => ({}));
          throw new Error(payload.error || `native input failed with HTTP ${response.status}`);
        }
      }).catch(reportError);
    },
    reset() {
      if (!lastImage || destroyed) return;
      void boot(lastImage, lastBootOptions);
      hub.emit('status', 'reset');
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      events?.close();
      fetch('/api/m02/stop', { method: 'POST', keepalive: true }).catch(() => {});
    },
    onInput: hub.onInput,
    onBoard: hub.onBoard,
    onRegister: hub.onRegister,
    onFrame: hub.onFrame,
    onStatus: hub.onStatus,
    onError: hub.onError,
    onExit: hub.onExit,
  };
}
