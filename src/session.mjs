import {
  SCENARIO_SCHEMA_VERSION,
  SCENARIO_SCHEMA_VERSION_V2,
  buttonControlMasks,
  controlKinds,
  keypadControlMasks,
  normalizeScenario,
  scenarioToScheduleLines,
} from './scenario.mjs';
import { assessBoardValidation, boardValidationStop, FM_TX_SCENARIO_VERSION, FM_TX_BOARD_LIMIT } from './fm-tx-validation.mjs';
import {
  TX_AUDIO_BLOCK_MS,
  TX_AUDIO_BLOCK_SAMPLES,
  TX_AUDIO_SAMPLE_RATE_HZ,
  summarizeTxAudioFixtureBlock,
} from './tx-audio.mjs';
import {
  TX_MAX_ROWS,
  TX_ROW_INTERVAL_MS,
  copyTxConfig,
  projectTxBins,
  validateTxConfig,
} from './tx-model.mjs';

/**
 * Engine-agnostic stateful UV008 simulator session.
 *
 * The adapter contract consumed here is:
 *   {
 *     boot(imageBytes, options), reset(), destroy(), setInput(state),
 *     onInput(cb), onRegister(cb), onFrame(cb), onStatus(cb), onError(cb), onExit(cb)
 *   }
 * where input state is `{ keyMask, buttonMask, rotarySteps, volume }` and boot
 * options may contain `{ schedule, stopTickMs, icountShift, paced }`.
 * replayScenario() defaults to icountShift 0; speed "normal" passes paced=true
 * (host-paced 1x virtual sleep) and speed "accelerated" passes paced=false.
 *
 * Register folding baseline policy: missing data registers and control
 * registers start at 0x00000000; the three external-pin ports start at
 * 0xffffffff because their inputs are active high/inactive low in the machine
 * model. ADC_DATA_AB is a data register and therefore also starts at zero.
 * Every snapshot entry carries `observed` so callers can distinguish a real
 * engine observation from this documented baseline.
 *
 * Frame memory policy: frame metadata is retained for the whole current boot
 * so any observed tick can be scrubbed. Pixel payloads are zero-copy references
 * supplied by the adapter and are deduplicated by framebuffer hash, so repeated
 * frames do not repeatedly retain the 40 KiB RGB565 buffer. Status/error text
 * diagnostics are capped at 1024 entries each.
 */

const REGISTER_NAMES = Object.freeze([
  'GPIO1_DR',
  'GPIO1_EXT_PORTA',
  'GPIO2_EXT_PORTA',
  'GPIO0_EXT_PORTA',
  'TIMER0_CTRL',
  'ADC_DATA_AB',
]);

const EXT_PORT_BASELINE = 0xffffffff;
const DATA_OR_CONTROL_BASELINE = 0x00000000;
const DIAGNOSTIC_CAP = 1024;
const DEFAULT_REPLAY_TIMEOUT_MS = 180000;
const FRAME_BYTES = 160 * 128 * 2;
const TRANSMIT_CONFIG_LIVE = 'live';
const TRANSMIT_CONFIG_SCENARIO = 'scenario';

function baselineForRegister(name) {
  return name.endsWith('_EXT_PORTA') ? EXT_PORT_BASELINE : DATA_OR_CONTROL_BASELINE;
}

function bit(value, index) {
  return ((value >>> index) & 1) !== 0;
}

function hex32(value) {
  return `0x${(value >>> 0).toString(16).padStart(8, '0')}`;
}

function numeric(value, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function integerOrNull(value) {
  const parsed = numeric(value, NaN);
  return Number.isInteger(parsed) ? parsed : null;
}

function uint32(value) {
  return numeric(value, 0) >>> 0;
}

function int32(value) {
  return numeric(value, 0) | 0;
}

function copyBytes(bytes) {
  if (bytes instanceof Uint8Array) {
    return new Uint8Array(bytes);
  }
  if (bytes instanceof ArrayBuffer) {
    return new Uint8Array(bytes.slice(0));
  }
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  }
  if (Array.isArray(bytes)) {
    return Uint8Array.from(bytes);
  }
  throw new TypeError('imageBytes must be a Uint8Array, ArrayBuffer, typed-array view, or byte array');
}

function frameBytesReference(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return undefined;
}

