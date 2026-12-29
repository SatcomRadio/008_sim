import { createUv008NativeSession, createUv008Session } from './runtime/m02/bridge.mjs';
import {
  buttonControlMasks,
  keypadControlMasks,
  normalizeScenario,
} from './runtime/m04/scenario.mjs';
import { createSimulatorSession } from './runtime/m04/session.mjs';
import {
  TX_WATERFALL_BIN_COUNT,
  validateTxConfig,
} from './runtime/m04/tx-model.mjs';
import { createTxMicrophoneInput } from './mic-input.mjs';
import { FM_TX_SCENARIO_VERSION } from './runtime/m04/fm-tx-validation.mjs';

const imageInput = document.querySelector('#image');
const engineSelect = document.querySelector('#engine');
const bootButton = document.querySelector('#boot');
const resetButton = document.querySelector('#reset');
const stopButton = document.querySelector('#stop');
const statusNode = document.querySelector('#status');
const engineState = document.querySelector('#engine-state');
const powerState = document.querySelector('#power-state');
const viewState = document.querySelector('#view-state');
const frameInfo = document.querySelector('#frame-info');
const previewInfo = document.querySelector('#preview-info');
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
const replaySpeedSelect = document.querySelector('#replay-speed');
const replayScenarioButton = document.querySelector('#replay-scenario');
const scenarioStatusNode = document.querySelector('#scenario-status');
const fmValidationStatusNode = document.querySelector('#fm-validation-status');
const playFixtureAudioButton = document.querySelector('#play-fixture-audio');
const fixtureAudioStatusNode = document.querySelector('#fixture-audio-status');
const fmValidationCapture = document.querySelector('#fm-validation-capture');
const fmValidationContext = fmValidationCapture.getContext('2d');
const fmValidationFrequency = document.querySelector('#fm-validation-frequency');
const fmValidationFrequencyContext = fmValidationFrequency.getContext('2d');
const registersTable = document.querySelector('#registers');
const timelineScrub = document.querySelector('#timeline-scrub');
const timelineTick = document.querySelector('#timeline-tick');
const timelineLiveButton = document.querySelector('#timeline-live');
const timelineRecordButton = document.querySelector('#timeline-record');
const timelineRecordingStatus = document.querySelector('#timeline-recording-status');
const timelineEventsNode = document.querySelector('#timeline-events');
const txCenterInput = document.querySelector('#tx-center');
const txBandwidthInput = document.querySelector('#tx-bandwidth');
const txPowerInput = document.querySelector('#tx-power');
const txAudioFixtureSelect = document.querySelector('#tx-audio-fixture');
const txSensitivityInput = document.querySelector('#tx-sensitivity');
const txModelStatus = document.querySelector('#tx-model-status');
const micEnableButton = document.querySelector('#mic-enable');
const micDisableButton = document.querySelector('#mic-disable');
const micStateOutput = document.querySelector('#mic-state');
const liveFmMicCheckbox = document.querySelector('#live-fm-mic');
const liveMicStatus = document.querySelector('#live-mic-status');
const txMeter = document.querySelector('#tx-meter');
const txActiveState = document.querySelector('#tx-active-state');
const txWaterfallCanvas = document.querySelector('#tx-waterfall');
const txWaterfallContext = txWaterfallCanvas.getContext('2d', { alpha: false });
const txAudioCanvas = document.querySelector('#tx-audio-lane');
const txAudioContext = txAudioCanvas.getContext('2d', { alpha: false });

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
const FIRMWARE_REPLAY_TIMEOUT_MS = 360000;
const UI_REFRESH_MS = 80;
const TIMELINE_FULL_EVENT_LIMIT = 5000;
const GPIO1_TIMELINE_SAMPLE_MS = 100;
const TX_WATERFALL_ROWS = 138;
const TX_PREVIEW_Y = 142;
const TX_AUDIO_WINDOW_MS = 1000;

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
  txModeled: false,
  txActive: false,
  txRows: 0,
  txTransitions: 0,
  txCenterHz: null,
  txBandwidthHz: null,
  txRelativePower: null,
  txAudioFixtureId: null,
  txAudioBlocks: 0,
  txAudioSamples: 0,
  micState: 'disabled',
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
globalThis.m05TransmitSnapshot = (tickMs = undefined) => session?.getTransmit?.({
  throughTickMs: tickMs ?? maxObservedTick ?? 0,
}) ?? null;

let adapter = null;
let session = null;
let powerOn = false;
let sessionHasImage = false;
let sessionFirmwareFile = null;
let cachedFirmwareFile = null;
let cachedFirmwareBytes = null;
let scenario = null;
let replayBusy = false;
let bootBusy = false;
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
const activePhysicalControls = new Map();
let pttLocalHeld = false;
let pttBurstSerial = 0;
let microphoneState = 'disabled';
let microphoneInput = null;
let fixturePlayback = null;
let bootedLiveFmMic = false;
let liveMicStatusTimer = null;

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

function renderFmValidationCapture(validation) {
  fmValidationCapture.hidden = !validation;
  if (!validation) return;
  const { width, height } = fmValidationCapture;
  const start = Math.max(0, validation.throughTickMs - 500);
  fmValidationContext.fillStyle = '#02070b';
  fmValidationContext.fillRect(0, 0, width, height);
  fmValidationContext.fillStyle = '#5bd3ff';
  for (const event of validation.observations) {
    if (event.kind !== 'fixture-output' || event.tickMs < start) continue;
    fmValidationContext.fillRect(Math.floor((event.tickMs - start) * (width - 1) / 500), 6, 1, 24);
  }
  fmValidationContext.fillStyle = '#9fb1ba';
  fmValidationContext.font = '11px monospace';
  fmValidationContext.fillText(`Fixture output only | ${start}..${validation.throughTickMs} ms`, 8, height - 8);
}

