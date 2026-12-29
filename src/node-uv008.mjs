import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker as NodeWorker } from 'node:worker_threads';
import { makeBoardBootFixture, P02_FM_TX_PROFILE, P03_FM_IMAGE_SHA256, P03_FM_PROFILE, parseFmTxBoardLine } from './fm-tx-validation.mjs';

/**
 * Node.js UV008 engine adapters for createSimulatorSession.
 *
 * Two engines are supported without a browser or HTTP server:
 *   - native: spawn build/m02/native/qemu-system-cskyv2 in a fresh temporary
 *     directory for every boot;
 *   - wasm: instantiate build/m02/wasm/qemu-system-cskyv2.js directly in this
 *     Node process, following the M02 Node smoke-harness pattern.
 *
 * The adapters implement the shared adapter interface, not a high-level
 * scenario/session API. Use createSimulatorSession(adapter) from session.mjs
 * for state, replay, scrubbing, and export behavior.
 */

export const UV008_FRAME_BYTES = 160 * 128 * 2;
export const UV008_REGISTER_NAMES = Object.freeze([
  'GPIO1_DR',
  'GPIO1_EXT_PORTA',
  'GPIO2_EXT_PORTA',
  'GPIO0_EXT_PORTA',
  'TIMER0_CTRL',
  'ADC_DATA_AB',
]);

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const simulatorRoot = resolve(moduleDirectory, '..');

export const defaultUv008EnginePaths = Object.freeze({
  nativeBinary: join(simulatorRoot, 'build/m02/native/qemu-system-cskyv2'),
  wasmModule: join(simulatorRoot, 'build/m02/wasm/qemu-system-cskyv2.js'),
});

const REGISTER_NAME_SET = new Set(UV008_REGISTER_NAMES);
const MAX_FIRMWARE_BYTES = 8 * 1024 * 1024;

