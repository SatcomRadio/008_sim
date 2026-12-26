import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createNodeUv008Session } from './node-uv008.mjs';
import {
  buttonControlMasks,
  keypadControlMasks,
  normalizeScenario,
} from './scenario.mjs';
import { createSimulatorSession } from './session.mjs';
import { FM_TX_SCENARIO_VERSION } from './fm-tx-validation.mjs';

/**
 * Machine-readable UV008 replay helpers used by both the JSON CLI and the
 * stdio MCP server. The observation stream itself is input/register/frame
 * metadata only; framebuffer pixel payloads are deliberately never serialized.
 */

export const REPLAY_RESULT_SCHEMA_VERSION = 'uv008.replay-result.v1';
export const INSPECT_RESULT_SCHEMA_VERSION = 'uv008.inspect-result.v1';
export const DEFAULT_ICOUNT_SHIFT = 4;
export const DEFAULT_REPLAY_TIMEOUT_MS = 180000;

// uv008-m02 flushes framebuffer snapshots on a 10 ms UI timer while the
// firmware is drawing. A burst therefore represents one logical screen update;
// a quiet interval longer than this value starts another update. The initial
// blank-to-startup drawing has one deterministic 90 ms write gap, so values
// much below 100 ms would incorrectly split that single boot update.
export const FRAME_UPDATE_GAP_MS = 100;

const REGISTER_NAMES = Object.freeze([
  'GPIO1_DR',
  'GPIO1_EXT_PORTA',
  'GPIO2_EXT_PORTA',
  'GPIO0_EXT_PORTA',
  'TIMER0_CTRL',
  'ADC_DATA_AB',
]);

const EVENT_TYPE_ORDER = Object.freeze({
  input: 0,
  register: 1,
  frame: 2,
});

export const UV008_CLI_USAGE = [
  'Usage:',
  '  node cli.mjs uv008 replay --image <path> --scenario <path> [--speed normal|accelerated] [--engine native|wasm] [--icount-shift N]',
  '  node cli.mjs uv008 inspect --image <path> --scenario <path> --at-tick <ms> [--engine native|wasm] [--icount-shift N]',
].join('\n');

export class Uv008CliError extends Error {}

function hex32(value) {
  return `0x${(value >>> 0).toString(16).padStart(8, '0')}`;
}

function numeric(value, label) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = value.startsWith('0x') || value.startsWith('0X')
      ? Number.parseInt(value, 16)
      : Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new TypeError(`${label} must be numeric`);
}

function integerOrNull(value) {
  if (!Number.isFinite(value)) return null;
  return Number.isInteger(value) ? value : null;
}

function compareEvents(a, b) {
  const tickA = Number.isInteger(a.tickMs) ? a.tickMs : -1;
  const tickB = Number.isInteger(b.tickMs) ? b.tickMs : -1;
  if (tickA !== tickB) return tickA - tickB;
  const seqA = Number.isInteger(a.seq) ? a.seq : -1;
  const seqB = Number.isInteger(b.seq) ? b.seq : -1;
  if (seqA !== seqB) return seqA - seqB;
  return (EVENT_TYPE_ORDER[a.type] ?? 99) - (EVENT_TYPE_ORDER[b.type] ?? 99);
}

function normalizeFrameHash(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return (value >>> 0).toString(16).padStart(8, '0');
  }
  const text = String(value).replace(/^0x/i, '').toLowerCase();
  return /^[0-9a-f]{1,8}$/.test(text) ? text.padStart(8, '0') : text;
}

