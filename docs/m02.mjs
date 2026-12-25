import { createUv008NativeSession, createUv008Session } from './runtime/m02/bridge.mjs';
import {
  buttonControlMasks,
  keypadControlMasks,
  normalizeScenario,
} from './runtime/m04/scenario.mjs';
import { createSimulatorSession } from './runtime/m04/session.mjs';

const imageInput = document.querySelector('#image');
const engineSelect = document.querySelector('#engine');
const bootButton = document.querySelector('#boot');
const resetButton = document.querySelector('#reset');
const stopButton = document.querySelector('#stop');
const statusNode = document.querySelector('#status');
const metricsNode = document.querySelector('#metrics');
const canvas = document.querySelector('#lcd');
const context = canvas.getContext('2d', { alpha: false });
const rotaryCcwButton = document.querySelector('#rotary-ccw');
const rotaryCwButton = document.querySelector('#rotary-cw');
const rotaryPosition = document.querySelector('#rotary-position');
const volumeSlider = document.querySelector('#volume-slider');
const volumeValue = document.querySelector('#volume-value');
const scenarioFileInput = document.querySelector('#scenario-file');
const loadDemoScenarioButton = document.querySelector('#load-demo-scenario');
const saveScenarioButton = document.querySelector('#save-scenario');
const replaySpeedSelect = document.querySelector('#replay-speed');
const replayScenarioButton = document.querySelector('#replay-scenario');
const scenarioStatusNode = document.querySelector('#scenario-status');
const registersTable = document.querySelector('#registers');
const timelineScrub = document.querySelector('#timeline-scrub');
const timelineTick = document.querySelector('#timeline-tick');
const timelineLiveButton = document.querySelector('#timeline-live');
const timelineEventsNode = document.querySelector('#timeline-events');

const FRAME_WIDTH = 160;
const FRAME_HEIGHT = 128;
const FRAME_BYTES = FRAME_WIDTH * FRAME_HEIGHT * 2;
const REGISTER_ORDER = [
  'GPIO1_DR',
  'GPIO1_EXT_PORTA',
  'GPIO2_EXT_PORTA',
  'GPIO0_EXT_PORTA',
  'TIMER0_CTRL',
  'ADC_DATA_AB',
];
const REGISTER_ADDRESSES = Object.freeze({
  GPIO1_DR: '0x14100000',
  GPIO1_EXT_PORTA: '0x14100050',
  GPIO2_EXT_PORTA: '0x14110050',
  GPIO0_EXT_PORTA: '0x14020050',
  TIMER0_CTRL: '0x14000008',
  ADC_DATA_AB: '0x140d0030',
});
const REPLAY_ICOUNT_SHIFT = 4;
const REPLAY_TIMEOUT_MS = 180000;
const UI_REFRESH_MS = 80;
const TIMELINE_FULL_EVENT_LIMIT = 5000;
const GPIO1_TIMELINE_SAMPLE_MS = 100;

const imageData = context.createImageData(FRAME_WIDTH, FRAME_HEIGHT);

const metrics = {
  frames: 0,
  pixels: 0,
  nonzero: 0,
  fbHash: '00000000',
  legacyFnv1a: '00000000',
  lastKey: '',
  inputEvents: 0,
  registerEvents: 0,
  frameEvents: 0,
  inputCount: 0,
  registerCount: 0,
  frameCount: 0,
  timelineEventCount: 0,
  tickMs: null,
  currentTickMs: null,
  displayTickMs: null,
  timelineMaxTick: 0,
  scrubbed: false,
  scrubbing: false,
  scrubTick: null,
  rotarySteps: 0,
  volume: 0,
  keyMask: 0,
  buttonMask: 0,
  keyMaskHex: '0x00000000',
  buttonMaskHex: '0x00000000',
  engine: 'wasm',
  powerOn: false,
  replayState: 'idle',
  replaySpeed: null,
  replayReason: null,
  icountShift: REPLAY_ICOUNT_SHIFT,
  lastFrameSeq: 0,
  displayedFrameHash: '00000000',
  displayedFrameTickMs: null,
  firstFrameHashes: [],
  logicalFrameHashes: [],
  scenarioLoaded: false,
  scenarioName: null,
  errorCount: 0,
  lastError: null,
};
globalThis.m02Metrics = metrics;
// Metadata-only timeline access for acceptance harnesses and integration
// tests. Pixel payloads intentionally remain inside the session/frame canvas path.
globalThis.m04TimelineSnapshot = () => {
  if (!session) return [];
  return session.getTimeline().events.map(event => {
    const copy = { ...event };
    delete copy.rgb565;
    return copy;
  });
};