function parseDecimalInteger(text) {
  if (!/^[+-]?\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function parseHexInteger(text) {
  const match = /^0x([0-9a-fA-F]+)$/.exec(text);
  if (!match) return null;
  const value = Number.parseInt(match[1], 16);
  return Number.isSafeInteger(value) ? value >>> 0 : null;
}

/**
 * Parse one structured uv008-m02 stdout observation into the camelCase event
 * shape consumed by sessions. Returns null for all non-contract/legacy lines.
 */
export function parseUv008ObservationLine(line) {
  if (typeof line !== 'string') return null;
  const parts = line.trim().split(/\s+/);
  if (parts.length === 7 && parts[0] === 'UV008_INPUT') {
    const tickMs = parseDecimalInteger(parts[1]);
    const seq = parseDecimalInteger(parts[2]);
    const keyMask = parseHexInteger(parts[3]);
    const buttonMask = parseHexInteger(parts[4]);
    const rotarySteps = parseDecimalInteger(parts[5]);
    const volume = parseDecimalInteger(parts[6]);
    if ([tickMs, seq, keyMask, buttonMask, rotarySteps, volume].some(value => value === null)) return null;
    return {
      type: 'input',
      tickMs,
      seq,
      keyMask,
      buttonMask,
      rotarySteps,
      volume,
    };
  }
  if (parts.length === 7 && parts[0] === 'UV008_REG') {
    const tickMs = parseDecimalInteger(parts[1]);
    const seq = parseDecimalInteger(parts[2]);
    const regName = parts[3];
    const address = parseHexInteger(parts[4]);
    const oldValue = parseHexInteger(parts[5]);
    const newValue = parseHexInteger(parts[6]);
    if (tickMs === null || seq === null || address === null || oldValue === null || newValue === null ||
        !REGISTER_NAME_SET.has(regName)) {
      return null;
    }
    return { type: 'register', tickMs, seq, regName, address, oldValue, newValue };
  }
  if (parts.length === 7 && parts[0] === 'UV008_FRAME') {
    const tickMs = parseDecimalInteger(parts[1]);
    const seq = parseDecimalInteger(parts[2]);
    const frameSeq = parseDecimalInteger(parts[3]);
    const pixelsWritten = parseDecimalInteger(parts[4]);
    const nonzeroPixels = parseDecimalInteger(parts[5]);
    const hashMatch = /^(?:0x)?([0-9a-fA-F]{1,8})$/.exec(parts[6]);
    if ([tickMs, seq, frameSeq, pixelsWritten, nonzeroPixels].some(value => value === null) || !hashMatch) {
      return null;
    }
    return {
      type: 'frame',
      tickMs,
      seq,
      frameSeq,
      pixelsWritten,
      nonzeroPixels,
      fbHash: hashMatch[1].toLowerCase().padStart(8, '0'),
    };
  }
  return null;
}

function normalizeMask(value, label) {
  if (!Number.isSafeInteger(value)) throw new TypeError(`${label} must be an integer mask`);
  return value >>> 0;
}

function normalizeRotarySteps(value) {
  if (!Number.isSafeInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
    throw new TypeError('rotarySteps must be a signed 32-bit integer');
  }
  return value | 0;
}

function normalizeVolume(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 32) {
    throw new TypeError('volume must be an integer in the range 0..32');
  }
  return value;
}

function normalizeInputState(state, previous = { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 }) {
  if (!state || typeof state !== 'object') throw new TypeError('UV008 input state must be an object');
  return {
    keyMask: normalizeMask(state.keyMask ?? previous.keyMask, 'keyMask'),
    buttonMask: normalizeMask(state.buttonMask ?? previous.buttonMask, 'buttonMask'),
    rotarySteps: normalizeRotarySteps(state.rotarySteps ?? previous.rotarySteps),
    volume: normalizeVolume(state.volume ?? previous.volume),
  };
}

/** Format the four-column input state consumed by uv008-m02. */
export function formatUv008InputState(state) {
  const normalized = normalizeInputState(state);
  return `${normalized.keyMask} ${normalized.buttonMask} ${normalized.rotarySteps} ${normalized.volume}\n`;
}

/** Build the deterministic icount argument used by both Node engines. */
export function buildUv008IcountArg(icountShift = 0, paced = false) {
  if (!Number.isSafeInteger(icountShift) || icountShift < 0) {
    throw new TypeError('icountShift must be a non-negative integer');
  }
  return `shift=${icountShift},align=off,sleep=${paced === true ? 'on' : 'off'}`;
}

function normalizeImageBytes(imageBytes) {
  let copy;
  if (imageBytes instanceof Uint8Array) {
    copy = new Uint8Array(imageBytes.byteLength);
    copy.set(imageBytes);
  } else if (imageBytes instanceof ArrayBuffer) {
    copy = new Uint8Array(imageBytes.slice(0));
  } else if (ArrayBuffer.isView(imageBytes)) {
    copy = new Uint8Array(imageBytes.byteLength);
    copy.set(new Uint8Array(imageBytes.buffer, imageBytes.byteOffset, imageBytes.byteLength));
  } else {
    throw new TypeError('firmware image must be bytes (Uint8Array, ArrayBuffer, or typed-array view)');
  }
  if (copy.byteLength === 0) throw new Error('firmware image is empty');
  if (copy.byteLength > MAX_FIRMWARE_BYTES) throw new Error('firmware image exceeds 8 MiB');
  return copy;
}

function writeFileAtomic(path, text) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, path);
}

function normalizeScheduleText(schedule) {
  if (schedule === undefined) return undefined;
  if (typeof schedule === 'string') return schedule;
  if (Array.isArray(schedule) && schedule.every(line => typeof line === 'string')) {
    return schedule.length ? `${schedule.join('\n')}\n` : '';
  }
  throw new TypeError('boot option schedule must be schedule text or an array of schedule lines');
}

function normalizeStopTick(stopTickMs) {
  if (stopTickMs === undefined) return undefined;
  if (!Number.isSafeInteger(stopTickMs) || stopTickMs < 0) {
    throw new TypeError('stopTickMs must be a non-negative integer');
  }
  return stopTickMs;
}

function createEventHub() {
  const listeners = {
    input: new Set(),
    board: new Set(),
    register: new Set(),
    frame: new Set(),
    status: new Set(),
    error: new Set(),
    exit: new Set(),
  };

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

function lineSplitter(writeLine) {
  let buffered = '';
  return {
    push(chunk) {
      buffered += chunk;
      let newline;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, newline).replace(/\r$/, '');
        buffered = buffered.slice(newline + 1);
        if (line) writeLine(line);
      }
    },
    flush() {
      if (buffered) {
        writeLine(buffered.replace(/\r$/, ''));
        buffered = '';
      }
    },
  };
}

