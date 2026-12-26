/**
 * UV008 replay scenario schema and compiler.
 *
 * Canonical control names in schema uv008.scenario.v1 are exactly:
 *
 * Keypad matrix keys:
 *   RIGHT, EXIT_BACK, KEY_3, KEY_6, KEY_9, HASH,
 *   UP, DOWN, KEY_2, KEY_5, KEY_8, KEY_0,
 *   LEFT, MENU_OK, KEY_1, KEY_4, KEY_7, STAR
 *
 * Side buttons:
 *   PTT, SK1, SK2, TOP
 *
 * Synthesized rotary/volume controls and the BLACK/POWER input:
 *   ROTARY_CW, ROTARY_CCW, VOLUME, POWER
 *
 * Keypad and side-button events require an explicit boolean `pressed` field.
 * ROTARY_CW/ROTARY_CCW use `value` as a positive integer detent count (default
 * 1). VOLUME requires integer `value` in the inclusive range 0..32. POWER
 * requires boolean `pressed` and compiles into engine schedule lines exactly
 * like the other side-button inputs.
 *
 * The bit assignments below come from the uv008-m02 machine. Matrix bit indexes
 * are row-major positions 0..17 as documented for the radio. Side-button masks
 * are the machine input mask bits. POWER is the schema name for machine button
 * bit 0x20 (GPIO1_EXT bit 16, the second top input scanned by the firmware).
 * Note the hardware truth documented in m04-board-evidence.md: the physical
 * power/volume knob is a mechanical switch plus analog potentiometer with no
 * software-visible power input at all, so true power-on/power-off remains the
 * session-level boot/stop lifecycle; the POWER control here is the closest
 * firmware-visible input bit and is exerciseable like any side button.
 */
import { validateTxConfig } from './tx-model.mjs';
import { FM_TX_SCENARIO_VERSION, validateFmTxScenario } from './fm-tx-validation.mjs';

export const SCENARIO_SCHEMA_VERSION = 'uv008.scenario.v1';
export const SCENARIO_SCHEMA_VERSION_V2 = 'uv008.scenario.v2';

export const keypadControlMasks = Object.freeze({
  RIGHT: 1 << 0,
  EXIT_BACK: 1 << 1,
  KEY_3: 1 << 2,
  KEY_6: 1 << 3,
  KEY_9: 1 << 4,
  HASH: 1 << 5,
  UP: 1 << 6,
  DOWN: 1 << 7,
  KEY_2: 1 << 8,
  KEY_5: 1 << 9,
  KEY_8: 1 << 10,
  KEY_0: 1 << 11,
  LEFT: 1 << 12,
  MENU_OK: 1 << 13,
  KEY_1: 1 << 14,
  KEY_4: 1 << 15,
  KEY_7: 1 << 16,
  STAR: 1 << 17,
});

export const buttonControlMasks = Object.freeze({
  SK1: 0x01,
  SK2: 0x02,
  PTT: 0x04,
  POWER: 0x20,
  TOP: 0x10,
});

/** Combined key/button mask table for reuse by session and adapter code. */
export const controlMasks = Object.freeze({
  ...keypadControlMasks,
  ...buttonControlMasks,
});

export const controlKinds = Object.freeze({
  ...Object.fromEntries(Object.keys(keypadControlMasks).map(name => [name, 'keypad'])),
  ...Object.fromEntries(Object.keys(buttonControlMasks).map(name => [name, 'button'])),
  ROTARY_CW: 'rotary',
  ROTARY_CCW: 'rotary',
  VOLUME: 'volume',
  POWER: 'power',
});

export const controlNames = Object.freeze(Object.keys(controlKinds).sort());

const CONTROL_NAME_SET = new Set(controlNames);
const MAX_SCENARIO_JSON_BYTES = 256 * 1024 - 1;
const LONG_BLOB_STRING_LENGTH = 4096;
const INT32_MIN = -0x80000000;
const INT32_MAX = 0x7fffffff;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(message, schemaVersion = SCENARIO_SCHEMA_VERSION) {
  throw new Error(`Invalid ${schemaVersion} scenario: ${message}`);
}