function renderFmValidationFrequency(validation) {
  fmValidationFrequency.hidden = !validation || Boolean(validation.mode);
  if (fmValidationFrequency.hidden) return;
  const ctx = fmValidationFrequencyContext;
  const { width, height } = fmValidationFrequency;
  const windowMs = 500;
  const start = Math.max(0, validation.throughTickMs - windowMs);
  const left = 74;
  const plotHeight = height - 24;
  const minHz = 144_000_000;
  const maxHz = 144_256_000;
  let low;
  let high;
  ctx.fillStyle = '#02070b';
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = '#30414c';
  ctx.strokeRect(left + 0.5, 0.5, width - left - 1, plotHeight - 1);
  ctx.fillStyle = '#9fb1ba';
  ctx.font = '11px monospace';
  ctx.fillText('144.256', 4, 11);
  ctx.fillText('144.000', 4, plotHeight - 2);
  ctx.fillText(`MHz | ${start}..${validation.throughTickMs} ms | center only; power unknown`, 4, height - 7);
  ctx.fillStyle = '#5bd3ff';
  let centerHz;
  for (const event of validation.observations) {
    if (event.device === 'trx' && event.kind === 'reg-write') {
      if (event.reg === 0x38) low = event.newValue;
      if (event.reg === 0x39) high = event.newValue;
    }
    if (event.kind !== 'fixture-output' || event.tickMs < start || low === undefined || high === undefined) continue;
    const hz = (high * 65536 + low) * 10;
    centerHz = hz;
    if (hz < minHz || hz > maxHz) continue;
    const x = left + Math.floor((event.tickMs - start) * (width - left - 1) / windowMs);
    const y = plotHeight - 2 - Math.round((hz - minHz) * (plotHeight - 3) / (maxHz - minHz));
    ctx.fillRect(x, y, 1, 1);
  }
  setText(document.querySelector('#frequency-info'), centerHz === undefined
    ? 'No center observed in this window.'
    : `Last observed center: ${centerHz} Hz through ${validation.throughTickMs} ms.`);
}

function closeFixturePlaybackResources(playback) {
  if (!playback) return;
  if (playback.source) {
    if (playback.started) {
      try {
        playback.source.stop();
      } catch {
        // Source cleanup is best effort during reset or navigation.
      }
    }
    try {
      playback.source.disconnect();
    } catch {
      // Source cleanup is best effort during reset or navigation.
    }
  }
  try {
    const closing = playback.context.close();
    if (closing && typeof closing.catch === 'function') closing.catch(() => {});
  } catch {
    // AudioContext cleanup is best effort during reset or navigation.
  }
}

function stopFixturePlayback() {
  const playback = fixturePlayback;
  fixturePlayback = null;
  fixtureAudioStatusNode.textContent = '';
  closeFixturePlaybackResources(playback);
}

function finishFixturePlayback(playback) {
  if (fixturePlayback !== playback) return;
  fixturePlayback = null;
  fixtureAudioStatusNode.textContent = 'completed captured M17 RX audio';
  closeFixturePlaybackResources({ ...playback, started: false });
}

async function playFixtureAudio() {
  const validation = session?.getValidation({ throughTickMs: scrubbed ? scrubTick : undefined });
  if (validation?.schemaVersion !== 'uv008.m17-rx-validation.v1' || validation.verdict !== 'pass') return;
  const blocks = validation.observations.filter(event =>
    event.kind === 'fixture-output' && event.port === 'speaker-out' && typeof event.pcmHex === 'string');
  if (!blocks.length) return;

  stopFixturePlayback();
  let playback = null;
  try {
    const AudioContextConstructor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!AudioContextConstructor) throw new Error('AudioContext is unavailable');
    const context = new AudioContextConstructor();
    playback = { context, source: null, started: false };
    fixturePlayback = playback;
    const buffer = context.createBuffer(1, blocks.length * 8, 8000);
    const channel = buffer.getChannelData(0);
    let index = 0;
    for (const block of blocks) {
      const hex = block.pcmHex;
      for (let i = 0; i + 3 < hex.length; i += 4) {
        const word = Number.parseInt(hex.slice(i + 2, i + 4) + hex.slice(i, i + 2), 16);
        channel[index++] = ((word << 16) >> 16) / 32768;
      }
    }

    fixtureAudioStatusNode.textContent = 'playing captured M17 RX audio';
    await context.resume();
    if (fixturePlayback !== playback) return;
    const source = context.createBufferSource();
    playback.source = source;
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = () => finishFixturePlayback(playback);
    source.start();
    playback.started = true;
  } catch (error) {
    if (fixturePlayback === playback) {
      fixturePlayback = null;
      fixtureAudioStatusNode.textContent = 'fixture audio could not play';
    }
    closeFixturePlaybackResources(playback);
  }
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function updateSessionIndicators() {
  setText(engineState, engineKind() === 'native' ? 'Native QEMU' : 'Wasm');
  setText(powerState, powerOn ? 'Power on' : 'Power off');
  powerState.classList.toggle('on', powerOn);
  setText(viewState, scrubbed ? 'Scrubbing' : 'Live');
  viewState.classList.toggle('paused', scrubbed);
}

