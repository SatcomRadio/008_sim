/**
 * M05 modeled transmit parameters and fixed demo-band spectrum projection.
 *
 * This is a behavioral simulator model only. Frequencies select bins in a
 * limited demonstration band and relativePower is an arbitrary 1..100 relative
 * scale; neither is a firmware tuning measurement, calibrated power, dBm, or
 * real RF emission.
 */

export const TX_WATERFALL_START_HZ = 144000000;
export const TX_WATERFALL_END_HZ = 144256000;
export const TX_WATERFALL_BIN_COUNT = 256;
export const TX_WATERFALL_BIN_WIDTH_HZ = 1000;
export const TX_ROW_INTERVAL_MS = 10;
export const TX_MAX_ROWS = 200;
export const TX_MODE = 'modeled';
export const TX_AUDIO_FIXTURE_SQUARE = 'm05-square-v1';
export const TX_AUDIO_FIXTURE_IDS = Object.freeze([TX_AUDIO_FIXTURE_SQUARE]);

const TX_CONFIG_KEYS = Object.freeze([
  'mode',
  'centerHz',
  'bandwidthHz',
  'relativePower',
  'audioFixtureId',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(message) {
  throw new Error(`Invalid modeled transmit configuration: ${message}`);
}

function requireInteger(value, label) {
  if (!Number.isSafeInteger(value)) fail(`${label} must be an integer`);
}

/**
 * Validate and copy a modeled TX configuration without mutating the input.
 *
 * The v1 M05 contract is deliberately closed: exactly the five documented keys
 * are accepted. audioFixtureId may be null (no deterministic audio input) or
 * one allowlisted fixture identifier; raw PCM, paths, URLs, and arbitrary ids
 * are rejected here rather than sanitized later.
 */
export function validateTxConfig(raw) {
  if (!isPlainObject(raw)) fail('tx must be an object');
  for (const key of Object.keys(raw)) {
    if (!TX_CONFIG_KEYS.includes(key)) fail(`tx.${key} is not part of the modeled TX contract`);
  }
  for (const key of TX_CONFIG_KEYS) {
    if (!Object.hasOwn(raw, key)) fail(`tx.${key} is required`);
  }
  if (raw.mode !== TX_MODE) fail('tx.mode must be exactly "modeled"');
  requireInteger(raw.centerHz, 'tx.centerHz');
  requireInteger(raw.bandwidthHz, 'tx.bandwidthHz');
  requireInteger(raw.relativePower, 'tx.relativePower');
  if (raw.bandwidthHz < TX_WATERFALL_BIN_WIDTH_HZ) {
    fail(`tx.bandwidthHz must be at least ${TX_WATERFALL_BIN_WIDTH_HZ}`);
  }
  if (raw.relativePower < 1 || raw.relativePower > 100) {
    fail('tx.relativePower must be in the range 1..100');
  }
  if (raw.audioFixtureId !== null && !TX_AUDIO_FIXTURE_IDS.includes(raw.audioFixtureId)) {
    fail('tx.audioFixtureId must be null or an allowlisted fixture id');
  }

  // Doubled frequencies avoid fractional edge cases for odd bandwidths. The
  // whole rectangular lobe must fit inside the half-open demonstration band.
  const doubledLower = 2 * raw.centerHz - raw.bandwidthHz;
  const doubledUpper = 2 * raw.centerHz + raw.bandwidthHz;
  if (doubledLower < 2 * TX_WATERFALL_START_HZ || doubledUpper > 2 * TX_WATERFALL_END_HZ) {
    fail('the whole modeled transmit lobe must fit inside the 144000000..144256000 Hz demo band');
  }

  let occupied = false;
  for (let index = 0; index < TX_WATERFALL_BIN_COUNT; index++) {
    const midpoint = TX_WATERFALL_START_HZ + TX_WATERFALL_BIN_WIDTH_HZ * index + TX_WATERFALL_BIN_WIDTH_HZ / 2;
    if (doubledLower <= 2 * midpoint && 2 * midpoint < doubledUpper) {
      occupied = true;
      break;
    }
  }
  if (!occupied) fail('the modeled transmit lobe must occupy at least one demo waterfall bin');

  return Object.freeze({
    mode: TX_MODE,
    centerHz: raw.centerHz,
    bandwidthHz: raw.bandwidthHz,
    relativePower: raw.relativePower,
    audioFixtureId: raw.audioFixtureId,
  });
}

/**
 * Project a validated configuration onto the fixed 256-bin waterfall demo band.
 *
 * Bin i is centered at 144000000 + 1000*i + 500 Hz. A bin is occupied when its
 * midpoint lies in the half-open doubled-frequency interval
 * [2*centerHz-bandwidthHz, 2*centerHz+bandwidthHz). Occupied bins carry the
 * arbitrary relativePower level; every other bin is zero.
 */
export function projectTxBins(config) {
  const valid = validateTxConfig(config);
  const doubledLower = 2 * valid.centerHz - valid.bandwidthHz;
  const doubledUpper = 2 * valid.centerHz + valid.bandwidthHz;
  const levels = new Array(TX_WATERFALL_BIN_COUNT).fill(0);
  const occupiedIndexes = [];
  for (let index = 0; index < TX_WATERFALL_BIN_COUNT; index++) {
    const midpoint = TX_WATERFALL_START_HZ + TX_WATERFALL_BIN_WIDTH_HZ * index + TX_WATERFALL_BIN_WIDTH_HZ / 2;
    if (doubledLower <= 2 * midpoint && 2 * midpoint < doubledUpper) {
      levels[index] = valid.relativePower;
      occupiedIndexes.push(index);
    }
  }
  return Object.freeze({
    bandStartHz: TX_WATERFALL_START_HZ,
    bandEndHz: TX_WATERFALL_END_HZ,
    binCount: TX_WATERFALL_BIN_COUNT,
    binWidthHz: TX_WATERFALL_BIN_WIDTH_HZ,
    occupiedStartIndex: occupiedIndexes[0],
    occupiedEndIndex: occupiedIndexes.at(-1),
    levels: Object.freeze(levels),
    scale: 'relative',
    calibrated: false,
  });
}

/** Copy the public compact form of one TX configuration. */
export function copyTxConfig(config) {
  const valid = validateTxConfig(config);
  return {
    mode: valid.mode,
    centerHz: valid.centerHz,
    bandwidthHz: valid.bandwidthHz,
    relativePower: valid.relativePower,
    audioFixtureId: valid.audioFixtureId,
  };
}
