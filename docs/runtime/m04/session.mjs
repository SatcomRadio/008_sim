import {
  SCENARIO_SCHEMA_VERSION,
  buttonControlMasks,
  controlKinds,
  keypadControlMasks,
  normalizeScenario,
  scenarioToScheduleLines,
} from './scenario.mjs';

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
export function createSimulatorSession(adapter) {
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
  const frameDataByHash = new Map();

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

  function recordTimelineEvent(event) {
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
    if (Number.isInteger(event.tickMs)) {
      latestVirtualTick = latestVirtualTick === null ? event.tickMs : Math.max(latestVirtualTick, event.tickMs);
    }
    notifyReplayEvent(event);
    return event;
  }

  function reconcileInputEcho(event) {
    const echoState = stateFromInputEvent(event);
    lastEngineInputState = { ...echoState };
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

  function clearBootState() {
    timelineEvents = [];
    frames = [];
    frameDataByHash.clear();
    liveInputs = [];
    pendingEchoes = [];
    latestVirtualTick = null;
    lastExit = null;
    controlState = { keyMask: 0, buttonMask: 0, rotarySteps: 0, volume: 0 };
    lastEngineInputState = { ...controlState };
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
    const timeline = api.getTimeline();
    state.resolve({
      schemaVersion: SCENARIO_SCHEMA_VERSION,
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
    lastExit = typeof payload === 'number' ? { type: 'exited', code: payload } : payload;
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
    recordTimelineEvent(normalized);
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

  function boot(imageBytes, options = {}) {
    ensureAlive();
    const stored = copyBytes(imageBytes);
    if (stored.byteLength === 0) throw new Error('Cannot boot an empty UV008 firmware image');
    lastImageBytes = stored;
    clearBootState();
    return adapter.boot(imageBytes, { ...options });
  }

  function reset() {
    ensureAlive();
    clearBootState();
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
    record.stateAfter = { ...next };
    controlState = next;
    liveInputs.push(record);
    if (stateChanging) {
      pendingEchoes.push(record);
    } else {
      // Rewriting an unchanged input file cannot produce an applied-state echo.
      // Use the newest tick already established by the engine if there is one;
      // otherwise the action is genuinely unechoed and remains null.
      record.tickMs = latestVirtualTick;
    }

    try {
      adapter.setInput({ ...next });
    } catch (error) {
      controlState = previous;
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

  function getRegisters(atTickMs = undefined) {
    if (atTickMs !== undefined) validateTick(atTickMs, 'atTickMs');
    const targetTick = atTickMs ?? latestVirtualTick;
    const values = new Map();
    const observed = new Map();
    for (const name of REGISTER_NAMES) {
      values.set(name, baselineForRegister(name));
      observed.set(name, { observed: false, lastTickMs: null, lastSeq: null });
    }

    const relevant = timelineEvents
      .filter(event => event.type === 'register' && values.has(event.regName))
      .filter(event => Number.isInteger(event.tickMs) && (targetTick === null || event.tickMs <= targetTick))
      .sort(compareTimelineEvents);
    for (const event of relevant) {
      values.set(event.regName, uint32(event.newValue));
      observed.set(event.regName, {
        observed: true,
        lastTickMs: event.tickMs,
        lastSeq: event.seq,
      });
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
    const targetTick = atTickMs ?? latestVirtualTick;
    if (targetTick === null) return null;
    let best = null;
    for (const frame of frames) {
      if (!Number.isInteger(frame.tickMs) || frame.tickMs > targetTick) continue;
      if (!best || compareTimelineEvents(frame, best) >= 0) best = frame;
    }
    return best ? { ...best } : null;
  }

  function exportScenario(name) {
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
    const scenario = {
      schemaVersion: SCENARIO_SCHEMA_VERSION,
      name,
      initialState: { mode: 'reset' },
      seed: 0,
      stopTickMs: newestObservedTick + 1,
      firmwareRef: {},
      inputs,
    };
    return normalizeScenario(scenario);
  }

  function exportScenarioJson(name) {
    return `${JSON.stringify(exportScenario(name), null, 2)}\n`;
  }

  function replayScenario(scenario, {
    speed = 'normal',
    icountShift = 0,
    timeoutMs = DEFAULT_REPLAY_TIMEOUT_MS,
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
    if (!lastImageBytes) {
      throw new Error('replayScenario requires a prior boot(imageBytes): no firmware image has been recorded');
    }
    const normalized = normalizeScenario(scenario);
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
      // Pass an independent copy: adapter boot implementations are allowed to
      // transfer or otherwise consume the byte object they receive, while this
      // session must retain immutable image bytes for subsequent replays.
      const bootResult = boot(new Uint8Array(lastImageBytes), {
        schedule: scheduleText,
        stopTickMs: normalized.stopTickMs,
        icountShift,
        paced,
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
    getRegisters,
    getDecodedRegisters,
    getTimeline,
    getFrame,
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
        pendingInputEchoes: pendingEchoes.length,
      };
    },
  };

  return api;
}