let adapter = null;
let session = null;
let powerOn = false;
let sessionHasImage = false;
let sessionFirmwareFile = null;
let cachedFirmwareFile = null;
let cachedFirmwareBytes = null;
let scenario = null;
let replayBusy = false;
let replayStopTick = null;
let maxObservedTick = null;
let scrubbed = false;
let scrubTick = null;
let scrubRenderDirty = false;
let uiRefreshScheduled = false;
let observedFrameMetadata = [];
let rawFirstFrameHashes = [];
const pendingTimelineEvents = [];
const registerRows = new Map();
const gpio1TimelineSampleTicks = new Map();
const activePhysicalControls = new Set();

function hex32(value) {
  return `0x${(Number(value) >>> 0).toString(16).padStart(8, '0')}`;
}

function numeric(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = value.startsWith('0x') || value.startsWith('0X')
      ? Number.parseInt(value, 16)
      : Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function normalizeFrameHash(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return (value >>> 0).toString(16).padStart(8, '0');
  }
  const text = String(value).replace(/^0x/i, '').toLowerCase();
  return /^[0-9a-f]{1,8}$/.test(text) ? text.padStart(8, '0') : undefined;
}

function fnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function updateMetricsNode() {
  metricsNode.textContent = JSON.stringify(metrics, null, 2);
}

function syncCountMetrics() {
  metrics.inputCount = metrics.inputEvents;
  metrics.registerCount = metrics.registerEvents;
  metrics.frameCount = metrics.frameEvents;
  metrics.frames = metrics.frameEvents;
  metrics.timelineEventCount = metrics.inputEvents + metrics.registerEvents + metrics.frameEvents;
  metrics.tickMs = maxObservedTick;
  metrics.currentTickMs = maxObservedTick;
  metrics.scrubbed = scrubbed;
  metrics.scrubbing = scrubbed;
  metrics.scrubTick = scrubTick;
  metrics.engine = engineKind();
  metrics.powerOn = powerOn;
}

function paintBlackFrame() {
  const rgba = imageData.data;
  for (let i = 0; i < FRAME_WIDTH * FRAME_HEIGHT; i++) {
    const out = i * 4;
    rgba[out] = 0;
    rgba[out + 1] = 0;
    rgba[out + 2] = 0;
    rgba[out + 3] = 255;
  }
  context.putImageData(imageData, 0, 0);
  metrics.pixels = 0;
  metrics.nonzero = 0;
  metrics.fbHash = '00000000';
  metrics.legacyFnv1a = '00000000';
  metrics.displayedFrameHash = '00000000';
  metrics.displayedFrameTickMs = null;
}

function renderFrameToCanvas(frame) {
  const bytes = frame?.rgb565;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < FRAME_BYTES) {
    paintBlackFrame();
    return false;
  }
  const rgba = imageData.data;
  for (let i = 0, j = 0; i < FRAME_WIDTH * FRAME_HEIGHT; i++, j += 2) {
    const p = bytes[j] | (bytes[j + 1] << 8);
    const out = i * 4;
    rgba[out] = ((p >> 11) & 0x1f) * 255 / 31;
    rgba[out + 1] = ((p >> 5) & 0x3f) * 255 / 63;
    rgba[out + 2] = (p & 0x1f) * 255 / 31;
    rgba[out + 3] = 255;
  }
  context.putImageData(imageData, 0, 0);
  metrics.pixels = Math.trunc(numeric(frame.pixels ?? frame.pixelsWritten, 0));
  metrics.nonzero = Math.trunc(numeric(frame.nonzero ?? frame.nonzeroPixels, 0));
  metrics.lastFrameSeq = Math.trunc(numeric(frame.frameSeq ?? frame.frame, 0));
  metrics.fbHash = normalizeFrameHash(frame.fbHash ?? frame.fbHashHex) ?? '00000000';
  metrics.legacyFnv1a = fnv1a(bytes);
  metrics.displayedFrameHash = metrics.fbHash;
  metrics.displayedFrameTickMs = Number.isInteger(frame.tickMs) ? frame.tickMs : null;
  return true;
}