function updateMetricsNode() {
  const diagnostics = session?.getDiagnostics?.();
  metrics.retainedLiveInputs = diagnostics?.retainedLiveInputs ?? 0;
  metrics.retainedFrameSnapshots = diagnostics?.retainedFrameSnapshots ?? 0;
  metrics.pendingInputEchoes = diagnostics?.pendingInputEchoes ?? 0;
  metrics.recording = session?.getRecording?.() ?? null;
  updateSessionIndicators();
  setText(frameInfo, metrics.displayedFrameTickMs === null ? '160 × 128 · No frame'
    : `Frame ${metrics.displayedFrameHash} · ${metrics.displayedFrameTickMs} ms`);
  renderLiveMicStatus();
  const validation = session?.getValidation({ throughTickMs: scrubbed ? scrubTick : undefined });
  const analogRx = validation?.schemaVersion === 'uv008.analog-rx-validation.v1';
  const m17Rx = validation?.schemaVersion === 'uv008.m17-rx-validation.v1';
  const m17Tx = validation?.direction === 'tx';
  metrics.fmValidation = validation?.schemaVersion === 'uv008.fm-tx-validation.v1' ? { verdict: validation.verdict, caseId: validation.caseId, throughTickMs: validation.throughTickMs, firmwareTxActive: validation.firmwareTxActive, outputSamples: validation.outputSamples } : null;
  metrics.analogRxValidation = analogRx ? { verdict: validation.verdict, caseId: validation.caseId, throughTickMs: validation.throughTickMs, firmwareRxActive: validation.firmwareRxActive, outputSamples: validation.outputSamples } : null;
  metrics.m17RxValidation = m17Rx ? { verdict: validation.verdict, caseId: validation.caseId, throughTickMs: validation.throughTickMs, firmwareRxActive: validation.firmwareRxActive, outputSamples: validation.outputSamples } : null;
  metrics.m17TxValidation = m17Tx ? { verdict: validation.verdict, caseId: validation.caseId, throughTickMs: validation.throughTickMs, firmwareTxActive: validation.firmwareTxActive, outputSymbols: validation.outputSymbols } : null;
  playFixtureAudioButton.disabled = !m17Rx || validation.verdict !== 'pass' || validation.outputSamples === 0;
  if (m17Tx) {
    fmValidationStatusNode.textContent = `PTT request: ${(controlStateAtTick(validation.throughTickMs).buttonMask & buttonControlMasks.PTT) ? 'held' : 'released'}. Firmware M17 TX: ${validation.firmwareTxActive ? 'active' : 'inactive'}. Fixture: ${validation.verdict}; ${validation.outputSymbols} symbols through tick ${validation.throughTickMs}${validation.firstMismatch ? ` (${validation.firstMismatch.assertion})` : ''}. Firmware FM TX: not run. FM RX: not run. AM RX: not run. M17 RX: not run.`;
  } else if (analogRx || m17Rx) {
    const mode = validation.mode.toUpperCase();
    const otherRx = validation.mode === 'fm' ? 'AM RX: not run. M17 RX: not run.'
      : validation.mode === 'am' ? 'FM RX: not run. M17 RX: not run.'
        : 'FM RX: not run. AM RX: not run.';
    fmValidationStatusNode.textContent = `${mode} RX route: ${validation.firmwareRxActive ? 'active' : 'inactive'}. Fixture: ${validation.verdict}; ${validation.outputSamples} samples through tick ${validation.throughTickMs}${validation.firstMismatch ? ` (${validation.firstMismatch.assertion})` : ''}. Firmware FM TX: not run. ${otherRx} M17 TX: not run.`;
  } else {
    fmValidationStatusNode.textContent = validation
      ? `PTT request: ${(controlStateAtTick(validation.throughTickMs).buttonMask & buttonControlMasks.PTT) ? 'held' : 'released'}. Firmware FM TX: ${validation.firmwareTxActive ? 'active' : 'inactive'}. Fixture: ${validation.verdict}; ${validation.outputSamples} samples through tick ${validation.throughTickMs}${validation.firstMismatch ? ` (${validation.firstMismatch.assertion})` : ''}. FM RX: not run. AM RX: not run. M17 RX: not run. M17 TX: not run.`
      : 'Firmware FM TX: not run. FM RX: not run. AM RX: not run. M17 RX: not run. M17 TX: not run.';
  }
  renderFmValidationCapture(validation);
  renderFmValidationFrequency(validation);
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
  const baseline = session?.getRecordingBaselineControls?.();
  const recording = session?.getRecording?.();
  const state = baseline && recording && tick >= recording.startTickMs
    ? { ...baseline }
    : { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 };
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

function timelineBounds() {
  const interval = session?.getRecording?.() ?? null;
  const minimum = interval?.startTickMs ?? 0;
  const maximum = interval
    ? (interval.endTickMs ?? Math.max(minimum, maxObservedTick ?? 0))
    : replayStopTick === null
      ? 0
      : Math.max(replayStopTick, maxObservedTick ?? 0);
  return { interval, minimum, maximum };
}

function updateTimelineBounds() {
  const { interval, minimum, maximum } = timelineBounds();
  timelineScrub.min = String(minimum);
  timelineScrub.max = String(maximum);
  timelineScrub.disabled = maximum <= minimum;
  const liveTick = maxObservedTick ?? maximum;
  if (!scrubbed) {
    timelineScrub.value = String(maximum);
    timelineTick.textContent = `${liveTick} live`;
  } else {
    if (scrubTick !== null) scrubTick = Math.min(maximum, Math.max(minimum, scrubTick));
    timelineScrub.value = String(scrubTick ?? minimum);
    timelineTick.textContent = `${scrubTick ?? minimum} paused`;
  }
  timelineLiveButton.disabled = !scrubbed;
  if (interval?.active === true) {
    setText(timelineRecordingStatus, `Recording from ${minimum} ms`);
  } else if (interval) {
    setText(timelineRecordingStatus, `Recorded ${minimum}–${maximum} ms (inspection only)`);
  } else if (replayStopTick !== null) {
    setText(timelineRecordingStatus, 'Scenario replay');
  } else {
    setText(timelineRecordingStatus, 'Recording off');
  }
  metrics.timelineMaxTick = maximum;
}

function readTransmitSettingsFromUi() {
  return {
    mode: 'modeled',
    centerHz: Number(txCenterInput.value),
    bandwidthHz: Number(txBandwidthInput.value),
    relativePower: Number(txPowerInput.value),
    audioFixtureId: txAudioFixtureSelect.value || null,
  };
}

function transmitEditorConfigValid() {
  try {
    validateTxConfig(readTransmitSettingsFromUi());
    return true;
  } catch {
    return false;
  }
}

function updateTransmitEditorState() {
  const projection = session?.getTransmit?.() ?? null;
  const busy = replayBusy || projection?.active === true || pttLocalHeld;
  for (const control of [txCenterInput, txBandwidthInput, txPowerInput, txAudioFixtureSelect]) {
    control.disabled = busy;
  }
  if (busy) setText(txModelStatus, 'settings locked while TX/replay is active');
  else if (txModelStatus.textContent.startsWith('settings locked')) setText(txModelStatus, 'settings editable');
}

function applyTransmitSettings({ quiet = false } = {}) {
  if (!session) return null;
  try {
    const applied = session.setTransmitConfig(readTransmitSettingsFromUi());
    if (!quiet) {
      txModelStatus.textContent = `model ${applied.centerHz} Hz / ${applied.bandwidthHz} Hz / ${applied.relativePower}`;
    }
    updateTransmitEditorState();
    return applied;
  } catch (error) {
    txModelStatus.textContent = `model settings: ${error.message}`;
    updateTransmitEditorState();
    return null;
  }
}

function transmitProjectionAt(tick) {
  if (!session) return null;
  try {
    return session.getTransmit({ throughTickMs: Math.max(0, tick ?? 0) });
  } catch {
    return null;
  }
}

function spectrumColor(level, preview = false) {
  if (level <= 0) return preview ? 'rgba(40, 80, 92, 0.35)' : '#02070b';
  if (level >= 80) return preview ? 'rgba(255, 224, 112, 0.72)' : '#ffe070';
  if (level >= 50) return preview ? 'rgba(255, 157, 82, 0.68)' : '#ff9d52';
  if (level >= 25) return preview ? 'rgba(91, 211, 255, 0.62)' : '#5bd3ff';
  return preview ? 'rgba(64, 142, 190, 0.58)' : '#408ebe';
}

function drawSpectrumRow(context, y, bins, { preview = false, height = 1 } = {}) {
  const width = txWaterfallCanvas.width / TX_WATERFALL_BIN_COUNT;
  for (let index = 0; index < TX_WATERFALL_BIN_COUNT; index++) {
    const level = bins[index] ?? 0;
    if (!preview && level <= 0) continue;
    context.fillStyle = spectrumColor(level, preview);
    context.fillRect(index * width, y, Math.ceil(width), height);
  }
}

function renderTxWaterfall(transmit, tick, { preview = false } = {}) {
  const context = txWaterfallContext;
  const width = txWaterfallCanvas.width;
  const height = txWaterfallCanvas.height;
  context.fillStyle = '#02070b';
  context.fillRect(0, 0, width, height);
  context.strokeStyle = '#30414c';
  context.strokeRect(0.5, 0.5, width - 1, height - 1);

  if (!transmit) {
    context.fillStyle = '#7f96a3';
    context.font = '12px system-ui, sans-serif';
    context.fillText('TX model inactive for this session/scenario', 10, 22);
    txActiveState.textContent = 'not modeled';
    return;
  }

  const rows = transmit.rows.slice(-TX_WATERFALL_ROWS);
  const firstY = TX_WATERFALL_ROWS - rows.length;
  rows.forEach((row, index) => {
    drawSpectrumRow(context, firstY + index, row.bins);
  });

  context.fillStyle = '#071015';
  context.fillRect(0, TX_PREVIEW_Y, width, height - TX_PREVIEW_Y);
  context.strokeStyle = '#536774';
  context.beginPath();
  context.moveTo(0, TX_PREVIEW_Y + 0.5);
  context.lineTo(width, TX_PREVIEW_Y + 0.5);
  context.stroke();

  const latestRow = rows.at(-1);
  if (preview && transmit.active && latestRow) {
    context.save();
    context.setLineDash([4, 3]);
    drawSpectrumRow(context, TX_PREVIEW_Y + 3, latestRow.bins, { preview: true, height: 9 });
    context.restore();
    txActiveState.textContent = 'active preview (not committed)';
  } else {
    txActiveState.textContent = transmit.active ? 'active' : 'inactive';
  }

  context.fillStyle = '#9fb1ba';
  context.font = '11px system-ui, sans-serif';
  context.fillText(`t=${tick ?? 0} rows=${rows.length} relative scale, demo band 144.000–144.256 MHz`, 8, height - 4);
}

function renderTxAudioLane(transmit, tick) {
  const context = txAudioContext;
  const width = txAudioCanvas.width;
  const height = txAudioCanvas.height;
  const targetTick = Math.max(0, tick ?? 0);
  const windowStart = Math.max(0, targetTick - TX_AUDIO_WINDOW_MS);
  context.fillStyle = '#02070b';
  context.fillRect(0, 0, width, height);
  context.strokeStyle = '#30414c';
  context.strokeRect(0.5, 0.5, width - 1, height - 1);
  context.fillStyle = '#7f96a3';
  context.font = '10px system-ui, sans-serif';
  context.fillText('fixture', 4, 34);

  function xForTick(tickMs) {
    return ((tickMs - windowStart) / TX_AUDIO_WINDOW_MS) * width;
  }
  function drawBlock(block, y, color) {
    if (!Number.isInteger(block.tickMs) || block.tickMs < windowStart || block.tickMs > targetTick) return;
    const x = xForTick(block.tickMs);
    const peak = Math.max(1, block.peakAbs ?? 1);
    const barHeight = Math.max(2, Math.min(14, (peak / 32768) * 14));
    context.fillStyle = color;
    context.fillRect(x, y + 14 - barHeight, 4, barHeight);
  }

  for (const block of transmit?.audio?.blocks ?? []) {
    drawBlock(block, 24, '#5bd3ff');
  }
  context.fillStyle = '#9fb1ba';
  context.fillText(`engine ticks ${windowStart}..${targetTick} ms`, width - 150, height - 5);
}

function updateTransmitMetrics(transmit) {
  metrics.txModeled = transmit !== null;
  metrics.txActive = transmit?.active === true;
  metrics.txRows = transmit?.rows?.length ?? 0;
  metrics.txTransitions = transmit?.transitions?.length ?? 0;
  metrics.txCenterHz = transmit?.config?.centerHz ?? null;
  metrics.txBandwidthHz = transmit?.config?.bandwidthHz ?? null;
  metrics.txRelativePower = transmit?.config?.relativePower ?? null;
  metrics.txAudioFixtureId = transmit?.config?.audioFixtureId ?? null;
  metrics.txAudioBlocks = transmit?.audio?.blockCount ?? 0;
  metrics.txAudioSamples = transmit?.audio?.sampleCount ?? 0;
  metrics.micState = microphoneState;
}

function renderTransmitState(tick, { preview = false } = {}) {
  const interactiveInterval = session?.getRecording?.() ?? null;
  const transmit = interactiveInterval && !preview ? null : transmitProjectionAt(tick);
  renderTxWaterfall(transmit, tick, { preview });
  renderTxAudioLane(transmit, tick);
  updateTransmitMetrics(transmit);
  setText(previewInfo, transmit
    ? `${tick} ms: ${txActiveState.textContent}, ${metrics.txCenterHz} Hz center, ${metrics.txBandwidthHz} Hz bandwidth, relative power ${metrics.txRelativePower}. ${metrics.txRows} rows, ${metrics.txAudioBlocks} audio blocks (${metrics.txAudioSamples} samples).`
    : `${tick} ms: no modeled transmission or audio.`);
  updateTransmitEditorState();
}

function renderLiveState() {
  if (!session) return;
  updateRegisterTable(session.getRegisters().registers);
  applyControlState(session.getControlState());
  renderTransmitState(maxObservedTick ?? 0, { preview: true });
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
  renderTransmitState(tick, { preview: false });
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

function observationCaptureEnabled() {
  return session?.getObservationCaptureEnabled?.() === true ||
    (replayBusy && replayStopTick !== null);
}

function observeInput(event) {
  noteObservationTick(event);
  if (observationCaptureEnabled()) {
    metrics.inputEvents += 1;
    pendingTimelineEvents.push({ type: 'input', event });
  }
  syncCountMetrics();
  scheduleUiRefresh();
}

function observeRegister(event) {
  noteObservationTick(event);
  if (observationCaptureEnabled()) {
    metrics.registerEvents += 1;
    pendingTimelineEvents.push({ type: 'register', event });
  }
  syncCountMetrics();
  scheduleUiRefresh();
}

function observeFrame(event) {
  noteObservationTick(event);
  if (observationCaptureEnabled()) {
    metrics.frameEvents += 1;
    trackFrameObservation(event);
    pendingTimelineEvents.push({ type: 'frame', event });
  }
  if (!scrubbed) renderFrameToCanvas(event);
  syncCountMetrics();
  scheduleUiRefresh();
}

function clearLiveAudioActivity() { txMeter.value = 0; }

function isMicCaptureAdmitted() {
  return powerOn && !replayBusy && pttLocalHeld && microphoneState === 'enabled';
}

function readTxSensitivity() {
  const value = Number(txSensitivityInput?.value);
  return Number.isFinite(value) ? Math.max(1, Math.min(100, Math.trunc(value))) : 50;
}

function scaledMicrophonePeak(samples) {
  const gain = readTxSensitivity() / 100;
  let peak = 0;
  for (const sample of samples) {
    peak = Math.max(peak, Math.min(32768, Math.round(Math.abs(sample) * gain)));
  }
  return peak;
}

function renderLiveMicStatus() {
  if (!bootedLiveFmMic || !powerOn) {
    setText(liveMicStatus, 'preview only');
    return;
  }
  const port = adapter?.getMicPortState?.();
  const status = !port?.ready ? 'board mic-in pending'
    : port.active ? 'firmware FM route open' : 'firmware FM route closed';
  if (liveMicStatus.textContent !== status) liveMicStatus.textContent = status;
}

function trackLiveMicStatus(enabled) {
  if (liveMicStatusTimer !== null) clearInterval(liveMicStatusTimer);
  liveMicStatusTimer = enabled ? setInterval(renderLiveMicStatus, 100) : null;
  renderLiveMicStatus();
}

function handleMicBlock(samples) {
  if (!isMicCaptureAdmitted()) return;
  txMeter.value = scaledMicrophonePeak(samples);
  if (bootedLiveFmMic) adapter?.pushMicBlock?.(samples);
}

function updateMicButtons() {
  micEnableButton.disabled = replayBusy || microphoneState === 'enabled' || microphoneState === 'requesting' || microphoneState === 'unsupported';
  micDisableButton.disabled = microphoneState !== 'enabled' && microphoneState !== 'requesting';
  setText(micStateOutput, microphoneState);
  metrics.micState = microphoneState;
}

function createMicrophoneAdapter() {
  microphoneInput = createTxMicrophoneInput({
    isCaptureAdmitted: isMicCaptureAdmitted,
    onBlock: handleMicBlock,
    onStateChange(state) {
      microphoneState = state.state;
      if (microphoneState !== 'enabled') {
        adapter?.setMicGate?.(false);
        txMeter.value = 0;
      } else if (bootedLiveFmMic && isMicCaptureAdmitted()) {
        adapter?.setMicGate?.(true);
      }
      updateMicButtons();
      updateMetricsNode();
    },
  });
}

async function disableMicrophone(reason = 'disabled') {
  adapter?.setMicGate?.(false);
  if (!microphoneInput) return;
  try {
    if (!await microphoneInput.disable(reason)) return;
  } catch {
    // Disable/reset paths must fail closed even when browser cleanup fails.
  }
  txMeter.value = 0;
  microphoneState = microphoneInput.getState().state;
  updateMicButtons();
}

function cutOffLocalTransmitAudio() {
  adapter?.setMicGate?.(false);
  microphoneInput?.setCaptureGate(false);
  microphoneInput?.resetCapturePipeline();
  txMeter.value = 0;
}

function clearTimelineUi() {
  metrics.inputEvents = 0;
  metrics.registerEvents = 0;
  metrics.frameEvents = 0;
  metrics.lastKey = '';
  metrics.lastFrameSeq = 0;
  metrics.firstFrameHashes = [];
  metrics.logicalFrameHashes = [];
  metrics.replayReason = null;
  observedFrameMetadata = [];
  rawFirstFrameHashes = [];
  pendingTimelineEvents.splice(0);
  timelineEventsNode.textContent = '';
  gpio1TimelineSampleTicks.clear();
  scrubbed = false;
  scrubTick = null;
  scrubRenderDirty = false;
  updateTimelineBounds();
  syncCountMetrics();
  updateMetricsNode();
}

function resetObservationCapture({ keepReplayStop = false } = {}) {
  stopFixturePlayback();
  clearTimelineUi();
  maxObservedTick = null;
  if (!keepReplayStop) replayStopTick = null;
  clearLiveAudioActivity();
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
  updateSessionIndicators();
  bootButton.disabled = bootBusy || replayBusy;
  resetButton.disabled = bootBusy || replayBusy || !sessionHasImage;
  stopButton.disabled = bootBusy || replayBusy || !powerOn;
  replayScenarioButton.disabled = bootBusy || replayBusy;
  timelineRecordButton.disabled = bootBusy || replayBusy || !powerOn;
  timelineRecordButton.textContent = session?.getRecording?.()?.active === true ? 'Stop Recording' : 'Start Recording';
  liveFmMicCheckbox.disabled = replayBusy || engineKind() !== 'wasm';
  updateMicButtons();
  updateTransmitEditorState();
}

function wireAdapterObservationUi(rawAdapter) {
  rawAdapter.onInput(event => {
    if (adapter === rawAdapter) observeInput(event);
  });
  rawAdapter.onRegister(event => {
    if (adapter === rawAdapter) observeRegister(event);
  });
  rawAdapter.onFrame(event => {
    if (adapter === rawAdapter) observeFrame(event);
  });
  rawAdapter.onStatus(message => {
    if (adapter !== rawAdapter) return;
    metrics.status = typeof message === 'string' ? message : String(message);
    statusNode.textContent = metrics.status;
    scheduleUiRefresh();
  });
  rawAdapter.onError(message => {
    if (adapter !== rawAdapter) return;
    metrics.errorCount += 1;
    metrics.lastError = typeof message === 'string' ? message : String(message);
    statusNode.textContent = `error: ${metrics.lastError}`;
    void disableMicrophone('engine-error');
    bootedLiveFmMic = false;
    trackLiveMicStatus(false);
    scheduleUiRefresh();
  });
  rawAdapter.onExit(payload => {
    if (adapter !== rawAdapter) return;
    metrics.lastExitCode = payload?.code ?? null;
    if (payload?.forced !== true) {
      powerOn = false;
      bootedLiveFmMic = false;
      trackLiveMicStatus(false);
      void disableMicrophone('engine-exit');
      updateActionStates();
    }
    scheduleUiRefresh();
  });
}

function createSession(kind) {
  const rawAdapter = kind === 'native' ? createUv008NativeSession() : createUv008Session();
  adapter = rawAdapter;
  const simulatorSession = createSimulatorSession(rawAdapter, { interactiveRecording: true });
  wireAdapterObservationUi(rawAdapter);
  return simulatorSession;
}

function replaceSession(kind = engineKind()) {
  releaseAllPhysicalControls();
  stopFixturePlayback();
  bootedLiveFmMic = false;
  trackLiveMicStatus(false);
  if (session) {
    try {
      session.destroy();
    } catch {
      // A replaced UI session is already being discarded.
    }
  }
  session = createSession(kind);
  applyTransmitSettings({ quiet: true });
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
  if (bootBusy || replayBusy) return;
  bootBusy = true;
  updateActionStates();
  releaseAllPhysicalControls();
  statusNode.textContent = 'booting...';
  try {
    await disableMicrophone('reboot');
    bootedLiveFmMic = engineKind() === 'wasm' && liveFmMicCheckbox.checked;
    const bootResult = session.boot(bytes, bootedLiveFmMic
      ? { liveFmMic: true, icountShift: 4, paced: true }
      : {});
    resetObservationCapture();
    if (bootResult && typeof bootResult.then === 'function') await bootResult;
    powerOn = true;
    trackLiveMicStatus(bootedLiveFmMic);
    sessionHasImage = true;
    sessionFirmwareFile = imageInput.files?.[0] ?? null;
    statusNode.textContent = 'boot requested';
  } catch (error) {
    bootedLiveFmMic = false;
    trackLiveMicStatus(false);
    statusNode.textContent = `error: ${error.message}`;
  } finally {
    bootBusy = false;
    updateActionStates();
  }
}

async function resetPower() {
  if (!session || !sessionHasImage || bootBusy || replayBusy) return;
  bootBusy = true;
  updateActionStates();
  releaseAllPhysicalControls();
  try {
    await disableMicrophone('reset');
    pttLocalHeld = false;
    cutOffLocalTransmitAudio();
    const resetResult = session.reset();
    resetObservationCapture();
    powerOn = true;
    statusNode.textContent = 'reset requested';
    if (resetResult && typeof resetResult.then === 'function') await resetResult;
  } catch (error) {
    metrics.errorCount += 1;
    metrics.lastError = error.message;
    statusNode.textContent = `error: ${error.message}`;
  } finally {
    bootBusy = false;
    updateActionStates();
  }
}

function stopPower() {
  void disableMicrophone('power-off');
  pttLocalHeld = false;
  cutOffLocalTransmitAudio();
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

function press(control, source) {
  if (replayBusy || activePhysicalControls.has(control)) return;
  activePhysicalControls.set(control, source);
  const name = control.dataset.control;
  if (name === 'PTT') {
    pttLocalHeld = true;
    pttBurstSerial = (pttBurstSerial + 1) >>> 0;
    if (pttBurstSerial === 0) pttBurstSerial = 1;
    microphoneInput?.setCaptureGate(true, pttBurstSerial);
    if (bootedLiveFmMic && isMicCaptureAdmitted()) adapter?.setMicGate?.(true);
  }
  if (name) setLiveControl(name, true);
  updateTransmitEditorState();
}

function release(control, source) {
  if (activePhysicalControls.get(control) !== source) return;
  activePhysicalControls.delete(control);
  const name = control.dataset.control;
  if (name === 'PTT') {
    // Audio admission is local and fails closed immediately; the TX timeline
    // itself still waits for the normalized engine echo.
    pttLocalHeld = false;
    cutOffLocalTransmitAudio();
  }
  if (name) setLiveControl(name, false);
  updateTransmitEditorState();
}

function releaseAllPhysicalControls() {
  for (const [control, source] of activePhysicalControls) release(control, source);
}

for (const control of document.querySelectorAll('[data-matrix], [data-button]')) {
  // Only the initiating key or pointer owns the hold. Click is never a latch.
  control.addEventListener('keydown', event => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    if (!event.repeat) press(control, event.key);
  });
  control.addEventListener('keyup', event => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    release(control, event.key);
  });
  control.addEventListener('blur', () => {
    if (activePhysicalControls.has(control)) release(control, activePhysicalControls.get(control));
  });
  control.addEventListener('pointerdown', event => {
    event.preventDefault();
    if (event.button !== 0) return;
    try {
      control.setPointerCapture?.(event.pointerId);
    } catch {
      /* Synthetic Marionette events have no active pointer capture target. */
    }
    press(control, event.pointerId);
  });
  for (const name of ['pointerup', 'pointerleave', 'pointercancel', 'lostpointercapture']) {
    control.addEventListener(name, event => release(control, event.pointerId));
  }
  if (!globalThis.PointerEvent) {
    control.addEventListener('mousedown', event => {
      event.preventDefault();
      if (event.button === 0) press(control, 'mouse');
    });
    for (const name of ['mouseup', 'mouseleave']) control.addEventListener(name, () => release(control, 'mouse'));
  }
}
window.addEventListener('blur', releaseAllPhysicalControls);

rotaryCcwButton.addEventListener('click', () => setLiveControl('ROTARY_CCW', 1));
rotaryCwButton.addEventListener('click', () => setLiveControl('ROTARY_CW', 1));
volumeSlider.addEventListener('input', () => {
  setLiveControl('VOLUME', Number(volumeSlider.value));
});

for (const control of [txCenterInput, txBandwidthInput, txPowerInput, txAudioFixtureSelect]) {
  control.addEventListener('input', () => applyTransmitSettings());
  control.addEventListener('change', () => applyTransmitSettings());
}

micEnableButton.addEventListener('click', async () => {
  if (replayBusy) return;
  try {
    await microphoneInput?.enable();
  } catch (error) {
    statusNode.textContent = `mic error: ${error.message}`;
  }
  updateMicButtons();
});
micDisableButton.addEventListener('click', () => {
  void disableMicrophone('disabled');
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
    const response = await fetch('./runtime/m04/tx-ptt-scenario.json');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    setLoadedScenario(normalizeScenario(await response.json()), 'loaded M05 TX demo scenario');
  } catch (error) {
    scenarioStatusNode.textContent = `scenario error: ${error.message}`;
  }
});