/**
 * Create a native-QEMU adapter. Each boot receives a fresh temporary directory
 * containing the firmware copy, four-column input file, framebuffer file, and
 * optional deterministic schedule file.
 */
export function createNativeUv008Adapter({
  binaryPath = defaultUv008EnginePaths.nativeBinary,
  tempRoot = tmpdir(),
} = {}) {
  const hub = createEventHub();
  let destroyed = false;
  let current = null;
  let lastImage = null;
  let lastOptions = {};

  function emitObservation(record, line) {
    if (line.startsWith('UV008_BOARD ')) {
      const board = parseFmTxBoardLine(line);
      if (board) hub.emit('board', board);
      return;
    }
    const event = parseUv008ObservationLine(line);
    if (!event) return;
    if (event.type === 'frame') {
      try {
        const data = readFileSync(record.fbPath);
        if (data.byteLength === UV008_FRAME_BYTES) {
          event.rgb565 = new Uint8Array(data);
        } else {
          hub.emit('error', `incomplete native framebuffer frame ${event.frameSeq}: ${data.byteLength} bytes`);
        }
      } catch (error) {
        hub.emit('error', `cannot read native framebuffer for frame ${event.frameSeq}: ${error.message}`);
      }
    }
    hub.emit(event.type, event);
  }

  function cleanupRecord(record) {
    clearTimeout(record.killTimer);
    rmSync(record.tmpDir, { recursive: true, force: true });
  }

  function finalizeClose(record, code, signal) {
    if (record.closeFinalized) return;
    record.closeFinalized = true;
    record.stdoutLines.flush();
    record.stderrLines.flush();
    cleanupRecord(record);
    if (current === record) current = null;
    const payload = { type: 'exited', code, signal };
    if (record.terminateRequested) {
      payload.forced = true;
      payload.reason = 'terminated';
    }
    hub.emit('exit', payload);
  }

  function terminateNativeRecord(record) {
    if (!record || record.closeFinalized) return record?.closePromise ?? Promise.resolve();
    if (!record.terminateRequested) {
      record.terminateRequested = true;
      if (record.child.exitCode === null && !record.child.killed) {
        record.child.kill('SIGTERM');
      }
      record.killTimer = setTimeout(() => {
        if (!record.closeFinalized && record.child.exitCode === null) {
          record.child.kill('SIGKILL');
        }
      }, 1500);
      if (typeof record.killTimer.unref === 'function') record.killTimer.unref();
    }
    return record.closePromise;
  }

  async function boot(imageBytes, options = {}) {
    if (destroyed) throw new Error('native UV008 adapter has been destroyed');
    const image = normalizeImageBytes(imageBytes);
    if (options.fmTxProfile === P03_FM_PROFILE && createHash('sha256').update(image).digest('hex') !== P03_FM_IMAGE_SHA256) {
      throw new Error('P03 FM firmware image SHA-256 mismatch');
    }
    const schedule = normalizeScheduleText(options.schedule);
    const stopTickMs = normalizeStopTick(options.stopTickMs);
    const fmTx = options.fmTxCase === undefined ? null : makeBoardBootFixture(options.fmTxCase, options.fmTxProfile);
    if (current) await terminateNativeRecord(current);
    if (destroyed) throw new Error('native UV008 adapter has been destroyed');
    try {
      accessSync(binaryPath, constants.X_OK);
    } catch {
      throw new Error(`native M02 QEMU executable is not available at ${binaryPath}`);
    }

    mkdirSync(tempRoot, { recursive: true });
    const tmpDir = mkdtempSync(join(tempRoot, 'uv008-m02-node-'));
    const imagePath = join(tmpDir, 'uv008.bin');
    const inputPath = join(tmpDir, 'input');
    const fbPath = join(tmpDir, 'fb.bin');
    const schedulePath = join(tmpDir, 'schedule');
    let child = null;
    try {
      writeFileSync(imagePath, image);
      writeFileAtomic(inputPath, '0 0 0 0\n');
      if (schedule !== undefined) writeFileAtomic(schedulePath, schedule);

      const args = [
        '-M', 'uv008-m02',
        '-nodefaults',
        '-display', 'none',
        '-monitor', 'none',
        '-serial', 'none',
      ];
      if (options.icountShift !== undefined) {
        args.push('-icount', buildUv008IcountArg(options.icountShift, options.paced));
      }
      args.push('-kernel', imagePath);

      const env = {
        ...process.env,
        UV008_INPUT_PATH: inputPath,
        UV008_FB_BIN_PATH: fbPath,
      };
      delete env.UV008_TRX_PROFILE;
      delete env.UV008_FLASH_SEED_PATH;
      delete env.UV008_MIC_FIXTURE_PATH;
      delete env.UV008_ANALOG_FIXTURE_PATH;
      delete env.UV008_M17_RX_PATH;
      delete env.UV008_M17_TX;
      delete env.UV008_TRX_TRACE;
      delete env.UV008_FLASH_TRACE;
      delete env.UV008_MMIO_TRACE;
      if (fmTx) {
        env.UV008_TRX_PROFILE = fmTx.profile;
        if (fmTx.mic) {
          env.UV008_MIC_FIXTURE_PATH = join(tmpDir, 'mic-fixture');
          writeFileSync(env.UV008_MIC_FIXTURE_PATH, fmTx.mic);
        }
        if (fmTx.analog) {
          env.UV008_ANALOG_FIXTURE_PATH = join(tmpDir, 'analog-fixture');
          writeFileSync(env.UV008_ANALOG_FIXTURE_PATH, fmTx.analog);
        }
        if (fmTx.m17Rx) {
          env.UV008_M17_RX_PATH = join(tmpDir, 'm17-rx');
          writeFileSync(env.UV008_M17_RX_PATH, fmTx.m17Rx);
        }
        if (fmTx.m17Tx) env.UV008_M17_TX = '1';
        if (fmTx.flash) {
          env.UV008_FLASH_SEED_PATH = join(tmpDir, 'flash-seed');
          writeFileSync(env.UV008_FLASH_SEED_PATH, fmTx.flash);
        }
      }
      if (schedule !== undefined) env.UV008_SCHEDULE_PATH = schedulePath;
      if (stopTickMs !== undefined) env.UV008_STOP_TICK = String(stopTickMs);

      child = spawn(binaryPath, args, {
        cwd: tmpDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw error;
    }

    const record = {
      child,
      tmpDir,
      inputPath,
      fbPath,
      inputState: { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 },
      stdoutLines: null,
      stderrLines: null,
      closeFinalized: false,
      terminateRequested: false,
      killTimer: null,
      closePromise: null,
    };
    record.stdoutLines = lineSplitter(line => emitObservation(record, line));
    record.stderrLines = lineSplitter(line => hub.emit('error', line));
    record.closePromise = new Promise(resolveClose => {
      child.once('close', (code, signal) => {
        finalizeClose(record, code, signal);
        resolveClose({ code, signal });
      });
    });
    child.once('error', error => {
      hub.emit('error', `native QEMU spawn failed: ${error.message}`);
    });
    child.stdout.on('data', chunk => record.stdoutLines.push(chunk.toString('utf8')));
    child.stderr.on('data', chunk => record.stderrLines.push(chunk.toString('utf8')));

    current = record;
    lastImage = image;
    lastOptions = { ...options };
    hub.emit('status', 'native QEMU booting');
    return record;
  }

  function setInput(state) {
    if (!current || current.closeFinalized || current.child.exitCode !== null) {
      throw new Error('native UV008 QEMU is not running');
    }
    const previous = current.inputState;
    const normalized = normalizeInputState(state, previous);
    writeFileAtomic(current.inputPath, formatUv008InputState(normalized));
    current.inputState = normalized;
  }

  async function reset() {
    if (!lastImage) return undefined;
    return boot(lastImage, lastOptions);
  }

  function destroy() {
    if (destroyed) return Promise.resolve();
    destroyed = true;
    const record = current;
    current = null;
    return record ? terminateNativeRecord(record) : Promise.resolve();
  }

  return {
    boot,
    reset,
    destroy,
    setInput,
    onInput: hub.onInput,
    onBoard: hub.onBoard,
    onRegister: hub.onRegister,
    onFrame: hub.onFrame,
    onStatus: hub.onStatus,
    onError: hub.onError,
    onExit: hub.onExit,
  };
}

/* ------------------------------------------------------------------------ */
/* Node Wasm engine                                                          */
/* ------------------------------------------------------------------------ */

const wasmFactoryCache = new Map();
const wasmWorkerContext = new AsyncLocalStorage();
const activeWasmOwners = new Set();
const unownedWasmWorkers = new Set();

let originalWorkerDescriptor = null;
let trackedWorkerClass = null;
let workerInterceptorUsers = 0;

function soleActiveWasmOwner() {
  return activeWasmOwners.size === 1 ? [...activeWasmOwners][0] : null;
}

/**
 * The Emscripten factory assigns `global.Worker = worker_threads.Worker`
 * every time it is invoked and does not export its PThread object. Installing
 * an accessor before invoking the factory intercepts that assignment without
 * patching Node's built-in worker_threads module. The accessor returns a
 * subclass which records construction in the AsyncLocalStorage owner active
 * when the factory was started. This is process-local and is reverted when the
 * last active UV008 Wasm owner is released.
 */
function installWasmWorkerTracker() {
  if (workerInterceptorUsers++ > 0) return;
  originalWorkerDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const BaseWorker = typeof originalWorkerDescriptor?.value === 'function'
    ? originalWorkerDescriptor.value
    : NodeWorker;
  trackedWorkerClass = class Uv008TrackedWorker extends BaseWorker {
    constructor(...args) {
      super(...args);
      // The global hook is necessarily process-wide while a UV008 module is
      // active, so only Emscripten pthread workers are owned/tracked. Foreign
      // application workers must never be terminated by this adapter.
      const options = args[1];
      const isEmscriptenPthread = options && typeof options === 'object' &&
        (options.workerData === 'em-pthread' || String(options.name || '').startsWith('em-pthread-'));
      if (!isEmscriptenPthread) return;
      const owner = wasmWorkerContext.getStore() ?? soleActiveWasmOwner();
      if (owner && owner.active) {
        owner.workers.add(this);
      } else {
        unownedWasmWorkers.add(this);
      }
    }
  };
  Object.defineProperty(globalThis, 'Worker', {
    configurable: true,
    get() {
      return trackedWorkerClass;
    },
    set() {
      // Emscripten assigns the raw Node Worker constructor here on every
      // factory invocation. Swallowing that assignment is the narrow hook that
      // keeps construction observable without changing worker behavior.
    },
  });
}

function releaseWasmWorkerTracker() {
  if (workerInterceptorUsers === 0) return;
  workerInterceptorUsers--;
  if (workerInterceptorUsers !== 0) return;
  if (originalWorkerDescriptor) {
    Object.defineProperty(globalThis, 'Worker', originalWorkerDescriptor);
  } else {
    delete globalThis.Worker;
  }
  originalWorkerDescriptor = null;
  trackedWorkerClass = null;
}

function releaseWasmOwner(owner) {
  activeWasmOwners.delete(owner);
  releaseWasmWorkerTracker();
}

function loadWasmFactory(wasmModulePath) {
  const key = resolve(wasmModulePath);
  if (!wasmFactoryCache.has(key)) {
    wasmFactoryCache.set(key, import(pathToFileURL(key).href).then(module => module.default));
  }
  return wasmFactoryCache.get(key);
}

function terminateTrackedWorker(worker) {
  unownedWasmWorkers.delete(worker);
  try {
    return Promise.resolve(worker.terminate()).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

/**
 * Create an in-process Node Wasm adapter. The implementation follows the prior
 * M02 Node smoke harness: dynamic import through a file URL, Emscripten module
 * arguments, preRun writes into `/uv008.bin`, `/uv008-input`,
 * `/uv008-schedule`, and `/uv008-stop-tick`, and structured stdout hooks.
 */
export function createWasmUv008Adapter({
  wasmModulePath = defaultUv008EnginePaths.wasmModule,
} = {}) {
  const hub = createEventHub();
  let destroyed = false;
  let current = null;
  let lastImage = null;
  let lastOptions = {};

  function emitWasmObservation(record, line) {
    if (line.startsWith('UV008_BOARD ')) {
      const board = parseFmTxBoardLine(line);
      if (board) hub.emit('board', board);
      return;
    }
    const event = parseUv008ObservationLine(line);
    if (!event) return;
    if (event.type === 'frame' && record.fs) {
      try {
        const data = record.fs.readFile('/uv008-fb.bin');
        if (data.byteLength === UV008_FRAME_BYTES) {
          event.rgb565 = new Uint8Array(data);
        } else {
          hub.emit('error', `incomplete Wasm framebuffer frame ${event.frameSeq}: ${data.byteLength} bytes`);
        }
      } catch (error) {
        hub.emit('error', `cannot read Wasm framebuffer for frame ${event.frameSeq}: ${error.message}`);
      }
    }
    hub.emit(event.type, event);
  }

  async function terminateWasmRecord(record, exitPayload = { type: 'exited', code: null, signal: 'SIGTERM', forced: true }) {
    if (!record) return;
    if (record.terminationPromise) return record.terminationPromise;
    record.active = false;
    releaseWasmOwner(record.owner);
    record.terminationPromise = (async () => {
      const workers = [...record.owner.workers];
      record.owner.workers.clear();
      await Promise.all(workers.map(terminateTrackedWorker));
      if (!activeWasmOwners.size) {
        const unowned = [...unownedWasmWorkers];
        unownedWasmWorkers.clear();
        await Promise.all(unowned.map(terminateTrackedWorker));
      }
      record.fs = null;
      record.module = null;
      if (!record.exitEmitted) {
        record.exitEmitted = true;
        hub.emit('exit', exitPayload);
      }
    })();
    return record.terminationPromise;
  }

  function noteNaturalWasmExit(record, code) {
    if (record.exitEmitted) return;
    void terminateWasmRecord(record, { type: 'exited', code, signal: null });
  }

  function writePendingInput(record) {
    if (record.fs) {
      record.fs.writeFile('/uv008-input', record.pendingInputLine);
    }
  }

  async function boot(imageBytes, options = {}) {
    if (destroyed) throw new Error('Wasm UV008 adapter has been destroyed');
    const image = normalizeImageBytes(imageBytes);
    const schedule = normalizeScheduleText(options.schedule);
    const stopTickMs = normalizeStopTick(options.stopTickMs);
    if (options.fmTxProfile === P02_FM_TX_PROFILE) throw new Error('P02 FM TX is only supported by native QEMU replay');
    if (options.fmTxProfile === P03_FM_PROFILE) throw new Error('P03 FM is only supported by native QEMU replay');
    const fmTx = options.fmTxCase === undefined ? null : makeBoardBootFixture(options.fmTxCase, options.fmTxProfile);
    if (current) await terminateWasmRecord(current);
    if (destroyed) throw new Error('Wasm UV008 adapter has been destroyed');

    hub.emit('status', 'Node Wasm QEMU booting');
    const create = await loadWasmFactory(wasmModulePath);
    if (destroyed) throw new Error('Wasm UV008 adapter has been destroyed');

    const owner = { active: true, workers: new Set() };
    activeWasmOwners.add(owner);
    installWasmWorkerTracker();
    const record = {
      owner,
      active: true,
      module: null,
      fs: null,
      inputState: { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 },
      pendingInputLine: '0 0 0 0\n',
      exitEmitted: false,
      terminationPromise: null,
    };
    current = record;

    const args = [
      '-M', 'uv008-m02',
      '-accel', 'tcg,thread=single',
      '-nodefaults',
      '-display', 'none',
      '-monitor', 'none',
      '-serial', 'none',
    ];
    if (options.icountShift !== undefined) {
      args.push('-icount', buildUv008IcountArg(options.icountShift, options.paced));
    }
    args.push('-kernel', '/uv008.bin');

    const modulePromise = wasmWorkerContext.run(owner, () => create({
      arguments: args,
      locateFile(file) {
        return join(dirname(wasmModulePath), file);
      },
      preRun: [instance => {
        record.fs = instance.FS;
        instance.FS.writeFile('/uv008.bin', image);
        instance.FS.writeFile('/uv008-input', record.pendingInputLine);
        if (schedule !== undefined) instance.FS.writeFile('/uv008-schedule', schedule);
        if (stopTickMs !== undefined) instance.FS.writeFile('/uv008-stop-tick', `${stopTickMs}\n`);
        if (fmTx) {
          instance.FS.writeFile('/uv008-fm-profile-v1', '1');
          if (fmTx.mic) instance.FS.writeFile('/uv008-mic-fixture', fmTx.mic);
          if (fmTx.analog) instance.FS.writeFile('/uv008-analog-fixture', fmTx.analog);
          if (fmTx.m17Rx) instance.FS.writeFile('/uv008-m17-rx', fmTx.m17Rx);
          if (fmTx.m17Tx) instance.FS.writeFile('/uv008-m17-tx', '1');
          if (fmTx.flash) instance.FS.writeFile('/uv008-flash-seed', fmTx.flash);
        }
      }],
      print(line) {
        emitWasmObservation(record, line);
      },
      printErr(line) {
        if (!line || line.includes('__syscall_ppoll') || line.startsWith('warning:') ||
            line.includes('command from terminated worker')) return;
        // Some Emscripten builds report proc_exit on stderr even when their
        // runtime keep-alive settings prevent onExit from firing. Treat that
        // diagnostic as the real process exit as well; current EXIT_RUNTIME
        // builds normally use onExit, and noteNaturalWasmExit is idempotent.
        const exitMatch = /program exited \(with status: (\d+)\)/.exec(line);
        if (exitMatch) {
          noteNaturalWasmExit(record, Number(exitMatch[1]));
          return;
        }
        hub.emit('error', line);
      },
      onAbort(error) {
        hub.emit('error', `Wasm engine aborted: ${error}`);
        // An abort is still process termination. Convert it to a non-forced
        // exit boundary so replay cannot hang, then tear down pthread workers
        // through the same deterministic path used for clean exits.
        void terminateWasmRecord(record, { type: 'exited', code: null, signal: 'SIGABRT' });
      },
      onExit(code) {
        noteNaturalWasmExit(record, code);
      },
      noExitRuntime: false,
    }));

    try {
      record.module = await modulePromise;
    } catch (error) {
      owner.active = false;
      releaseWasmOwner(owner);
      await Promise.all([...owner.workers].map(terminateTrackedWorker));
      owner.workers.clear();
      hub.emit('error', `Wasm engine initialization failed: ${error.message}`);
      if (current === record) current = null;
      throw error;
    }

    if (!record.active) return null;
    writePendingInput(record);
    lastImage = image;
    lastOptions = { ...options };
    hub.emit('status', 'Node Wasm QEMU booted');
    return record;
  }

  function setInput(state) {
    if (!current || !current.active || current.exitEmitted) {
      throw new Error('Node Wasm UV008 engine is not running');
    }
    const previous = current.inputState;
    const normalized = normalizeInputState(state, previous);
    const line = formatUv008InputState(normalized);
    const oldLine = current.pendingInputLine;
    current.pendingInputLine = line;
    try {
      writePendingInput(current);
    } catch (error) {
      current.pendingInputLine = oldLine;
      throw error;
    }
    current.inputState = normalized;
  }

  async function reset() {
    if (!lastImage) return undefined;
    return boot(lastImage, lastOptions);
  }

  async function destroy() {
    if (destroyed) return;
    destroyed = true;
    const record = current;
    current = null;
    await terminateWasmRecord(record);
  }

  return {
    boot,
    reset,
    destroy,
    setInput,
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
 * Create either Node engine adapter. Additional callback properties named
 * onInput/onRegister/onFrame/onStatus/onError/onExit may be supplied in the
 * options object and are registered immediately as a convenience.
 */
export function createNodeUv008Session({
  engine = 'native',
  onInput,
  onRegister,
  onFrame,
  onStatus,
  onError,
  onExit,
  ...engineOptions
} = {}) {
  const adapter = engine === 'native'
    ? createNativeUv008Adapter(engineOptions)
    : engine === 'wasm'
      ? createWasmUv008Adapter(engineOptions)
      : null;
  if (!adapter) throw new Error(`Unknown Node UV008 engine "${engine}"; expected "native" or "wasm"`);
  const callbacks = { onInput, onRegister, onFrame, onStatus, onError, onExit };
  for (const [method, callback] of Object.entries(callbacks)) {
    if (callback !== undefined) adapter[method](callback);
  }
  return adapter;
}