function decodeRegisterSummary(name, entry) {
  switch (name) {
    case 'GPIO1_DR': {
      const bits = (entry.rowScanBits ?? []).map(bit => bit ? '1' : '0').join('');
      const active = (entry.rowsActiveLow ?? []).map((activeRow, index) => activeRow ? `r${index}` : null).filter(Boolean).join(',');
      return `keypad row bits 4-6=${bits || '000'} scan=${entry.rowScan ?? 0}; active-low row(s): ${active || 'none'}`;
    }
    case 'GPIO1_EXT_PORTA':
      return `PTT ${entry.pttPressed ? 'pressed' : 'released'} (bit7 ${entry.pttInputHigh ? 'high' : 'low'}); POWER/BLACK input bit16 ${entry.powerInputHigh ? 'high' : 'low'}`;
    case 'GPIO2_EXT_PORTA': {
      const columns = (entry.columns ?? []).map(level => level ? '1' : '0').join('');
      const closed = (entry.columnsClosed ?? []).map(closedColumn => closedColumn ? 'closed' : 'open').join('/');
      const pressed = [
        entry.topPressed ? 'TOP' : null,
        entry.sk1Pressed ? 'SK1' : null,
        entry.sk2Pressed ? 'SK2' : null,
      ].filter(Boolean).join('+');
      return `column input bits 17-22=${columns || '111111'}; closures=${closed}; pressed side buttons: ${pressed || 'none'}`;
    }
    case 'GPIO0_EXT_PORTA': {
      const quadrature = numeric(entry.rotaryQuadrature, 3) & 0x3;
      return `rotary quadrature bits 14/13=${quadrature.toString(2).padStart(2, '0')} (idle is 11); bit13 ${entry.rotaryBit13High ? 'high' : 'low'}, bit14 ${entry.rotaryBit14High ? 'high' : 'low'}`;
    }
    case 'TIMER0_CTRL':
      return `timer0 ${entry.timerEnabled ? 'enabled' : 'disabled'} (bit0=${entry.enableBit ? 1 : 0})`;
    case 'ADC_DATA_AB':
      return `volume ADC bits 9:0=${entry.volumeCounts ?? 0} (≈${numeric(entry.volumeLevelExact, 0).toFixed(1)}/32); channel1 bits 25:16=${entry.channel1Counts ?? 0}`;
    default:
      return '';
  }
}

function buildRegisterRows() {
  const tbody = registersTable.querySelector('tbody');
  tbody.textContent = '';
  registerRows.clear();
  for (const name of REGISTER_ORDER) {
    const row = document.createElement('tr');
    row.dataset.register = name;
    const heading = document.createElement('th');
    heading.scope = 'row';
    heading.append(document.createTextNode(name));
    const address = document.createElement('span');
    address.className = 'register-address';
    address.textContent = REGISTER_ADDRESSES[name];
    heading.append(address);
    const value = document.createElement('td');
    value.className = 'register-value';
    const decoded = document.createElement('td');
    decoded.className = 'register-decoded';
    const meta = document.createElement('td');
    meta.className = 'register-observation';
    row.append(heading, value, decoded, meta);
    tbody.append(row);
    registerRows.set(name, {
      row,
      value,
      decoded,
      meta,
      currentHex: null,
      flashTimer: null,
    });
  }
}

function registerTransitionsAtTick(name, tick) {
  if (!session || !Number.isInteger(tick)) return [];
  return session.getTimeline({ fromTickMs: tick, toTickMs: tick }).events
    .filter(event => event.type === 'register' && event.regName === name);
}

function updateRegisterTable(registers, atTick = undefined) {
  for (const name of REGISTER_ORDER) {
    const entry = registers[name];
    const parts = registerRows.get(name);
    if (!entry || !parts) continue;
    const hex = entry.hex ?? hex32(entry.value);
    if (parts.currentHex !== hex) {
      parts.currentHex = hex;
      parts.row.classList.remove('changed');
      // Restart the CSS animation even when a register changes on consecutive refreshes.
      void parts.row.offsetWidth;
      parts.row.classList.add('changed');
      clearTimeout(parts.flashTimer);
      parts.flashTimer = setTimeout(() => parts.row.classList.remove('changed'), 600);
    }
    parts.value.textContent = hex;
    parts.decoded.textContent = decodeRegisterSummary(name, entry);
    let observation = entry.observed
      ? `t=${entry.lastTickMs} seq=${entry.lastSeq}`
      : 'baseline (not yet observed)';
    if (Number.isInteger(atTick)) {
      const transitions = registerTransitionsAtTick(name, atTick);
      if (transitions.length) {
        const shown = transitions.slice(0, 4).map(event =>
          `seq${event.seq} ${hex32(event.oldValue)}→${hex32(event.newValue)}`,
        ).join('; ');
        observation += `; ${transitions.length} transition(s) in tick: ${shown}${transitions.length > 4 ? '; …' : ''}`;
        if (name === 'GPIO2_EXT_PORTA' && transitions.some(event =>
          ((event.oldValue >>> 18) & 1) === 0 || ((event.newValue >>> 18) & 1) === 0
        )) {
          observation += '; bit18 active-low press pulse observed';
        }
      }
    }
    parts.meta.textContent = observation;
  }
}