/** Convert one session observation into its stable JSON representation. */
export function canonicalizeObservationEvent(event) {
  if (!event || typeof event !== 'object') {
    throw new TypeError('UV008 observation event must be an object');
  }
  const tickMs = integerOrNull(event.tickMs);
  const seq = integerOrNull(event.seq);
  if (event.type === 'input') {
    return {
      type: 'input',
      tickMs,
      seq,
      keyMask: hex32(numeric(event.keyMask, 'input keyMask')),
      buttonMask: hex32(numeric(event.buttonMask, 'input buttonMask')),
      rotarySteps: numeric(event.rotarySteps, 'input rotarySteps') | 0,
      volume: Math.trunc(numeric(event.volume, 'input volume')),
    };
  }
  if (event.type === 'register') {
    const name = event.name ?? event.regName;
    return {
      type: 'register',
      tickMs,
      seq,
      name,
      addr: hex32(numeric(event.addr ?? event.address, 'register address')),
      oldHex: hex32(numeric(event.oldHex ?? event.oldValue, 'register old value')),
      newHex: hex32(numeric(event.newHex ?? event.newValue, 'register new value')),
    };
  }
  if (event.type === 'frame') {
    return {
      type: 'frame',
      tickMs,
      seq,
      frameSeq: integerOrNull(event.frameSeq),
      pixels: Math.trunc(numeric(event.pixels ?? event.pixelsWritten, 'frame pixels')),
      nonzero: Math.trunc(numeric(event.nonzero ?? event.nonzeroPixels, 'frame nonzero pixels')),
      hash: normalizeFrameHash(event.hash ?? event.fbHash),
    };
  }
  throw new TypeError(`Unsupported UV008 observation event type "${event.type}"`);
}

/** Canonicalize and deterministically order a complete observation stream. */
export function canonicalizeObservationEvents(events) {
  if (!Array.isArray(events)) throw new TypeError('UV008 events must be an array');
  return events.map(canonicalizeObservationEvent).sort(compareEvents);
}

function frameEvents(events) {
  return events
    .filter(event => event && event.type === 'frame' && Number.isInteger(event.tickMs))
    .sort(compareEvents);
}

/**
 * Collapse periodic framebuffer flushes into logical screen-update bursts.
 *
 * Each returned update uses the first flush tick as `tickMs`/`startTickMs` and
 * the last flush hash in the burst as `hash`. This is the display-level frame
 * view exposed in replay summaries and inspect output: intermediate flushes
 * remain available verbatim in `events`, but they are partial drawing states
 * rather than independent stable screens.
 */
export function collapseFrameUpdates(events, { gapMs = FRAME_UPDATE_GAP_MS } = {}) {
  if (!Number.isSafeInteger(gapMs) || gapMs < 1) {
    throw new RangeError('frame update gap must be a positive integer millisecond count');
  }
  const groups = [];
  for (const event of frameEvents(events)) {
    let group = groups.at(-1);
    if (!group || event.tickMs - group.last.tickMs > gapMs) {
      group = { first: event, last: event, count: 0 };
      groups.push(group);
    }
    group.last = event;
    group.count++;
  }
  return groups.map(group => ({
    tickMs: group.first.tickMs,
    startTickMs: group.first.tickMs,
    endTickMs: group.last.tickMs,
    startSeq: group.first.seq,
    endSeq: group.last.seq,
    frameCount: group.count,
    startFrameSeq: group.first.frameSeq,
    endFrameSeq: group.last.frameSeq,
    pixels: group.last.pixels,
    nonzero: group.last.nonzero,
    hash: group.last.hash,
  }));
}

/** Ordered first occurrences of logical screen-update content hashes. */
export function orderedFrameUpdateHashes(events) {
  const seen = new Set();
  const hashes = [];
  for (const update of collapseFrameUpdates(events)) {
    if (update.hash === undefined || seen.has(update.hash)) continue;
    seen.add(update.hash);
    hashes.push(update.hash);
  }
  return hashes;
}

/** Hash of the newest logical frame update whose drawing started at or before tickMs. */
export function frameHashAtTick(events, tickMs) {
  let newest = null;
  for (const update of collapseFrameUpdates(events)) {
    if (update.startTickMs > tickMs) break;
    newest = update;
  }
  return newest?.hash ?? null;
}

/** Extract the exact register-transition objects used in replay results. */
export function registerTransitionsFromEvents(events) {
  return events
    .filter(event => event.type === 'register')
    .sort(compareEvents)
    .map(event => ({
      tickMs: event.tickMs,
      seq: event.seq,
      name: event.name,
      addr: event.addr,
      oldHex: event.oldHex,
      newHex: event.newHex,
    }));
}