function requireInteger(value, label, { minimum = 0, schemaVersion = SCENARIO_SCHEMA_VERSION } = {}) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    fail(`${label} must be an integer >= ${minimum}`, schemaVersion);
  }
}

function compareKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function deepSortObject(value) {
  if (Array.isArray(value)) {
    return value.map(deepSortObject);
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const result = {};
  for (const key of Object.keys(value).sort(compareKeys)) {
    result[key] = deepSortObject(value[key]);
  }
  return result;
}

function utf8Length(text) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i++;
      }
    }
    length += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return length;
}

function isLongHexOrBase64(text) {
  if (text.length <= LONG_BLOB_STRING_LENGTH) return false;
  const compact = text.replace(/\s+/g, '');
  if (compact.length <= LONG_BLOB_STRING_LENGTH) return false;
  // Hex is also within the base64 alphabet, so one charset check covers both.
  // Base64url characters are accepted as well because exporters sometimes use
  // that alphabet for embedded binary objects.
  return /^[A-Za-z0-9+/_-]*={0,2}$/.test(compact);
}

/**
 * Reject firmware or other binary blobs embedded in a scenario object.
 *
 * The check is intentionally conservative: any string value stored under a key
 * whose name contains firmware/image/binary/blob is rejected, and any string
 * longer than 4096 characters consisting of hexadecimal or base64/base64url
 * characters is rejected at any depth. The complete serialized representation
 * must also be smaller than 256 KiB. Returns true when the object passes.
 */
export function validateNoFirmwareBytes(raw) {
  let serialized;
  try {
    serialized = JSON.stringify(raw);
  } catch (error) {
    throw new Error(`Scenario cannot be serialized as JSON: ${error.message}`);
  }
  if (typeof serialized !== 'string') {
    throw new Error('Scenario cannot be serialized as JSON');
  }
  const bytes = utf8Length(serialized);
  if (bytes > MAX_SCENARIO_JSON_BYTES) {
    throw new Error(`Scenario JSON is ${bytes} bytes; it must be smaller than 256 KiB`);
  }

  const seen = new Set();
  function visit(value, keyPath) {
    if (typeof value === 'string') {
      const key = keyPath.at(-1) || '';
      if (/(?:firmware|image|binary|blob)/i.test(key)) {
        throw new Error(`Scenario embeds a string under binary-like key "${key}"`);
      }
      if (isLongHexOrBase64(value)) {
        throw new Error(`Scenario embeds a suspiciously long hex/base64 string at "${keyPath.join('.') || '<root>'}"`);
      }
      return;
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) throw new Error('Scenario contains a circular array reference');
      seen.add(value);
      for (const item of value) visit(item, keyPath);
      seen.delete(value);
      return;
    }
    if (isPlainObject(value)) {
      if (seen.has(value)) throw new Error('Scenario contains a circular object reference');
      seen.add(value);
      for (const key of Object.keys(value)) {
        visit(value[key], [...keyPath, key]);
      }
      seen.delete(value);
    }
  }
  visit(raw, []);
  return true;
}