function inputStateFromEvent(event) {
  return {
    keyMask: numeric(event.keyMask, 0) >>> 0,
    buttonMask: numeric(event.buttonMask, 0) >>> 0,
    rotarySteps: numeric(event.rotarySteps, 0) | 0,
    volume: Math.trunc(numeric(event.volume, 0)),
  };
}

function controlStateAtTick(tick) {
  const state = { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 };
  if (!session) return state;
  for (const event of session.getTimeline().events) {
    if (event.type !== 'input' || !Number.isInteger(event.tickMs) || event.tickMs > tick) continue;
    const next = inputStateFromEvent(event);
    state.keyMask = next.keyMask;
    state.buttonMask = next.buttonMask;
    state.rotarySteps = next.rotarySteps;
    state.volume = next.volume;
  }
  return state;
}

function applyControlState(state) {
  for (const control of document.querySelectorAll('[data-control]')) {
    const name = control.dataset.control;
    let pressed = false;
    if (Object.prototype.hasOwnProperty.call(keypadControlMasks, name)) {
      pressed = (state.keyMask & keypadControlMasks[name]) !== 0;
    } else if (Object.prototype.hasOwnProperty.call(buttonControlMasks, name)) {
      pressed = (state.buttonMask & buttonControlMasks[name]) !== 0;
    }
    control.classList.toggle('active', pressed);
    control.setAttribute('aria-pressed', pressed ? 'true' : 'false');
  }
  rotaryPosition.textContent = String(state.rotarySteps);
  volumeSlider.value = String(state.volume);
  volumeValue.textContent = String(state.volume);
  metrics.rotarySteps = state.rotarySteps;
  metrics.volume = state.volume;
  metrics.keyMask = state.keyMask >>> 0;
  metrics.buttonMask = state.buttonMask >>> 0;
  metrics.keyMaskHex = hex32(state.keyMask);
  metrics.buttonMaskHex = hex32(state.buttonMask);
}

function zeroControlState() {
  return { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 };
}

function collapseLogicalFrameHashes(frames) {
  const ordered = [...frames]
    .filter(frame => Number.isInteger(frame.tickMs) && frame.hash)
    .sort((a, b) => (a.tickMs - b.tickMs) || (a.seq - b.seq));
  const groups = [];
  for (const frame of ordered) {
    let group = groups.at(-1);
    if (!group || frame.tickMs - group.lastTickMs > 100) {
      group = { lastTickMs: frame.tickMs, hash: frame.hash };
      groups.push(group);
    }
    group.lastTickMs = frame.tickMs;
    group.hash = frame.hash;
  }
  const seen = new Set();
  const hashes = [];
  for (const group of groups) {
    if (seen.has(group.hash)) continue;
    seen.add(group.hash);
    hashes.push(group.hash);
  }
  return hashes;
}

function trackFrameObservation(event) {
  const hash = normalizeFrameHash(event.fbHash ?? event.fbHashHex);
  if (!hash) return;
  if (!rawFirstFrameHashes.includes(hash)) rawFirstFrameHashes.push(hash);
  observedFrameMetadata.push({
    tickMs: Number.isInteger(event.tickMs) ? event.tickMs : null,
    seq: Number.isInteger(event.seq) ? event.seq : -1,
    hash,
  });
  metrics.firstFrameHashes = [...rawFirstFrameHashes];
  metrics.logicalFrameHashes = collapseLogicalFrameHashes(observedFrameMetadata);
}