for (const [buttonId, fixtureName, label] of [
  ['load-fm-tx-fixture', 'fm-tx-tone', 'FM TX'],
  ['load-fm-rx-fixture', 'fm-rx-tone', 'FM RX'],
  ['load-am-rx-fixture', 'am-rx-tone', 'AM RX'],
  ['load-m17-rx-fixture', 'm17-rx-tone', 'M17 RX'],
  ['load-m17-tx-fixture', 'm17-tx-tone', 'M17 TX'],
]) {
  document.querySelector(`#${buttonId}`).addEventListener('click', async () => {
    try {
      const response = await fetch(`./runtime/m04/${fixtureName}.json`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setLoadedScenario(normalizeScenario(await response.json()), `loaded firmware ${label} fixture`);
    } catch (error) {
      scenarioStatusNode.textContent = `scenario error: ${error.message}`;
    }
  });
}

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
  releaseAllPhysicalControls();
  replayBusy = true;
  updateActionStates();
  try {
    const validationReplay = scenario.schemaVersion === FM_TX_SCENARIO_VERSION;
    const imageBytes = validationReplay ? await readSelectedFirmware() : undefined;
    if (validationReplay && !imageBytes) throw new Error('select a firmware image first');
    if (!validationReplay) await ensureSessionPrimedWithSelectedImage();
    await disableMicrophone('replay');
    bootedLiveFmMic = false;
    trackLiveMicStatus(false);
    pttLocalHeld = false;
    cutOffLocalTransmitAudio();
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
      timeoutMs: validationReplay ? FIRMWARE_REPLAY_TIMEOUT_MS : REPLAY_TIMEOUT_MS,
      ...(validationReplay ? { imageBytes } : {}),
    });
    metrics.replayReason = result.reason;
    if (result.reason !== 'exit' || result.exit?.code !== 0) {
      metrics.replayState = 'error';
      statusNode.textContent = `replay incomplete: ${result.reason}; ${result.events.length} event(s)`;
      return;
    }
    metrics.replayState = 'complete';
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
  const { minimum, maximum } = timelineBounds();
  if (maximum <= minimum) return;
  tick = Math.min(maximum, Math.max(minimum, tick));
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