function validateControlEvent(event, index, schemaVersion = SCENARIO_SCHEMA_VERSION) {
  const label = `inputs[${index}]`;
  if (!isPlainObject(event)) fail(`${label} must be an object`, schemaVersion);
  requireInteger(event.tickMs, `${label}.tickMs`, { schemaVersion });
  requireInteger(event.seq, `${label}.seq`, { schemaVersion });
  if (typeof event.control !== 'string' || !CONTROL_NAME_SET.has(event.control)) {
    fail(`${label}.control is not a known UV008 control name`, schemaVersion);
  }
  if (event.pressed !== undefined && typeof event.pressed !== 'boolean') {
    fail(`${label}.pressed must be a boolean when present`, schemaVersion);
  }

  const kind = controlKinds[event.control];
  if ((kind === 'keypad' || kind === 'button') && typeof event.pressed !== 'boolean') {
    fail(`${label}.pressed is required for ${event.control}`, schemaVersion);
  }
  if (kind === 'power' && typeof event.pressed !== 'boolean') {
    fail(`${label}.pressed is required for POWER`, schemaVersion);
  }

  if (kind === 'rotary') {
    if (event.pressed !== undefined) {
      fail(`${label}.pressed is meaningless for ${event.control}`, schemaVersion);
    }
    if (event.value !== undefined && (!Number.isSafeInteger(event.value) || event.value < 1)) {
      fail(`${label}.value must be a positive integer detent count for ${event.control}`, schemaVersion);
    }
  } else if (kind === 'volume') {
    if (event.pressed !== undefined) {
      fail(`${label}.pressed is meaningless for VOLUME`);
    }
    if (!Number.isSafeInteger(event.value) || event.value < 0 || event.value > 32) {
      fail(`${label}.value is required and must be an integer in the range 0..32 for VOLUME`, schemaVersion);
    }
  } else if (event.value !== undefined) {
    fail(`${label}.value is meaningless for ${event.control}`, schemaVersion);
  }
}

/**
 * Validate and canonicalize a scenario object without mutating it.
 *
 * The result is a deep copy whose object keys are sorted recursively. The
 * `inputs` array itself is sorted by `(tickMs, seq)`. Unknown top-level fields
 * are preserved deliberately (the schema uses an ignore-unknown policy for
 * metadata such as `notes`); nested unknown fields are copied as well, while
 * all schema-controlled fields are validated strictly.
 */
export function normalizeScenario(raw) {
  if (!isPlainObject(raw)) fail('scenario must be an object');
  const schemaVersion = raw.schemaVersion;
  if (schemaVersion !== SCENARIO_SCHEMA_VERSION && schemaVersion !== SCENARIO_SCHEMA_VERSION_V2 &&
      schemaVersion !== FM_TX_SCENARIO_VERSION) {
    fail(`schemaVersion must be exactly "${SCENARIO_SCHEMA_VERSION}", "${SCENARIO_SCHEMA_VERSION_V2}", or "${FM_TX_SCENARIO_VERSION}"`);
  }
  validateNoFirmwareBytes(raw);

  if (typeof raw.name !== 'string') fail('name must be a string');
  if (!isPlainObject(raw.initialState) || raw.initialState.mode !== 'reset') {
    fail('initialState.mode must be exactly "reset"');
  }
  if (!Number.isSafeInteger(raw.seed) || raw.seed < 0) {
    fail('seed must be a non-negative integer');
  }
  requireInteger(raw.stopTickMs, 'stopTickMs', { schemaVersion });
  if (!isPlainObject(raw.firmwareRef)) fail('firmwareRef must be an object');
  if (raw.firmwareRef.expectedSha256 !== undefined) {
    if (typeof raw.firmwareRef.expectedSha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(raw.firmwareRef.expectedSha256)) {
      fail('firmwareRef.expectedSha256 must be a 64-character hexadecimal SHA-256 string');
    }
  }
  if (!Array.isArray(raw.inputs)) fail('inputs must be an array');

  const seenOrder = new Set();
  raw.inputs.forEach((event, index) => {
    validateControlEvent(event, index, schemaVersion);
    const key = `${event.tickMs}\0${event.seq}`;
    if (seenOrder.has(key)) {
      fail(`duplicate input ordering pair (tickMs=${event.tickMs}, seq=${event.seq})`);
    }
    seenOrder.add(key);
  });

  if (schemaVersion === SCENARIO_SCHEMA_VERSION_V2) {
    if (!isPlainObject(raw.tx)) fail('tx must be an object', schemaVersion);
    try {
      validateTxConfig(raw.tx);
    } catch (error) {
      fail(error.message.replace(/^Invalid modeled transmit configuration: /, ''), schemaVersion);
    }
    raw.inputs.forEach((event, index) => {
      if (event.control === 'PTT' && event.tickMs > raw.stopTickMs) {
        fail(`inputs[${index}].tickMs for a PTT edge must be within [0, stopTickMs]`, schemaVersion);
      }
    });
  }

  if (schemaVersion === FM_TX_SCENARIO_VERSION) validateFmTxScenario(raw);
  const copy = deepSortObject(raw);
  if (copy.firmwareRef.expectedSha256 !== undefined) {
    copy.firmwareRef.expectedSha256 = copy.firmwareRef.expectedSha256.toLowerCase();
  }
  copy.inputs = copy.inputs
    .map(event => deepSortObject(event))
    .sort((a, b) => (a.tickMs - b.tickMs) || (a.seq - b.seq));
  return deepSortObject(copy);
}