function formatTimelineEvent(type, event) {
  const tick = Number.isInteger(event.tickMs) ? event.tickMs : '?';
  const seq = Number.isInteger(event.seq) ? event.seq : '?';
  if (type === 'input') {
    return `input t=${tick} seq=${seq} key=${hex32(event.keyMask)} button=${hex32(event.buttonMask)} rotary=${numeric(event.rotarySteps, 0) | 0} volume=${Math.trunc(numeric(event.volume, 0))}`;
  }
  if (type === 'register') {
    const name = event.regName ?? event.reg ?? event.name ?? 'register';
    return `register t=${tick} seq=${seq} ${name} ${hex32(event.oldValue)}→${hex32(event.newValue)}`;
  }
  const hash = normalizeFrameHash(event.fbHash ?? event.fbHashHex) ?? '????????';
  const frameSeq = event.frameSeq ?? event.frame ?? '?';
  return `frame t=${tick} seq=${seq} frame=${frameSeq} hash=${hash} pixels=${Math.trunc(numeric(event.pixels ?? event.pixelsWritten, 0))}`;
}

function shouldListTimelineEvent(type, event) {
  if (type !== 'register') return true;
  const name = event.regName ?? event.reg ?? event.name;
  if (name !== 'GPIO1_DR') return true;
  // Replay-sized captures are normally only a few thousand entries, so keep
  // them complete. Past the compact-list budget, sample the repetitive row
  // scan while retaining every input, frame, and non-scan register entry.
  if (timelineEventsNode.childElementCount < TIMELINE_FULL_EVENT_LIMIT) return true;
  if (!Number.isInteger(event.tickMs)) return true;
  const previous = gpio1TimelineSampleTicks.get(name);
  if (previous === undefined || event.tickMs - previous >= GPIO1_TIMELINE_SAMPLE_MS) {
    gpio1TimelineSampleTicks.set(name, event.tickMs);
    return true;
  }
  return false;
}

function appendTimelineEvent(type, event) {
  if (!shouldListTimelineEvent(type, event)) return;
  const item = document.createElement('button');
  item.type = 'button';
  item.className = `timeline-event ${type}`;
  item.dataset.type = type;
  item.dataset.tickMs = Number.isInteger(event.tickMs) ? String(event.tickMs) : '0';
  item.dataset.seq = Number.isInteger(event.seq) ? String(event.seq) : '';
  const registerName = event.regName ?? event.reg ?? event.name;
  if (registerName) item.dataset.register = registerName;
  const hash = normalizeFrameHash(event.fbHash ?? event.fbHashHex);
  if (hash) item.dataset.hash = hash;
  item.textContent = formatTimelineEvent(type, event);
  timelineEventsNode.append(item);
}

function flushTimelineEvents() {
  if (!pendingTimelineEvents.length) return;
  const pending = pendingTimelineEvents.splice(0);
  for (const { type, event } of pending) appendTimelineEvent(type, event);
}

function updateTimelineBounds() {
  const stop = replayStopTick ?? 0;
  const maximum = Math.max(maxObservedTick ?? 0, stop);
  timelineScrub.max = String(maximum);
  timelineScrub.disabled = maximum < 1;
  if (!scrubbed) {
    timelineScrub.value = String(maximum);
    timelineTick.textContent = `${maximum} live`;
  } else {
    if (scrubTick !== null && scrubTick > maximum) scrubTick = maximum;
    timelineScrub.value = String(scrubTick ?? 0);
    timelineTick.textContent = `${scrubTick ?? 0} paused`;
  }
  timelineLiveButton.disabled = !scrubbed;
  metrics.timelineMaxTick = maximum;
}

function renderLiveState() {
  if (!session) return;
  updateRegisterTable(session.getRegisters().registers);
  applyControlState(session.getControlState());
  metrics.displayTickMs = maxObservedTick;
  metrics.scrubbed = false;
  metrics.scrubbing = false;
  metrics.scrubTick = null;
}

function renderScrubbedState(tick) {
  if (!session || !Number.isInteger(tick)) return;
  const registers = session.getRegisters(tick).registers;
  updateRegisterTable(registers, tick);
  const frame = session.getFrame(tick);
  if (frame?.rgb565) {
    renderFrameToCanvas(frame);
  } else {
    paintBlackFrame();
  }
  applyControlState(controlStateAtTick(tick));
  metrics.displayTickMs = tick;
  metrics.scrubbed = true;
  metrics.scrubbing = true;
  metrics.scrubTick = tick;
  scrubRenderDirty = false;
}