/** Fold register transitions at an integer virtual tick into hex values. */
export function foldRegistersAtTick(events, tickMs) {
  validateTick(tickMs, 'tickMs');
  const values = Object.fromEntries(REGISTER_NAMES.map(name => [
    name,
    name.endsWith('_EXT_PORTA') ? '0xffffffff' : '0x00000000',
  ]));
  for (const event of [...events].filter(event => event.type === 'register').sort(compareEvents)) {
    if (!Number.isInteger(event.tickMs) || event.tickMs > tickMs) continue;
    if (Object.hasOwn(values, event.name)) values[event.name] = event.newHex;
  }
  return values;
}

function parseMask(value) {
  return numeric(value, 'input mask') >>> 0;
}

/** Fold input echoes at an integer virtual tick into control/switch state. */
export function foldControlsAtTick(events, tickMs) {
  validateTick(tickMs, 'tickMs');
  let latest = null;
  for (const event of [...events].filter(event => event.type === 'input').sort(compareEvents)) {
    if (!Number.isInteger(event.tickMs) || event.tickMs > tickMs) continue;
    latest = event;
  }
  const keyMask = latest ? parseMask(latest.keyMask) : 0;
  const buttonMask = latest ? parseMask(latest.buttonMask) : 0;
  const rotarySteps = latest ? numeric(latest.rotarySteps, 'rotarySteps') | 0 : 0;
  const volume = latest ? Math.trunc(numeric(latest.volume, 'volume')) : 0;
  const keys = Object.fromEntries(Object.entries(keypadControlMasks).map(([name, mask]) => [
    name,
    (keyMask & mask) !== 0,
  ]));
  const buttons = Object.fromEntries(Object.entries(buttonControlMasks).map(([name, mask]) => [
    name,
    (buttonMask & mask) !== 0,
  ]));
  return {
    keyMask: hex32(keyMask),
    buttonMask: hex32(buttonMask),
    rotarySteps,
    rotaryPosition: rotarySteps,
    volume,
    keys,
    buttons,
    // Flat aliases make the common inspect use case ergonomic:
    // controls.MENU_OK or controls.PTT can be read directly.
    ...keys,
    ...buttons,
  };
}

function validateTick(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
}

function validateEngine(engine) {
  if (engine !== 'native' && engine !== 'wasm') {
    throw new Uv008CliError(`engine must be "native" or "wasm", got "${engine}"`);
  }
  return engine;
}

function validateSpeed(speed) {
  if (speed !== 'normal' && speed !== 'accelerated') {
    throw new Uv008CliError(`speed must be "normal" or "accelerated", got "${speed}"`);
  }
  return speed;
}

function validateIcountShift(icountShift) {
  if (!Number.isSafeInteger(icountShift) || icountShift < 0) {
    throw new Uv008CliError('icount shift must be a non-negative integer');
  }
  return icountShift;
}

function readFileForCli(path, label) {
  if (typeof path !== 'string' || path.length === 0) {
    throw new Uv008CliError(`${label} path must be a non-empty string`);
  }
  try {
    return readFileSync(path);
  } catch (error) {
    throw new Uv008CliError(`cannot read ${label} at ${path}: ${error.message}`);
  }
}

export function loadScenarioFile(scenarioPath) {
  const text = readFileForCli(scenarioPath, 'scenario file').toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Uv008CliError(`scenario file ${scenarioPath} is not valid JSON: ${error.message}`);
  }
  try {
    return {
      scenario: normalizeScenario(parsed),
      scenarioFile: resolve(scenarioPath),
    };
  } catch (error) {
    throw new Uv008CliError(error.message);
  }
}

function verifyFirmwareReference(scenario, imageBytes) {
  const expected = scenario?.firmwareRef?.expectedSha256;
  if (expected === undefined) return;
  const actual = createHash('sha256').update(imageBytes).digest('hex');
  if (actual !== expected.toLowerCase()) {
    throw new Uv008CliError(
      `firmware image SHA-256 mismatch: scenario expects ${expected.toLowerCase()} but image is ${actual}`,
    );
  }
}