function goLive() {
  scrubbed = false;
  scrubTick = null;
  scrubRenderDirty = false;
  const frame = session?.getFrame();
  if (frame?.rgb565) renderFrameToCanvas(frame);
  renderLiveState();
  updateTimelineBounds();
  syncCountMetrics();
  updateMetricsNode();
}

timelineLiveButton.addEventListener('click', goLive);

timelineRecordButton.addEventListener('click', () => {
  if (!session || bootBusy || replayBusy || !powerOn) return;
  try {
    if (session.getRecording()?.active === true) {
      session.stopRecording();
    } else {
      session.startRecording();
      clearTimelineUi();
      goLive();
    }
  } catch (error) {
    metrics.errorCount += 1;
    metrics.lastError = error.message;
    statusNode.textContent = `error: ${error.message}`;
  }
  updateActionStates();
  updateTimelineBounds();
  syncCountMetrics();
  updateMetricsNode();
});

engineSelect.addEventListener('change', () => {
  void disableMicrophone('engine-change');
  replaceSession();
  statusNode.textContent = `engine: ${engineKind()}`;
});

bootButton.addEventListener('click', () => {
  void bootFromReset();
});
resetButton.addEventListener('click', () => {
  void resetPower();
});
stopButton.addEventListener('click', stopPower);

imageInput.addEventListener('change', () => {
  cachedFirmwareFile = null;
  cachedFirmwareBytes = null;
});

playFixtureAudioButton.addEventListener('click', () => {
  void playFixtureAudio();
});

window.addEventListener('pagehide', () => {
  trackLiveMicStatus(false);
  stopFixturePlayback();
  releaseAllPhysicalControls();
  void disableMicrophone('pagehide');
});

for (const node of [statusNode, scenarioStatusNode]) {
  new MutationObserver(() => {
    node.classList.toggle('error', /error:|incomplete:|^select a firmware|^load a scenario/i.test(node.textContent));
  }).observe(node, { childList: true });
}

createMicrophoneAdapter();
buildRegisterRows();
paintBlackFrame();
renderTransmitState(0, { preview: false });
applyControlState(zeroControlState());
updateTimelineBounds();
syncCountMetrics();
updateMetricsNode();
const engineReady = configureEngines();