function refreshUi() {
  uiRefreshScheduled = false;
  flushTimelineEvents();
  updateTimelineBounds();
  if (scrubbed && scrubRenderDirty) {
    renderScrubbedState(scrubTick);
  } else if (!scrubbed) {
    renderLiveState();
  }
  syncCountMetrics();
  updateMetricsNode();
}

function scheduleUiRefresh() {
  if (uiRefreshScheduled) return;
  uiRefreshScheduled = true;
  setTimeout(refreshUi, UI_REFRESH_MS);
}

function noteObservationTick(event) {
  if (!Number.isInteger(event?.tickMs)) return;
  maxObservedTick = maxObservedTick === null ? event.tickMs : Math.max(maxObservedTick, event.tickMs);
}

function observeInput(event) {
  metrics.inputEvents += 1;
  noteObservationTick(event);
  pendingTimelineEvents.push({ type: 'input', event });
  syncCountMetrics();
  scheduleUiRefresh();
}

function observeRegister(event) {
  metrics.registerEvents += 1;
  noteObservationTick(event);
  pendingTimelineEvents.push({ type: 'register', event });
  syncCountMetrics();
  scheduleUiRefresh();
}

function observeFrame(event) {
  metrics.frameEvents += 1;
  noteObservationTick(event);
  trackFrameObservation(event);
  pendingTimelineEvents.push({ type: 'frame', event });
  if (!scrubbed) renderFrameToCanvas(event);
  syncCountMetrics();
  scheduleUiRefresh();
}

function resetObservationCapture({ keepReplayStop = false } = {}) {
  metrics.inputEvents = 0;
  metrics.registerEvents = 0;
  metrics.frameEvents = 0;
  metrics.lastKey = '';
  metrics.lastFrameSeq = 0;
  metrics.firstFrameHashes = [];
  metrics.logicalFrameHashes = [];
  metrics.replayReason = null;
  maxObservedTick = null;
  observedFrameMetadata = [];
  rawFirstFrameHashes = [];
  pendingTimelineEvents.splice(0);
  timelineEventsNode.textContent = '';
  gpio1TimelineSampleTicks.clear();
  scrubbed = false;
  scrubTick = null;
  scrubRenderDirty = false;
  if (!keepReplayStop) replayStopTick = null;
  paintBlackFrame();
  applyControlState(zeroControlState());
  if (session) updateRegisterTable(session.getRegisters(0).registers, 0);
  updateTimelineBounds();
  syncCountMetrics();
  updateMetricsNode();
}

function engineKind() {
  return engineSelect.value === 'native' ? 'native' : 'wasm';
}

function updateActionStates() {
  bootButton.disabled = replayBusy;
  resetButton.disabled = replayBusy || !sessionHasImage;
  stopButton.disabled = replayBusy || !powerOn;
  replayScenarioButton.disabled = replayBusy;
}

function wireAdapterObservationUi(rawAdapter) {
  rawAdapter.onInput(observeInput);
  rawAdapter.onRegister(observeRegister);
  rawAdapter.onFrame(observeFrame);
  rawAdapter.onStatus(message => {
    metrics.status = typeof message === 'string' ? message : String(message);
    statusNode.textContent = metrics.status;
    scheduleUiRefresh();
  });
  rawAdapter.onError(message => {
    metrics.errorCount += 1;
    metrics.lastError = typeof message === 'string' ? message : String(message);
    statusNode.textContent = `error: ${metrics.lastError}`;
    scheduleUiRefresh();
  });
  rawAdapter.onExit(payload => {
    metrics.lastExitCode = payload?.code ?? null;
    if (payload?.forced === true) {
      // A forced close belongs to the superseded boot. Clear any late events
      // from it without discarding the replacement replay's stop-tick range.
      resetObservationCapture({ keepReplayStop: true });
    } else {
      powerOn = false;
      updateActionStates();
    }
    scheduleUiRefresh();
  });
}

function createSession(kind) {
  const rawAdapter = kind === 'native' ? createUv008NativeSession() : createUv008Session();
  adapter = rawAdapter;
  const simulatorSession = createSimulatorSession(rawAdapter);
  wireAdapterObservationUi(rawAdapter);
  return simulatorSession;
}