function bytesEqual(a, b) {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function stateFromInputEvent(event) {
  return {
    keyMask: uint32(event.keyMask),
    buttonMask: uint32(event.buttonMask),
    rotarySteps: int32(event.rotarySteps),
    volume: Math.trunc(numeric(event.volume, 0)),
  };
}

function sameInputState(a, b) {
  return a.keyMask === b.keyMask &&
    a.buttonMask === b.buttonMask &&
    a.rotarySteps === b.rotarySteps &&
    a.volume === b.volume;
}

function normalizeInputEvent(raw = {}) {
  return {
    ...raw,
    type: 'input',
    tickMs: integerOrNull(raw.tickMs),
    seq: integerOrNull(raw.seq),
    ...stateFromInputEvent(raw),
  };
}

function normalizeRegisterEvent(raw = {}) {
  const regName = typeof raw.regName === 'string' ? raw.regName :
    typeof raw.name === 'string' ? raw.name :
      typeof raw.reg === 'string' ? raw.reg : '';
  const address = raw.address ?? raw.addr ?? raw.addressHex;
  const oldValue = raw.oldValue ?? raw.old ?? raw.oldHex;
  const newValue = raw.newValue ?? raw.new ?? raw.newHex;
  return {
    ...raw,
    type: 'register',
    tickMs: integerOrNull(raw.tickMs),
    seq: integerOrNull(raw.seq),
    regName,
    address: uint32(address),
    oldValue: uint32(oldValue),
    newValue: uint32(newValue),
  };
}

function normalizeFrameHash(value) {
  if (value === undefined || value === null) return undefined;
  // Browser/SSE adapters carry fbHash as a JSON number (CRC32 numbers are not
  // safely representable as hexadecimal JSON values), while Node stdout parsing
  // preserves the canonical hexadecimal text. Normalize both forms to the
  // canonical eight-digit lowercase hexadecimal string used by the engine.
  if (typeof value === 'number' && Number.isFinite(value)) {
    return (value >>> 0).toString(16).padStart(8, '0');
  }
  const text = String(value).replace(/^0x/i, '').toLowerCase();
  return /^[0-9a-f]{1,8}$/.test(text) ? text.padStart(8, '0') : text;
}

function normalizeFrameEvent(raw = {}) {
  return {
    ...raw,
    type: 'frame',
    tickMs: integerOrNull(raw.tickMs),
    seq: integerOrNull(raw.seq),
    frameSeq: integerOrNull(raw.frameSeq ?? raw.frame),
    pixelsWritten: Math.trunc(numeric(raw.pixelsWritten ?? raw.pixels, 0)),
    nonzeroPixels: Math.trunc(numeric(raw.nonzeroPixels ?? raw.nonzero, 0)),
    fbHash: normalizeFrameHash(raw.fbHash ?? raw.fbHashHex),
    rgb565: frameBytesReference(raw.rgb565),
  };
}

function eventOrder(type) {
  return type === 'input' ? 0 : type === 'register' ? 1 : type === 'frame' ? 2 : 3;
}

function compareTimelineEvents(a, b) {
  const tickA = a.tickMs ?? -1;
  const tickB = b.tickMs ?? -1;
  if (tickA !== tickB) return tickA - tickB;
  const seqA = a.seq ?? -1;
  const seqB = b.seq ?? -1;
  if (seqA !== seqB) return seqA - seqB;
  return eventOrder(a.type) - eventOrder(b.type);
}

function validateTick(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be an integer tick count >= 0`);
  }
}

function decodeGpio1Dr(value) {
  const rowScanBits = [bit(value, 4), bit(value, 5), bit(value, 6)];
  return {
    rowScan: (value >>> 4) & 0x7,
    rowScanBits,
    rowsActiveLow: rowScanBits.map(level => !level),
    row0Scan: rowScanBits[0],
    row1Scan: rowScanBits[1],
    row2Scan: rowScanBits[2],
    row0Active: !rowScanBits[0],
    row1Active: !rowScanBits[1],
    row2Active: !rowScanBits[2],
  };
}

function decodeGpio1Ext(value) {
  const pttInputHigh = bit(value, 7);
  // In the M02 machine BLACK (button bit 0x20, the power-on semantic input)
  // drives GPIO1 bit 16 low. GPIO1 bit 16 is not the TOP button; TOP is the
  // GPIO2 bit-18 input decoded below.
  const blackInputHigh = bit(value, 16);
  const pttPressed = !pttInputHigh;
  const blackPressed = !blackInputHigh;
  return {
    pttInputHigh,
    blackInputHigh,
    powerInputHigh: blackInputHigh,
    ptt: pttPressed,
    black: blackPressed,
    power: blackPressed,
    pttPressed,
    blackPressed,
    powerPressed: blackPressed,
    bit7Ptt: pttInputHigh,
    bit16Black: blackInputHigh,
  };
}

function decodeGpio2Ext(value) {
  // Column inputs are the raw GPIO2 B17..B22 pin levels. A pressed matrix key
  // or side button pulls its input low, so `colN`/`columnNClosed` use the
  // active-low interpretation while `columns` preserves the raw levels.
  const columns = [17, 18, 19, 20, 21, 22].map(index => bit(value, index));
  const columnsClosed = columns.map(level => !level);
  const topInputHigh = columns[1];
  const sk1InputHigh = columns[2];
  const sk2InputHigh = columns[3];
  const topPressed = !topInputHigh;
  const sk1Pressed = !sk1InputHigh;
  const sk2Pressed = !sk2InputHigh;
  return {
    columns,
    columnsClosed,
    columnsActiveLow: columnsClosed,
    col0: columnsClosed[0],
    col1: columnsClosed[1],
    col2: columnsClosed[2],
    col3: columnsClosed[3],
    col4: columnsClosed[4],
    col5: columnsClosed[5],
    column0Closed: columnsClosed[0],
    column1Closed: columnsClosed[1],
    column2Closed: columnsClosed[2],
    column3Closed: columnsClosed[3],
    column4Closed: columnsClosed[4],
    column5Closed: columnsClosed[5],
    col0InputHigh: columns[0],
    col1InputHigh: columns[1],
    col2InputHigh: columns[2],
    col3InputHigh: columns[3],
    col4InputHigh: columns[4],
    col5InputHigh: columns[5],
    columnInputsHigh: {
      bit17: columns[0],
      bit18: columns[1],
      bit19: columns[2],
      bit20: columns[3],
      bit21: columns[4],
      bit22: columns[5],
    },
    topInputHigh,
    sk1InputHigh,
    sk2InputHigh,
    top: topPressed,
    sk1: sk1Pressed,
    sk2: sk2Pressed,
    topPressed,
    sk1Pressed,
    sk2Pressed,
    bit21InputHigh: columns[4],
    bit21ActiveLow: !columns[4],
  };
}

function decodeGpio0Ext(value) {
  const rotaryBit13High = bit(value, 13);
  const rotaryBit14High = bit(value, 14);
  return {
    rotaryBit13High,
    rotaryBit14High,
    // The machine's compact two-bit state is bits 14:13 shifted down. Idle is
    // binary 11; the exact A/B phase interpretation is intentionally left to
    // consumers because only the pin positions are architecturally fixed.
    rotaryQuadrature: (value >>> 13) & 0x3,
    rotaryBits: [rotaryBit13High, rotaryBit14High],
  };
}

function decodeTimer0Ctrl(value) {
  const timerEnable = bit(value, 0);
  return {
    timerEnable,
    timerEnabled: timerEnable,
    enableBit: timerEnable,
  };
}

function decodeAdcDataAb(value) {
  const volumeCounts = value & 0x3ff;
  const channel1Counts = (value >>> 16) & 0x3ff;
  const volumeLevel = volumeCounts >= 1023 ? 32 : Math.floor(volumeCounts / 32);
  return {
    volumeCounts,
    volumeLevel,
    volume: volumeLevel,
    volumeLevelExact: volumeCounts / 32,
    channel1Counts,
    ch1Counts: channel1Counts,
  };
}

function decodeRegister(name, value) {
  switch (name) {
    case 'GPIO1_DR': return decodeGpio1Dr(value);
    case 'GPIO1_EXT_PORTA': return decodeGpio1Ext(value);
    case 'GPIO2_EXT_PORTA': return decodeGpio2Ext(value);
    case 'GPIO0_EXT_PORTA': return decodeGpio0Ext(value);
    case 'TIMER0_CTRL': return decodeTimer0Ctrl(value);
    case 'ADC_DATA_AB': return decodeAdcDataAb(value);
    default: return {};
  }
}

function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new TypeError('createSimulatorSession requires an adapter object');
  }
  for (const method of [
    'boot', 'reset', 'destroy', 'setInput',
    'onInput', 'onRegister', 'onFrame', 'onStatus', 'onError', 'onExit',
  ]) {
    if (typeof adapter[method] !== 'function') {
      throw new TypeError(`UV008 adapter is missing required method ${method}()`);
    }
  }
}

/**
 * Create a stateful simulator session around a concrete engine adapter.
 */
export function createSimulatorSession(adapter, { interactiveRecording = false } = {}) {
  validateAdapter(adapter);

  let destroyed = false;
  let lastImageBytes = null;
  let controlState = { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 };
  let lastEngineInputState = { ...controlState };
  let liveInputs = [];
  let pendingEchoes = [];
  let timelineEvents = [];
  let frames = [];
  let latestVirtualTick = null;
  let statusLog = [];
  let errorLog = [];
  let lastExit = null;
  let replayState = null;
  let recording = null;
  let latestFrame = null;
  const latestRegisters = new Map();
  let recordingBaseline = null;
  let pendingLiveState = null;
  const frameDataByHash = new Map();
  let liveTransmitConfig = null;
  let transmitConfig = null;
  let transmitConfigSource = null;
  let transmitReplayStopTickMs = null;
  let transmitFrozen = false;
  let transmitPttObservedActive = false;
  let transmitPttActive = false;
  let transmitTransitions = [];
  let transmitBursts = [];
  let validationCase = null;
  let validationProfile = null;
  let validationBoard = [];
  let validationOverflow = false;
  let validationFinished = false;

  function ensureAlive() {
    if (destroyed) throw new Error('UV008 simulator session has been destroyed');
  }

  function pushDiagnostic(log, entry) {
    log.push(entry);
    if (log.length > DIAGNOSTIC_CAP) log.splice(0, log.length - DIAGNOSTIC_CAP);
  }

  function notifyReplayEvent(event) {
    if (replayState && !replayState.finished &&
        Number.isInteger(event.tickMs) && event.tickMs > replayState.stopTickMs) {
      finishReplay('observed-past-stop');
    }
  }

  function captureEnabled() {
    return !interactiveRecording || replayState !== null || recording?.active === true;
  }

  function updateLatestObservation(event) {
    if (event.type === 'frame') {
      if (!latestFrame || !Number.isInteger(latestFrame.tickMs) || !Number.isInteger(event.tickMs) ||
          compareTimelineEvents(event, latestFrame) >= 0) {
        latestFrame = event;
      }
      return;
    }
    if (event.type !== 'register' || !event.regName) return;
    const previous = latestRegisters.get(event.regName);
    if (!previous || !Number.isInteger(previous.tickMs) || !Number.isInteger(event.tickMs) ||
        compareTimelineEvents(event, previous) >= 0) {
      latestRegisters.set(event.regName, event);
    }
  }

  function recordTimelineEvent(event) {
    if (Number.isInteger(event.tickMs)) {
      latestVirtualTick = latestVirtualTick === null ? event.tickMs : Math.max(latestVirtualTick, event.tickMs);
    }
    updateLatestObservation(event);
    if (captureEnabled()) {
      if (event.type === 'frame') {
        event.frameIndex = frames.length;
        if (event.rgb565 && event.fbHash) {
          const key = `${event.fbHash}:${event.rgb565.byteLength}`;
          const existing = frameDataByHash.get(key);
          if (existing && bytesEqual(existing, event.rgb565)) {
            event.rgb565 = existing;
          } else if (!existing) {
            frameDataByHash.set(key, event.rgb565);
          }
        }
        frames.push(event);
      }
      timelineEvents.push(event);
    }
    notifyReplayEvent(event);
    return event;
  }

  function reconcileInputEcho(event) {
    const echoState = stateFromInputEvent(event);
    lastEngineInputState = { ...echoState };
    if (interactiveRecording) {
      if (!pendingLiveState || sameInputState(pendingLiveState, echoState)) {
        pendingLiveState = null;
        controlState = { ...echoState };
      }
      return;
    }
    const matchIndex = pendingEchoes.findIndex(record => sameInputState(record.stateAfter, echoState));
    if (matchIndex !== -1) {
      const [matched] = pendingEchoes.splice(matchIndex, 1);
      matched.tickMs = event.tickMs;
    }
    // During replay (or other adapter-originated input changes) there are no
    // pending live echoes, so the public control state follows the engine. If
    // several live writes are in flight, avoid moving the target backwards for
    // an intermediate echo; the final echo will converge to the same state.
    if (pendingEchoes.length === 0) {
      controlState = { ...echoState };
    }
  }

  function copyTransmitConfig(config) {
    return config ? copyTxConfig(config) : null;
  }

  function resetTransmitHistory() {
    transmitPttObservedActive = false;
    transmitPttActive = false;
    transmitTransitions = [];
    transmitBursts = [];
  }

  function setTransmitSessionConfig(config, source, stopTickMs = null) {
    transmitConfig = copyTransmitConfig(config);
    transmitConfigSource = transmitConfig ? source : null;
    transmitReplayStopTickMs = stopTickMs;
    transmitFrozen = false;
  }

  function closeTransmitBurstAt(tickMs) {
    const burst = transmitBursts.findLast?.(item => item.endTickMs === undefined) ??
      [...transmitBursts].reverse().find(item => item.endTickMs === undefined);
    if (burst) burst.endTickMs = tickMs;
  }

  function closeTransmitAtStop() {
    if (!transmitConfig || transmitReplayStopTickMs === null) return;
    if (transmitPttActive) {
      transmitTransitions.push({
        tickMs: transmitReplayStopTickMs,
        inputSeq: null,
        active: false,
      });
      transmitPttActive = false;
      closeTransmitBurstAt(transmitReplayStopTickMs);
    }
  }

  function observeTransmitInput(event) {
    if (event.type !== 'input' || !Number.isInteger(event.tickMs) || transmitFrozen) return;
    const pressed = (uint32(event.buttonMask) & buttonControlMasks.PTT) !== 0;
    if (pressed === transmitPttObservedActive) return;
    transmitPttObservedActive = pressed;
    if (!transmitConfig) return;
    if (pressed === transmitPttActive) return;
    transmitPttActive = pressed;
    if (interactiveRecording && transmitConfigSource === TRANSMIT_CONFIG_LIVE) {
      transmitTransitions = [];
      transmitBursts = [];
      if (!pressed) return;
      transmitTransitions.push({
        tickMs: event.tickMs,
        inputSeq: integerOrNull(event.seq),
        active: true,
      });
      transmitBursts.push({
        startTickMs: event.tickMs,
        startInputSeq: integerOrNull(event.seq),
        config: copyTransmitConfig(transmitConfig),
        endTickMs: undefined,
      });
      return;
    }
    transmitTransitions.push({
      tickMs: event.tickMs,
      inputSeq: integerOrNull(event.seq),
      active: pressed,
    });
    if (pressed) {
      transmitBursts.push({
        startTickMs: event.tickMs,
        startInputSeq: integerOrNull(event.seq),
        config: copyTransmitConfig(transmitConfig),
        endTickMs: undefined,
      });
    } else {
      closeTransmitBurstAt(event.tickMs);
    }
  }

  function effectiveTransmitHistory(targetTick) {
    const transitions = transmitTransitions.map(transition => ({ ...transition }));
    const bursts = transmitBursts.map(burst => ({
      ...burst,
      config: copyTransmitConfig(burst.config),
    }));
    if (transmitConfig && transmitReplayStopTickMs !== null &&
        transmitPttActive && targetTick >= transmitReplayStopTickMs) {
      transitions.push({
        tickMs: transmitReplayStopTickMs,
        inputSeq: null,
        active: false,
      });
      const open = bursts.findLast?.(item => item.endTickMs === undefined) ??
        [...bursts].reverse().find(item => item.endTickMs === undefined);
      if (open) open.endTickMs = transmitReplayStopTickMs;
    }
    return { transitions, bursts };
  }

  function transmitRowShape(burst, tickMs) {
    const projection = projectTxBins(burst.config);
    return {
      tickMs,
      burstStartTickMs: burst.startTickMs,
      centerHz: burst.config.centerHz,
      bandwidthHz: burst.config.bandwidthHz,
      relativePower: burst.config.relativePower,
      bins: Array.from(projection.levels),
    };
  }

  function transmitRowCount(burst, targetTick) {
    if (!burst.config || burst.startTickMs > targetTick) return 0;
    const configuredEnd = burst.endTickMs ?? targetTick + 1;
    const end = Math.min(configuredEnd, targetTick + 1);
    return Math.max(0, Math.ceil((end - burst.startTickMs) / TX_ROW_INTERVAL_MS));
  }

  function transmitRowsThrough(bursts, targetTick, maxRows) {
    const totalRows = bursts.reduce((total, burst) => total + transmitRowCount(burst, targetTick), 0);
    let skipRows = Math.max(0, totalRows - maxRows);
    const rows = [];
    for (const burst of bursts) {
      const count = transmitRowCount(burst, targetTick);
      if (skipRows >= count) {
        skipRows -= count;
        continue;
      }
      for (let index = skipRows; index < count; index++) {
        rows.push(transmitRowShape(burst, burst.startTickMs + index * TX_ROW_INTERVAL_MS));
      }
      skipRows = 0;
    }
    return rows;
  }

  function transmitAudioBlockCount(burst, targetTick) {
    if (!burst.config?.audioFixtureId || burst.startTickMs > targetTick) return 0;
    const limit = Math.min(targetTick, burst.endTickMs ?? targetTick);
    return Math.max(0, Math.floor((limit - burst.startTickMs) / TX_AUDIO_BLOCK_MS));
  }

  function transmitAudioThrough(bursts, targetTick, maxRows) {
    const fixtureSummary = summarizeTxAudioFixtureBlock();
    const totalBlocks = bursts.reduce((total, burst) => total + transmitAudioBlockCount(burst, targetTick), 0);
    let skipBlocks = Math.max(0, totalBlocks - maxRows);
    const blocks = [];
    for (const burst of bursts) {
      const count = transmitAudioBlockCount(burst, targetTick);
      if (skipBlocks >= count) {
        skipBlocks -= count;
        continue;
      }
      for (let index = skipBlocks; index < count; index++) {
        blocks.push({
          tickMs: burst.startTickMs + index * TX_AUDIO_BLOCK_MS,
          burstStartTickMs: burst.startTickMs,
          fixtureId: burst.config.audioFixtureId,
          sampleCount: fixtureSummary.sampleCount,
          peakAbs: fixtureSummary.peakAbs,
        });
      }
      skipBlocks = 0;
    }
    return {
      fixtureId: transmitConfig?.audioFixtureId ?? null,
      sampleRateHz: TX_AUDIO_SAMPLE_RATE_HZ,
      blockMs: TX_AUDIO_BLOCK_MS,
      blockSamples: TX_AUDIO_BLOCK_SAMPLES,
      blocks,
      blockCount: blocks.length,
      sampleCount: blocks.reduce((total, block) => total + block.sampleCount, 0),
      peakAbs: blocks.reduce((peak, block) => Math.max(peak, block.peakAbs), 0),
    };
  }

  function clearTimeline() {
    timelineEvents = [];
    frames = [];
    frameDataByHash.clear();
  }

  function clearBootState() {
    clearTimeline();
    recording = null;
    latestFrame = null;
    latestRegisters.clear();
    recordingBaseline = null;
    pendingLiveState = null;
    liveInputs = [];
    pendingEchoes = [];
    latestVirtualTick = null;
    lastExit = null;
    controlState = { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 };
    lastEngineInputState = { ...controlState };
    resetTransmitHistory();
    validationBoard = [];
    validationOverflow = false;
    validationFinished = false;
  }

  function copyTimelineEvent(event) {
    return { ...event };
  }

  function filteredTimelineEvents(fromTickMs, toTickMs) {
    return timelineEvents
      .filter(event => {
        if (!Number.isInteger(event.tickMs)) return fromTickMs === undefined && toTickMs === undefined;
        if (fromTickMs !== undefined && event.tickMs < fromTickMs) return false;
        if (toTickMs !== undefined && event.tickMs > toTickMs) return false;
        return true;
      })
      .sort(compareTimelineEvents)
      .map(copyTimelineEvent);
  }

  function finishReplay(reason, exit = undefined) {
    const state = replayState;
    if (!state || state.finished) return;
    state.finished = true;
    clearTimeout(state.timer);
    replayState = null;
    closeTransmitAtStop();
    transmitFrozen = true;
    validationFinished = reason === 'exit' && exit?.code === 0 && exit.forced !== true;
    const timeline = api.getTimeline();
    const transmit = api.getTransmit({ throughTickMs: state.stopTickMs });
    state.resolve({
      schemaVersion: state.scenario.schemaVersion,
      scenario: state.scenario,
      speed: state.speed,
      icountShift: state.icountShift,
      paced: state.paced,
      stopTickMs: state.stopTickMs,
      reason,
      exit: exit ?? (lastExit && typeof lastExit === 'object' && lastExit.forced === true ? null : lastExit),
      events: timeline.events,
      timeline,
      registers: api.getRegisters(state.stopTickMs),
      finalFrame: api.getFrame(state.stopTickMs),
      transmit,
      ...(validationCase ? { validation: getValidation({ throughTickMs: state.stopTickMs }) } : {}),
      schedule: [...state.scheduleLines],
      scheduleText: state.scheduleText,
    });
  }

  function failReplay(error) {
    const state = replayState;
    if (!state || state.finished) return;
    state.finished = true;
    clearTimeout(state.timer);
    replayState = null;
    state.reject(error);
  }

  function handleExit(payload) {
    if (destroyed) return;
    lastExit = typeof payload === 'number' ? { type: 'exited', code: payload } : payload;
    if (!replayState) {
      if (lastExit?.forced !== true && interactiveRecording && recording?.active === true) stopRecording();
      // Live engine end is a hard TX lifecycle boundary. Canonical M04 input/
      // register/frame history is retained for diagnosis, but modeled TX and
      // any host-audio activity must not remain active or invent an end tick.
      resetTransmitHistory();
    }
    // Replacing a live boot necessarily terminates the previous engine. Node
    // adapters mark that adapter-initiated close as forced; it is not the
    // deterministic replay process exiting at stopTickMs and must not satisfy
    // the replay promise. External/natural exits are not marked and still do.
    if (replayState && lastExit && typeof lastExit === 'object' && lastExit.forced === true) {
      // Real adapters flush any queued stdout records from the superseded
      // process before emitting this close. Those records belong to the prior
      // live boot, not the fresh scenario run, so the forced close is the only
      // reliable boot boundary available through the shared adapter contract.
      clearBootState();
      return;
    }
    finishReplay('exit', lastExit);
  }

  adapter.onInput(event => {
    const normalized = normalizeInputEvent(event);
    reconcileInputEcho(normalized);
    observeTransmitInput(normalized);
    recordTimelineEvent(normalized);
  });
  adapter.onBoard?.(event => {
    if (!validationCase || !replayState || validationOverflow) return;
    if (validationBoard.length >= FM_TX_BOARD_LIMIT) validationOverflow = true;
    else validationBoard.push(event);
  });
  adapter.onRegister(event => {
    recordTimelineEvent(normalizeRegisterEvent(event));
  });
  adapter.onFrame(event => {
    recordTimelineEvent(normalizeFrameEvent(event));
  });
  adapter.onStatus(message => {
    pushDiagnostic(statusLog, typeof message === 'string' ? message : message?.message ?? String(message));
  });
  adapter.onError(message => {
    pushDiagnostic(errorLog, typeof message === 'string' ? message : message?.message ?? String(message));
  });
  adapter.onExit(handleExit);

  function startRecording() {
    ensureAlive();
    if (!interactiveRecording) throw new Error('Interactive recording is not enabled for this session');
    if (replayState) throw new Error('Cannot start browser recording while a scenario replay is active');
    if (recording?.active === true) throw new Error('Browser recording is already active');
    clearTimeline();
    recording = {
      active: true,
      startTickMs: latestVirtualTick ?? 0,
      endTickMs: null,
    };
    recordingBaseline = {
      frame: latestFrame,
      registers: new Map(latestRegisters),
      controls: { ...lastEngineInputState },
    };
    return { ...recording };
  }

  function stopRecording() {
    ensureAlive();
    if (!interactiveRecording) throw new Error('Interactive recording is not enabled for this session');
    if (!recording) throw new Error('No browser recording has been started');
    if (recording.active === true) {
      recording = {
        ...recording,
        active: false,
        endTickMs: latestVirtualTick ?? recording.startTickMs,
      };
    }
    return { ...recording };
  }

  function startBoot(imageBytes, options = {}) {
    ensureAlive();
    const stored = copyBytes(imageBytes);
    if (stored.byteLength === 0) throw new Error('Cannot boot an empty UV008 firmware image');
    lastImageBytes = stored;
    clearBootState();
    return adapter.boot(imageBytes, { ...options });
  }

  function boot(imageBytes, options = {}) {
    validationCase = null;
    validationProfile = null;
    setTransmitSessionConfig(liveTransmitConfig, TRANSMIT_CONFIG_LIVE, null);
    return startBoot(imageBytes, options);
  }

  function reset() {
    ensureAlive();
    const wasValidation = validationCase !== null;
    validationCase = null;
    validationProfile = null;
    setTransmitSessionConfig(liveTransmitConfig, TRANSMIT_CONFIG_LIVE, null);
    clearBootState();
    if (wasValidation && lastImageBytes) return startBoot(new Uint8Array(lastImageBytes));
    return adapter.reset();
  }

  function destroy() {
    if (destroyed) return undefined;
    destroyed = true;
    if (replayState) finishReplay('destroyed');
    return adapter.destroy();
  }

  function setControl(controlName, pressedOrValue) {
    ensureAlive();
    const kind = controlKinds[controlName];
    if (!kind) throw new Error(`Unknown UV008 control name "${controlName}"`);

    const next = { ...controlState };
    const record = {
      control: controlName,
      tickMs: null,
      order: liveInputs.length,
      stateAfter: null,
    };
    let stateChanging = false;

    if (kind === 'keypad' || kind === 'button' || kind === 'power') {
      if (typeof pressedOrValue !== 'boolean') {
        throw new TypeError(`${controlName} requires an explicit boolean pressed value`);
      }
      const masks = kind === 'keypad' ? keypadControlMasks : buttonControlMasks;
      const mask = masks[controlName];
      if (kind === 'keypad') {
        next.keyMask = pressedOrValue ? (next.keyMask | mask) >>> 0 : (next.keyMask & ~mask) >>> 0;
      } else {
        next.buttonMask = pressedOrValue ? (next.buttonMask | mask) >>> 0 : (next.buttonMask & ~mask) >>> 0;
      }
      record.pressed = pressedOrValue;
      stateChanging = next.keyMask !== controlState.keyMask || next.buttonMask !== controlState.buttonMask;
    } else if (kind === 'rotary') {
      const detents = pressedOrValue === undefined ? 1 : pressedOrValue;
      if (!Number.isSafeInteger(detents) || detents < 1) {
        throw new TypeError(`${controlName} requires a positive integer detent count`);
      }
      next.rotarySteps += controlName === 'ROTARY_CW' ? detents : -detents;
      if (next.rotarySteps < -0x80000000 || next.rotarySteps > 0x7fffffff) {
        throw new RangeError(`${controlName} would exceed the signed 32-bit rotary step range`);
      }
      record.value = detents;
      stateChanging = next.rotarySteps !== controlState.rotarySteps;
    } else if (kind === 'volume') {
      if (!Number.isSafeInteger(pressedOrValue) || pressedOrValue < 0 || pressedOrValue > 32) {
        throw new TypeError('VOLUME requires an integer value in the range 0..32');
      }
      next.volume = pressedOrValue;
      record.value = pressedOrValue;
      stateChanging = next.volume !== controlState.volume;
    }

    const previous = { ...controlState };
    const previousPendingLiveState = pendingLiveState ? { ...pendingLiveState } : null;
    record.stateAfter = { ...next };
    controlState = next;
    if (interactiveRecording) {
      if (stateChanging) {
        pendingLiveState = { ...next };
      } else {
        record.tickMs = latestVirtualTick;
      }
    } else {
      liveInputs.push(record);
      if (stateChanging) {
        pendingEchoes.push(record);
      } else {
        // Rewriting an unchanged input file cannot produce an applied-state echo.
        // Use the newest tick already established by the engine if there is one;
        // otherwise the action is genuinely unechoed and remains null.
        record.tickMs = latestVirtualTick;
      }
    }

    try {
      adapter.setInput({ ...next });
    } catch (error) {
      controlState = previous;
      pendingLiveState = previousPendingLiveState;
      liveInputs = liveInputs.filter(item => item !== record);
      pendingEchoes = pendingEchoes.filter(item => item !== record);
      throw error;
    }

    return {
      control: controlName,
      pressed: record.pressed,
      value: record.value,
      tickMs: record.tickMs,
      state: { ...controlState },
    };
  }

  function setTransmitConfig(raw) {
    ensureAlive();
    if (replayState) throw new Error('Cannot edit modeled transmit settings while a scenario replay is active');
    if (transmitPttObservedActive) throw new Error('Cannot edit modeled transmit settings while PTT is active');
    const validated = copyTxConfig(validateTxConfig(raw));
    liveTransmitConfig = validated;
    if (transmitConfigSource === TRANSMIT_CONFIG_LIVE) {
      transmitConfig = copyTransmitConfig(validated);
    }
    return copyTransmitConfig(validated);
  }

  function getValidation({ throughTickMs } = {}) {
    if (!validationCase) return null;
    const stop = boardValidationStop(validationCase);
    const requested = throughTickMs ?? (validationFinished ? stop : latestVirtualTick ?? 0);
    validateTick(requested, 'throughTickMs');
    const tickMs = Math.min(requested, stop);
    const observations = validationBoard.filter(event => event.tickMs <= tickMs);
    return { ...assessBoardValidation(validationCase, observations, timelineEvents, {
      throughTickMs: tickMs, finished: validationFinished && tickMs === stop,
      overflow: validationOverflow,
      profile: validationProfile,
    }), observations: observations.map(event => ({ ...event })) };
  }

  function getTransmit({ throughTickMs = undefined, maxRows = TX_MAX_ROWS } = {}) {
    if (!transmitConfig) return null;
    const requestedTick = throughTickMs ?? latestVirtualTick ?? 0;
    validateTick(requestedTick, 'throughTickMs');
    if (!Number.isSafeInteger(maxRows) || maxRows < 1) {
      throw new RangeError('maxRows must be a positive integer');
    }
    const boundedMaxRows = Math.min(maxRows, TX_MAX_ROWS);
    const targetTick = transmitReplayStopTickMs === null
      ? requestedTick
      : Math.min(requestedTick, transmitReplayStopTickMs);
    const { transitions: effectiveTransitions, bursts } = effectiveTransmitHistory(targetTick);
    const transitions = effectiveTransitions.filter(transition => transition.tickMs <= targetTick);
    let active = false;
    for (const transition of transitions) active = transition.active;
    return {
      config: copyTransmitConfig(transmitConfig),
      active,
      transitions,
      rows: transmitRowsThrough(bursts, targetTick, boundedMaxRows),
      audio: transmitAudioThrough(bursts, targetTick, boundedMaxRows),
    };
  }

  function applyRegisterObservation(values, observed, event) {
    values.set(event.regName, uint32(event.newValue));
    observed.set(event.regName, {
      observed: true,
      lastTickMs: Number.isInteger(event.tickMs) ? event.tickMs : null,
      lastSeq: Number.isInteger(event.seq) ? event.seq : null,
    });
  }

  function getRegisters(atTickMs = undefined) {
    if (atTickMs !== undefined) validateTick(atTickMs, 'atTickMs');
    const targetTick = atTickMs ?? latestVirtualTick;
    const values = new Map();
    const observed = new Map();
    for (const name of REGISTER_NAMES) {
      values.set(name, baselineForRegister(name));
      observed.set(name, { observed: false, lastTickMs: null, lastSeq: null });
    }

    if (interactiveRecording && atTickMs === undefined) {
      for (const [name, event] of latestRegisters) {
        if (values.has(name)) applyRegisterObservation(values, observed, event);
      }
    } else {
      if (interactiveRecording && recordingBaseline &&
          targetTick !== null && targetTick >= recording?.startTickMs) {
        for (const [name, event] of recordingBaseline.registers) {
          if (values.has(name)) applyRegisterObservation(values, observed, event);
        }
      }
      const relevant = timelineEvents
        .filter(event => event.type === 'register' && values.has(event.regName))
        .filter(event => Number.isInteger(event.tickMs) && (targetTick === null || event.tickMs <= targetTick))
        .sort(compareTimelineEvents);
      for (const event of relevant) applyRegisterObservation(values, observed, event);
    }

    const registers = {};
    for (const name of REGISTER_NAMES) {
      const value = values.get(name) >>> 0;
      const meta = observed.get(name);
      const decoded = decodeRegister(name, value);
      registers[name] = {
        value,
        hex: hex32(value),
        observed: meta.observed,
        lastTickMs: meta.lastTickMs,
        lastSeq: meta.lastSeq,
        ...decoded,
      };
    }
    return { tickMs: targetTick, registers };
  }

  function getDecodedRegisters(atTickMs = undefined) {
    // Convenience alias: decoded control fields are already spread into each
    // getRegisters() entry as required by the shared session contract.
    return getRegisters(atTickMs);
  }

  function getTimeline({ fromTickMs = undefined, toTickMs = undefined } = {}) {
    if (fromTickMs !== undefined) validateTick(fromTickMs, 'fromTickMs');
    if (toTickMs !== undefined) validateTick(toTickMs, 'toTickMs');
    if (fromTickMs !== undefined && toTickMs !== undefined && fromTickMs > toTickMs) {
      throw new RangeError('fromTickMs must be less than or equal to toTickMs');
    }
    const events = filteredTimelineEvents(fromTickMs, toTickMs);
    const frameIndexByEventSeq = {};
    for (const event of events) {
      if (event.type === 'frame' && Number.isInteger(event.seq)) {
        frameIndexByEventSeq[event.seq] = event.frameIndex;
      }
    }
    return {
      fromTickMs: fromTickMs ?? null,
      toTickMs: toTickMs ?? null,
      events,
      // Snapshots intentionally cover the whole current boot, not only the
      // filtered window: a scrubber often needs the latest frame before the
      // first event inside that window. frameIndex values index this array.
      frameSnapshots: frames.map((frame, frameIndex) => ({
        frameIndex,
        tickMs: frame.tickMs,
        seq: frame.seq,
        frameSeq: frame.frameSeq,
        pixelsWritten: frame.pixelsWritten,
        nonzeroPixels: frame.nonzeroPixels,
        fbHash: frame.fbHash,
        byteLength: frame.rgb565?.byteLength ?? 0,
      })),
      frameIndexByEventSeq,
    };
  }

  function getFrame(atTickMs = undefined) {
    if (atTickMs !== undefined) validateTick(atTickMs, 'atTickMs');
    if (interactiveRecording && atTickMs === undefined) {
      return latestFrame ? { ...latestFrame } : null;
    }
    const targetTick = atTickMs ?? latestVirtualTick;
    if (targetTick === null) return null;
    let best = null;
    if (interactiveRecording && recordingBaseline?.frame &&
        targetTick >= recording?.startTickMs) {
      best = recordingBaseline.frame;
    }
    for (const frame of frames) {
      if (!Number.isInteger(frame.tickMs) || frame.tickMs > targetTick) continue;
      if (!best || compareTimelineEvents(frame, best) >= 0) best = frame;
    }
    return best ? { ...best } : null;
  }

  function exportScenario(name) {
    if (interactiveRecording) throw new Error('Browser recordings are for inspection, not replay from reset');
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('exportScenario requires a non-empty scenario name');
    }
    const untimed = liveInputs.filter(record => !Number.isSafeInteger(record.tickMs) || record.tickMs < 0);
    if (untimed.length) {
      throw new Error(`Cannot export scenario: ${untimed.length} live input(s) have no virtual-tick engine echo yet`);
    }
    const ordered = [...liveInputs].sort((a, b) => (a.tickMs - b.tickMs) || (a.order - b.order));
    const inputs = ordered.map((record, seq) => {
      const event = {
        tickMs: record.tickMs,
        seq,
        control: record.control,
      };
      if (record.pressed !== undefined) event.pressed = record.pressed;
      if (record.value !== undefined) event.value = record.value;
      return event;
    });
    const maxInputTick = inputs.reduce((maximum, event) => Math.max(maximum, event.tickMs), 0);
    const newestObservedTick = Math.max(latestVirtualTick ?? 0, maxInputTick);
    const exportableTxConfig = liveTransmitConfig?.audioFixtureId
      ? copyTransmitConfig(liveTransmitConfig)
      : null;
    const scenario = {
      schemaVersion: exportableTxConfig ? SCENARIO_SCHEMA_VERSION_V2 : SCENARIO_SCHEMA_VERSION,
      name,
      initialState: { mode: 'reset' },
      seed: 0,
      stopTickMs: newestObservedTick + 1,
      firmwareRef: {},
      inputs,
    };
    if (exportableTxConfig) scenario.tx = exportableTxConfig;
    return normalizeScenario(scenario);
  }

  function exportScenarioJson(name) {
    return `${JSON.stringify(exportScenario(name), null, 2)}\n`;
  }

  function replayScenario(scenario, {
    speed = 'normal',
    icountShift = 0,
    timeoutMs = DEFAULT_REPLAY_TIMEOUT_MS,
    imageBytes = undefined,
  } = {}) {
    ensureAlive();
    if (replayState) throw new Error('A UV008 scenario replay is already active');
    if (speed !== 'normal' && speed !== 'accelerated') {
      throw new RangeError('replay speed must be "normal" or "accelerated"');
    }
    if (!Number.isSafeInteger(icountShift) || icountShift < 0) {
      throw new RangeError('icountShift must be a non-negative integer; the default 0 lets the engine use its unshifted icount clock');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new RangeError('timeoutMs must be a positive integer');
    }
    const replayImage = imageBytes === undefined ? lastImageBytes : copyBytes(imageBytes);
    if (!replayImage) {
      throw new Error('replayScenario requires a prior boot(imageBytes): no firmware image has been recorded');
    }
    const normalized = normalizeScenario(scenario);
    validationCase = normalized.schemaVersion === FM_TX_SCENARIO_VERSION ? normalized.validation.caseId : null;
    validationProfile = validationCase ? normalized.validation.profile : null;
    const scheduleLines = scenarioToScheduleLines(normalized);
    const scheduleText = scheduleLines.length ? `${scheduleLines.join('\n')}\n` : '';
    const paced = speed === 'normal';

    const completion = new Promise((resolve, reject) => {
      // This timer must remain referenced in Node: when an engine never exits,
      // it is the only thing that can settle the documented timeout fallback.
      const timer = setTimeout(() => finishReplay('timeout'), timeoutMs);
      replayState = {
        resolve,
        reject,
        timer,
        finished: false,
        scenario: normalized,
        speed,
        icountShift,
        paced,
        stopTickMs: normalized.stopTickMs,
        scheduleLines,
        scheduleText,
      };
    });

    try {
      const scenarioTransmitConfig = normalized.tx ? copyTransmitConfig(normalized.tx) : null;
      setTransmitSessionConfig(
        scenarioTransmitConfig,
        scenarioTransmitConfig ? TRANSMIT_CONFIG_SCENARIO : null,
        normalized.stopTickMs,
      );
      // Pass an independent copy: adapter boot implementations are allowed to
      // transfer or otherwise consume the byte object they receive, while this
      // session must retain immutable image bytes for subsequent replays.
      const bootResult = startBoot(new Uint8Array(replayImage), {
        schedule: scheduleText,
        stopTickMs: normalized.stopTickMs,
        icountShift,
        paced,
        ...(validationCase ? { fmTxCase: validationCase, fmTxProfile: validationProfile } : {}),
      });
      if (bootResult && typeof bootResult.then === 'function') {
        bootResult.catch(error => failReplay(error));
      }
    } catch (error) {
      failReplay(error);
    }
    return completion;
  }

  const api = {
    boot,
    reset,
    destroy,
    setControl,
    replayScenario,
    setTransmitConfig,
    getTransmit,
    getValidation,
    getRegisters,
    getDecodedRegisters,
    getTimeline,
    getFrame,
    startRecording,
    stopRecording,
    getRecording() {
      return recording ? { ...recording } : null;
    },
    getObservationCaptureEnabled: captureEnabled,
    getRecordingBaselineControls() {
      return recordingBaseline ? { ...recordingBaseline.controls } : null;
    },
    exportScenario,
    exportScenarioJson,
    getControlState() {
      // The public live-control state is exactly the shared four-column engine
      // input state: keypad matrix mask, side-button mask, cumulative signed
      // rotary detent position, and volume level.
      return { ...controlState };
    },
    getControlStates() {
      // Backward-compatible plural alias; the shared contract method is the
      // singular getControlState() above.
      return { ...controlState };
    },
    getInputState() {
      return { ...controlState };
    },
    getEngineInputState() {
      return { ...lastEngineInputState };
    },
    getDiagnostics() {
      return {
        status: [...statusLog],
        errors: [...errorLog],
        lastExit,
        pendingInputEchoes: interactiveRecording ? Number(pendingLiveState !== null) : pendingEchoes.length,
        retainedLiveInputs: liveInputs.length,
        retainedFrameSnapshots: frames.length,
      };
    },
  };

  return api;
}