/** Build the public uv008.replay-result.v1 object from a session replay. */
export function buildReplayResult({
  engine,
  speed,
  icountShift,
  scenarioFile = null,
  scenario,
  stopTickMs,
  events,
  exit,
  transmit = null,
  validation = null,
}) {
  const canonicalEvents = canonicalizeObservationEvents(events);
  const frameUpdates = collapseFrameUpdates(canonicalEvents);
  const cleanExit = exit !== null && exit !== undefined &&
    exit.code === 0 &&
    (exit.signal === null || exit.signal === undefined) &&
    exit.forced !== true;
  const result = {
    schemaVersion: REPLAY_RESULT_SCHEMA_VERSION,
    engine,
    speed,
    icountShift,
    scenarioFile,
    stopTickMs: stopTickMs ?? scenario?.stopTickMs ?? null,
    exitedCleanly: cleanExit,
    finalFrameHash: frameUpdates.at(-1)?.hash ?? null,
    frameHashes: orderedFrameUpdateHashes(canonicalEvents),
    registerTransitions: registerTransitionsFromEvents(canonicalEvents),
    events: canonicalEvents,
  };
  // Keep legacy v1 output byte-shape unchanged: the additive M05 projection is
  // present only for modeled sessions/scenarios.
  if (transmit !== null && transmit !== undefined) result.transmit = transmit;
  if (validation) result.validation = validation;
  return result;
}

/**
 * Execute one bounded deterministic replay. The session API intentionally
 * requires an earlier boot to remember image bytes, so this helper boots a
 * short-lived accelerated live machine and immediately replaces it with the
 * fresh scheduled boot owned by replayScenario().
 */
export async function runUv008Replay({
  imagePath,
  imageBytes = undefined,
  scenarioPath,
  scenario = undefined,
  engine = 'native',
  speed = 'normal',
  icountShift = DEFAULT_ICOUNT_SHIFT,
  timeoutMs = DEFAULT_REPLAY_TIMEOUT_MS,
  transmitThroughTickMs = undefined,
} = {}) {
  validateEngine(engine);
  validateSpeed(speed);
  validateIcountShift(icountShift);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Uv008CliError('replay timeout must be a positive integer millisecond count');
  }

  let resolvedScenarioFile = null;
  let scenarioObject = scenario;
  if (scenarioObject === undefined) {
    const loaded = loadScenarioFile(scenarioPath);
    scenarioObject = loaded.scenario;
    resolvedScenarioFile = loaded.scenarioFile;
  } else {
    try {
      scenarioObject = normalizeScenario(scenarioObject);
    } catch (error) {
      throw new Uv008CliError(error.message);
    }
    if (scenarioPath !== undefined) resolvedScenarioFile = resolve(scenarioPath);
  }

  const image = imageBytes ?? readFileForCli(imagePath, 'firmware image');
  verifyFirmwareReference(scenarioObject, image);

  const adapter = createNodeUv008Session({ engine });
  const session = createSimulatorSession(adapter);
  try {
    const validationReplay = scenarioObject.schemaVersion === FM_TX_SCENARIO_VERSION;
    if (!validationReplay) await session.boot(image, { icountShift, paced: false });
    const replay = await session.replayScenario(scenarioObject, {
      speed,
      icountShift,
      timeoutMs,
      ...(validationReplay ? { imageBytes: image } : {}),
    });
    const transmit = transmitThroughTickMs === undefined
      ? replay.transmit
      : session.getTransmit({ throughTickMs: transmitThroughTickMs });
    return buildReplayResult({
      engine,
      speed,
      icountShift,
      scenarioFile: resolvedScenarioFile,
      scenario: replay.scenario,
      stopTickMs: replay.stopTickMs,
      events: replay.events,
      exit: replay.exit,
      transmit,
      validation: transmitThroughTickMs === undefined ? replay.validation : session.getValidation({ throughTickMs: transmitThroughTickMs }),
    });
  } finally {
    await session.destroy();
  }
}