function replaceSession(kind = engineKind()) {
  if (session) {
    try {
      session.destroy();
    } catch {
      // A replaced UI session is already being discarded.
    }
  }
  session = createSession(kind);
  powerOn = false;
  sessionHasImage = false;
  sessionFirmwareFile = null;
  replayBusy = false;
  resetObservationCapture();
  updateActionStates();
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

async function readSelectedFirmware() {
  const file = imageInput.files?.[0];
  if (!file) return null;
  if (cachedFirmwareFile === file && cachedFirmwareBytes) return cachedFirmwareBytes;
  cachedFirmwareBytes = new Uint8Array(await file.arrayBuffer());
  cachedFirmwareFile = file;
  return cachedFirmwareBytes;
}

async function bootFromReset() {
  await engineReady;
  if (!selectedEngineIsUsable()) {
    statusNode.textContent = 'error: crossOriginIsolated is false — Wasm requires HTTPS or localhost with COOP/COEP headers';
    return;
  }
  const bytes = await readSelectedFirmware();
  if (!bytes) {
    statusNode.textContent = 'select a firmware image first';
    return;
  }
  bootButton.disabled = true;
  try {
    resetObservationCapture();
    const bootResult = session.boot(bytes);
    if (bootResult && typeof bootResult.then === 'function') await bootResult;
    powerOn = true;
    sessionHasImage = true;
    sessionFirmwareFile = imageInput.files?.[0] ?? null;
    statusNode.textContent = 'boot requested';
  } catch (error) {
    statusNode.textContent = `error: ${error.message}`;
  } finally {
    updateActionStates();
  }
}

function resetPower() {
  if (!session || !sessionHasImage) return;
  resetObservationCapture();
  session.reset();
  powerOn = true;
  statusNode.textContent = 'reset requested';
  updateActionStates();
}

function stopPower() {
  const kind = engineKind();
  replaceSession(kind);
  powerOn = false;
  statusNode.textContent = 'stopped (power off)';
  updateActionStates();
  updateMetricsNode();
}

function setLiveControl(controlName, pressedOrValue) {
  if (!session) return;
  try {
    const result = session.setControl(controlName, pressedOrValue);
    metrics.lastKey = controlName;
    applyControlState(result.state);
    scheduleUiRefresh();
  } catch (error) {
    metrics.errorCount += 1;
    metrics.lastError = error.message;
    statusNode.textContent = `error: ${error.message}`;
    updateMetricsNode();
  }
}

function press(control) {
  if (activePhysicalControls.has(control.id)) return;
  activePhysicalControls.add(control.id);
  const name = control.dataset.control;
  if (name) setLiveControl(name, true);
}

function release(control) {
  if (!activePhysicalControls.has(control.id)) return;
  activePhysicalControls.delete(control.id);
  const name = control.dataset.control;
  if (name) setLiveControl(name, false);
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

rotaryCcwButton.addEventListener('click', () => setLiveControl('ROTARY_CCW', 1));
rotaryCwButton.addEventListener('click', () => setLiveControl('ROTARY_CW', 1));
volumeSlider.addEventListener('input', () => {
  setLiveControl('VOLUME', Number(volumeSlider.value));
});

function describeScenario(loaded) {
  return `${loaded.name}: ${loaded.inputs.length} input(s), stopTickMs=${loaded.stopTickMs}`;
}

function setLoadedScenario(loaded, source) {
  scenario = loaded;
  metrics.scenarioLoaded = true;
  metrics.scenarioName = loaded.name;
  scenarioStatusNode.textContent = `${source}: ${describeScenario(loaded)}`;
  updateMetricsNode();
}

async function loadScenarioFile(file) {
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    setLoadedScenario(normalizeScenario(parsed), `loaded ${file.name}`);
  } catch (error) {
    scenario = null;
    metrics.scenarioLoaded = false;
    metrics.scenarioName = null;
    scenarioStatusNode.textContent = `scenario error: ${error.message}`;
    updateMetricsNode();
  }
}

scenarioFileInput.addEventListener('change', () => {
  void loadScenarioFile(scenarioFileInput.files?.[0]);
});

loadDemoScenarioButton.addEventListener('click', async () => {
  try {
    const response = await fetch('./runtime/m04/menu-ok-scenario.json');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    setLoadedScenario(normalizeScenario(await response.json()), 'loaded M04 demo scenario');
  } catch (error) {
    scenarioStatusNode.textContent = `scenario error: ${error.message}`;
  }
});

saveScenarioButton.addEventListener('click', () => {
  if (!session) return;
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const json = session.exportScenarioJson(`uv008-recorded-${stamp}`);
    const exported = JSON.parse(json);
    // Kept as a small diagnostic/test hook in addition to the real download.
    globalThis.m04LastExportedScenarioJson = json;
    metrics.exportedScenario = {
      schemaVersion: exported.schemaVersion,
      inputCount: exported.inputs.length,
      stopTickMs: exported.stopTickMs,
    };
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `uv008-recorded-${stamp}.json`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    scenarioStatusNode.textContent = `saved recorded scenario (${exported.inputs.length} input(s))`;
    updateMetricsNode();
  } catch (error) {
    scenarioStatusNode.textContent = `export error: ${error.message}`;
  }
});