/**
 * Compile control actions into engine schedule lines.
 *
 * Returns an array of decimal text lines in the exact engine format:
 * `<tickMs> <seq> <keyMask> <buttonMask> <rotarySteps> <volume>`.
 * Each line is the cumulative input state immediately after applying that
 * scenario event. Events are ordered strictly by `(tickMs, seq)`. POWER/BLACK
 * uses fixed button bit 0x20 exactly like the other side-button inputs.
 */
export function scenarioToScheduleLines(scenario) {
  const normalized = normalizeScenario(scenario);
  let keyMask = 0;
  let buttonMask = 0;
  let rotarySteps = 0;
  let volume = 0;
  const lines = [];

  for (const event of normalized.inputs) {
    const kind = controlKinds[event.control];
    if (kind === 'keypad' || kind === 'button' || kind === 'power') {
      // normalizeScenario enforces this as schema validity; keep the explicit
      // guard here as well because this compiler is the security-sensitive
      // boundary at which no implicit default press may ever be invented.
      if (typeof event.pressed !== 'boolean') {
        fail(`${event.control} at tickMs ${event.tickMs} seq ${event.seq} requires explicit boolean pressed`);
      }
      const mask = controlMasks[event.control];
      if (kind === 'keypad') {
        keyMask = event.pressed ? (keyMask | mask) >>> 0 : (keyMask & ~mask) >>> 0;
      } else {
        buttonMask = event.pressed ? (buttonMask | mask) >>> 0 : (buttonMask & ~mask) >>> 0;
      }
    } else if (kind === 'rotary') {
      const detents = event.value === undefined ? 1 : event.value;
      rotarySteps += event.control === 'ROTARY_CW' ? detents : -detents;
      if (rotarySteps < INT32_MIN || rotarySteps > INT32_MAX) {
        fail(`cumulative rotarySteps exceeds signed 32-bit range at tickMs ${event.tickMs} seq ${event.seq}`);
      }
    } else if (kind === 'volume') {
      if (!Number.isSafeInteger(event.value) || event.value < 0 || event.value > 32) {
        fail(`VOLUME at tickMs ${event.tickMs} seq ${event.seq} requires integer value 0..32`);
      }
      volume = event.value;
    }
    lines.push(`${event.tickMs} ${event.seq} ${keyMask >>> 0} ${buttonMask >>> 0} ${rotarySteps} ${volume}`);
  }
  return lines;
}

/** Compile a scenario to the exact schedule file text consumed by uv008-m02. */
export function scenarioToScheduleText(scenario) {
  const lines = scenarioToScheduleLines(scenario);
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/** Convenience alias with the shorter name used by harness integrations. */
export function compileScenario(scenario) {
  return scenarioToScheduleLines(scenario);
}

/** Convenience alias returning the final newline-terminated schedule text. */
export function compileScenarioText(scenario) {
  return scenarioToScheduleText(scenario);
}