/** Build the public uv008.inspect-result.v1 object for a canonical event stream. */
export function buildInspectResult(events, tickMs, { transmit = null, validation = null } = {}) {
  validateTick(tickMs, 'at-tick');
  const canonicalEvents = canonicalizeObservationEvents(events);
  const result = {
    schemaVersion: INSPECT_RESULT_SCHEMA_VERSION,
    tickMs,
    frameHash: frameHashAtTick(canonicalEvents, tickMs),
    controls: foldControlsAtTick(canonicalEvents, tickMs),
    registers: foldRegistersAtTick(canonicalEvents, tickMs),
  };
  if (transmit !== null && transmit !== undefined) result.transmit = transmit;
  if (validation) result.validation = validation;
  return result;
}

function parseNonNegativeIntegerOption(text, label) {
  if (!/^\d+$/.test(text)) {
    throw new Uv008CliError(`${label} must be a non-negative integer`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new Uv008CliError(`${label} must be a safe integer`);
  }
  return value;
}

function parseOptions(args, allowed) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (!token.startsWith('--')) {
      throw new Uv008CliError(`unexpected positional argument "${token}"\n${UV008_CLI_USAGE}`);
    }
    const name = token.slice(2);
    if (!allowed.has(name)) {
      throw new Uv008CliError(`unknown option --${name}\n${UV008_CLI_USAGE}`);
    }
    if (Object.hasOwn(options, name)) {
      throw new Uv008CliError(`duplicate option --${name}`);
    }
    if (index + 1 >= args.length) {
      throw new Uv008CliError(`missing value for --${name}`);
    }
    options[name] = args[++index];
  }
  return options;
}

function requireOption(options, name) {
  if (options[name] === undefined || options[name] === '') {
    throw new Uv008CliError(`missing required option --${name}\n${UV008_CLI_USAGE}`);
  }
  return options[name];
}

/**
 * Execute a UV008 CLI subcommand and return the object to print as the single
 * stdout JSON document. Throws Uv008CliError for usage/validation failures.
 */
export async function executeUv008Command(args) {
  if (!Array.isArray(args) || args.length === 0) {
    throw new Uv008CliError(UV008_CLI_USAGE);
  }
  const [subcommand, ...rest] = args;
  if (subcommand === 'replay') {
    const options = parseOptions(rest, new Set(['image', 'scenario', 'speed', 'engine', 'icount-shift']));
    const speed = validateSpeed(options.speed ?? 'normal');
    const engine = validateEngine(options.engine ?? 'native');
    const icountShift = validateIcountShift(
      options['icount-shift'] === undefined
        ? DEFAULT_ICOUNT_SHIFT
        : parseNonNegativeIntegerOption(options['icount-shift'], '--icount-shift'),
    );
    return runUv008Replay({
      imagePath: requireOption(options, 'image'),
      scenarioPath: requireOption(options, 'scenario'),
      speed,
      engine,
      icountShift,
    });
  }
  if (subcommand === 'inspect') {
    const options = parseOptions(rest, new Set(['image', 'scenario', 'at-tick', 'engine', 'icount-shift']));
    const engine = validateEngine(options.engine ?? 'native');
    const icountShift = validateIcountShift(
      options['icount-shift'] === undefined
        ? DEFAULT_ICOUNT_SHIFT
        : parseNonNegativeIntegerOption(options['icount-shift'], '--icount-shift'),
    );
    const atTick = parseNonNegativeIntegerOption(requireOption(options, 'at-tick'), '--at-tick');
    const replay = await runUv008Replay({
      imagePath: requireOption(options, 'image'),
      scenarioPath: requireOption(options, 'scenario'),
      // Speed is intentionally not an inspect option: both paced and maximum-
      // speed runs are bit-identical at a pinned icount shift, so the faster
      // deterministic replay is sufficient.
      speed: 'accelerated',
      engine,
      icountShift,
      transmitThroughTickMs: atTick,
    });
    return buildInspectResult(replay.events, atTick, { transmit: replay.transmit, validation: replay.validation });
  }
  throw new Uv008CliError(`unknown uv008 subcommand "${subcommand}"\n${UV008_CLI_USAGE}`);
}