async function ensureSessionPrimedWithSelectedImage() {
  const file = imageInput.files?.[0] ?? null;
  if (sessionHasImage && sessionFirmwareFile === file) return;
  const bytes = await readSelectedFirmware();
  if (!bytes) throw new Error('select a firmware image first');
  const bootResult = session.boot(bytes);
  if (bootResult && typeof bootResult.then === 'function') await bootResult;
  sessionHasImage = true;
  sessionFirmwareFile = file;
  powerOn = true;
}

replayScenarioButton.addEventListener('click', async () => {
  await engineReady;
  if (!scenario) {
    scenarioStatusNode.textContent = 'load a scenario before replay';
    return;
  }
  if (!selectedEngineIsUsable()) {
    statusNode.textContent = 'error: crossOriginIsolated is false — Wasm requires HTTPS or localhost with COOP/COEP headers';
    return;
  }
  replayScenarioButton.disabled = true;
  replayBusy = true;
  updateActionStates();
  try {
    await ensureSessionPrimedWithSelectedImage();
    resetObservationCapture();
    replayStopTick = scenario.stopTickMs;
    powerOn = true;
    metrics.replayState = 'running';
    metrics.replaySpeed = replaySpeedSelect.value;
    metrics.replayReason = null;
    statusNode.textContent = `replaying ${scenario.name} (${replaySpeedSelect.value === 'normal' ? 'Normal 1x' : 'Accelerated'})`;
    updateTimelineBounds();
    updateMetricsNode();
    const result = await session.replayScenario(scenario, {
      speed: replaySpeedSelect.value,
      icountShift: REPLAY_ICOUNT_SHIFT,
      timeoutMs: REPLAY_TIMEOUT_MS,
    });
    metrics.replayState = 'complete';
    metrics.replayReason = result.reason;
    statusNode.textContent = `replay complete: ${result.reason}; ${result.events.length} event(s)`;
    scenarioStatusNode.textContent = `replayed ${describeScenario(scenario)}`;
  } catch (error) {
    metrics.replayState = 'error';
    metrics.replayReason = null;
    metrics.errorCount += 1;
    metrics.lastError = error.message;
    statusNode.textContent = `replay error: ${error.message}`;
  } finally {
    replayBusy = false;
    updateActionStates();
    scheduleUiRefresh();
  }
});

function scrubToTick(tick) {
  if (!session || !Number.isSafeInteger(tick) || tick < 0) return;
  scrubbed = true;
  scrubTick = tick;
  scrubRenderDirty = true;
  renderScrubbedState(tick);
  updateTimelineBounds();
  syncCountMetrics();
  updateMetricsNode();
}

timelineScrub.addEventListener('input', () => {
  scrubToTick(Number(timelineScrub.value));
});

timelineEventsNode.addEventListener('click', event => {
  const item = event.target.closest('.timeline-event');
  if (!item) return;
  scrubToTick(Number(item.dataset.tickMs));
});

timelineLiveButton.addEventListener('click', () => {
  scrubbed = false;
  scrubTick = null;
  scrubRenderDirty = false;
  const frame = session?.getFrame();
  if (frame?.rgb565) renderFrameToCanvas(frame);
  renderLiveState();
  updateTimelineBounds();
  syncCountMetrics();
  updateMetricsNode();
});

engineSelect.addEventListener('change', () => {
  replaceSession();
  statusNode.textContent = `engine: ${engineKind()}`;
});

bootButton.addEventListener('click', () => {
  void bootFromReset();
});
resetButton.addEventListener('click', resetPower);
stopButton.addEventListener('click', stopPower);

imageInput.addEventListener('change', () => {
  cachedFirmwareFile = null;
  cachedFirmwareBytes = null;
});

buildRegisterRows();
paintBlackFrame();
applyControlState(zeroControlState());
updateTimelineBounds();
syncCountMetrics();
updateMetricsNode();
const engineReady = configureEngines();
