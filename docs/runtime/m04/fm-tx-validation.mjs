import { assessM17Rx, isM17RxCase, makeM17RxFixture, M17_RX_STOP } from './m17-rx-validation.mjs';
import {
  assessM17Tx, isM17TxCase, makeM17TxFixture, M17_TX_PRESS, M17_TX_RELEASE, M17_TX_STOP,
} from './m17-tx-validation.mjs';

export const FM_TX_PROFILE = 'uv008-v9.6-control-v1';
export const FM_TX_IMAGE_SHA256 = 'dc8ecb2d8e7ab025214c73a5e9eaffcc9d12e29c3ea1f3066d59584b8baf864e';
export const P02_FM_TX_PROFILE = 'uv008-p02-native-fm-tx-v1';
export const P02_FM_TX_IMAGE_SHA256 = '6506703e833fc3af2f03893304e5a37713426cdeca4c8d7a254baddecef2f047';
export const P03_FM_PROFILE = 'uv008-p03-native-fm-v1';
export const P03_FM_IMAGE_SHA256 = 'd11ace1bd75e61a0b6e3f4eecc326eb7483e8591556dbebbac65e7428995c9a4';
export const FM_TX_SCENARIO_VERSION = 'uv008.scenario.v3';
export const FM_TX_BOARD_LIMIT = 4096;

const START = 4100;
const SPLIT = 4250;
const END = 4400;
const STOP = 4500;
const PRESS = 4000;
const RELEASE = 4300;
const SCORE_START = 4150;
const SCORE_END = 4300;
const CRC_LOW = 'f561edb0';
const CRC_HIGH = 'a19645b6';
const CASES = Object.freeze({
  tone: 'valid',
  idle: 'valid',
  erased: 'erased',
  corrupt: 'bad-primary-tag',
  'wrong-tone': 'valid',
});
const SEED_HASHES = Object.freeze({
  valid: '6a9c3b1c46032dc0085d3b06e74a28c266720866f5bc2ae1e009e7f4621ba6fa',
  'bad-primary-tag': '712b7800913a4134a738c7e84411bbfda0e8a8afc9d70a519d4cb69dbaf4a947',
  erased: null,
});
const P02_SEED_HASHES = Object.freeze({
  valid: '9c1ffc51ea3440448bf61a40dc8b88862c2af553304d4021dd2c4abed057cfbf',
  'bad-primary-tag': '2158c5614c727283ffe56c6c2ec8c8c1f76bdee5ae18cf5e1f4b5bfff6acc539',
  erased: null,
});
const TONE_HASH = '75f4ee11fc355056f3b39e1697e5422f435af524404c65b2f625c881a9c7f04f';
const WRONG_TONE_HASH = '8ee7db0f6149bc0a0bbe4c373b30a84d79ec02a2d6c499867365695abab3abc0';
const TONE = [
  [0, 2896, 4096, 2896, 0, -2896, -4096, -2896],
  [0, 5793, 8192, 5793, 0, -5793, -8192, -5793],
];
const BASEBAND_CONFIG = new Map([
  [0x11000080, 0x02],
  [0x11000100, 0x80],
  [0x11000500, 0],
  [0x11000504, 0x0080806e],
]);
const KNOWN_BASEBAND = new Set([...BASEBAND_CONFIG.keys(), 0x11000400, 0x11000408,
  0x1100050c, 0x11000510, 0x11000560]);

const ANALOG_START = 10500;
const ANALOG_STOP = 12000;
const ANALOG_BLOCKS = 1000;
const ANALOG_FREQUENCY = 0x00dbba44;
const ANALOG_CASES = /^(fm|am)-rx-(tone|detuned|altered)$/;
const P03_FM_RX_CASES = /^fm-rx-(tone|detuned|altered)$/;
const P03_SPEAKER_AMP = 1 << 21;
const P03_SPEAKER_MASK = (1 << 15) | P03_SPEAKER_AMP;
const ANALOG_HASHES = Object.freeze({
  'fm-rx-tone': 'fa8009702a8a8c9e6b37060a408de35c2eff998c366926bdd2d5573f61203e63',
  'fm-rx-detuned': '8316c7767a1f5273ab9c91fb3ec45dc999c7b1c88b7c359d62524bf96f68fb47',
  'fm-rx-altered': 'd86371c3eede7f8a988f818de990d16058b1b8ccbaad99c4985f66f8c230c6a7',
  'am-rx-tone': '3cc6c072e84c4ac17824a4df9daa9522c60f14e5b9a5b909f76e06a702888cfc',
  'am-rx-detuned': '16f6be62dd2683622d23d5ac466e67617b7f08f5993e29385d3e914937fb54c4',
  'am-rx-altered': '39d2ec4027be3d07eb6f8bfb74ba46d1d2236f4b75a3a50f4c244671d327f478',
});
const AM_CYCLE = [0, 1567, 2896, 3784, 4096, 3784, 2896, 1567,
  0, -1567, -2896, -3784, -4096, -3784, -2896, -1567];
const AM_CONTROLS = [
  [3780, 'STAR', true], [3910, 'STAR', false],
  [4150, 'DOWN', true], [4280, 'DOWN', false],
  [4520, 'MENU_OK', true], [4650, 'MENU_OK', false],
  [4900, 'DOWN', true], [5030, 'DOWN', false],
  [5200, 'DOWN', true], [5330, 'DOWN', false],
  [5500, 'DOWN', true], [5630, 'DOWN', false],
  [5900, 'RIGHT', true], [6030, 'RIGHT', false],
  [7250, 'MENU_OK', true], [7380, 'MENU_OK', false],
];

export function boardValidationStop(caseId) {
  if (isM17TxCase(caseId)) return M17_TX_STOP;
  if (isM17RxCase(caseId)) return M17_RX_STOP;
  return ANALOG_CASES.test(caseId) ? ANALOG_STOP : STOP;
}

export function makeBoardBootFixture(caseId, profile = FM_TX_PROFILE) {
  const p03 = profile === P03_FM_PROFILE;
  if (profile !== FM_TX_PROFILE && !(p03 && P03_FM_RX_CASES.test(caseId))) return makeFmTxBootFixture(caseId, profile);
  if (!p03 && isM17TxCase(caseId)) {
    return { profile: FM_TX_PROFILE, m17Tx: true, mic: makeM17TxFixture(), flash: calibrationSeed('valid') };
  }
  if (!p03 && isM17RxCase(caseId)) {
    return { profile: FM_TX_PROFILE, m17Rx: makeM17RxFixture(caseId), flash: calibrationSeed('valid') };
  }
  const analogCase = ANALOG_CASES.exec(caseId);
  if (!analogCase) return makeFmTxBootFixture(caseId);
  const [, mode, check] = analogCase;
  const am = mode === 'am';
  const samples = ANALOG_BLOCKS * 8;
  const analog = new Uint8Array(24 + 2 * (samples + Number(!am)));
  analog.set(new TextEncoder().encode('UV8ANA01'));
  const view = new DataView(analog.buffer);
  view.setUint32(8, ANALOG_START, true);
  view.setUint32(12, ANALOG_BLOCKS, true);
  view.setUint32(16, ANALOG_FREQUENCY + (check === 'detuned' ? 65536 : 0), true);
  view.setUint32(20, Number(am), true);
  const cycle = am ? AM_CYCLE : TONE[0];
  let phase = 0;
  for (let sample = 0; sample < samples; sample++) {
    const value = cycle[sample % cycle.length] * (check === 'altered' ? 2 : 1);
    view.setUint16(24 + sample * 2, am ? 16384 + value : phase, true);
    phase = (phase + value) & 0xffff;
  }
  if (!am) view.setUint16(24 + samples * 2, phase, true);
  return { profile, analog, flash: p03 ? p02CalibrationSeed('valid') : calibrationSeed('valid') };
}

// Sparse ranges of the local synthetic v3 calibration payload; no factory
// contents. Unknown fields are kept at the test fixture's known bytes.
const CALIBRATION_RANGES = [
  [0, '4645495f4a49455f'],
  [0x2d, 'c2eb0b'],
  [0x110, '0084d7178074d21a0092fe1e40742a0880d1f008008c7d0a00ef1c0d403a690d8085b50d10abd717909bd21a10b9fe1e509b2a0890f8f00810b37d0a10161d0d5061690d90acb50d'],
  [0x1d0, '00000000000080008000000120041400202000102010301030000000202020100004140020001020103000000000000000000000200000000000000020000000'],
  [0x238, '0c0c00000004000c0040004000200c0040001000100010001000100010004000400040004000040004000400040004000400040000000000800080008000800080008000800080008000000000000000'],
  [0x2a0, '0000000000008000800080008000800080008000800080008000800080008000800080008000800080006e006e006e006e006e006e006e006e006e004000400040004000400040004000400040003a003a003a003a003a003a003a003a003a004000400040004000400040004000400040003a003a003a003a003a003a003a003a003a0000000000'],
  [0x430, '0000bc0284034c04bc0284034c04bc0284034c04c409b80bac0dc409b80bac0dc409b80bac0d0000'],
  [0x498, 'dc0508073408dc0508073408dc0508073408000000000000'],
  [0x4b0, '4f444d5230303802'],
];

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function calibrationSeed(kind) {
  if (kind === 'erased') return null;
  const body = new Uint8Array(1232);
  for (const [offset, hex] of CALIBRATION_RANGES) {
    const bytes = Uint8Array.from(hex.match(/../g), item => Number.parseInt(item, 16));
    body.set(bytes, offset);
  }
  const seed = new Uint8Array(2496);
  seed.set(new TextEncoder().encode('UV8FSEED'));
  const view = new DataView(seed.buffer);
  [2, 0x20000, 1232].forEach((value, index) => view.setUint32(8 + index * 4, value, true));
  seed.set(body, 20);
  view.setUint32(1252, 0x21000, true);
  view.setUint32(1256, 1236, true);
  seed.set(body, 1260);
  view.setUint32(2492, crc32(body), true);
  if (kind === 'bad-primary-tag') seed[20] ^= 1;
  return seed;
}

function p02CalibrationSeed(kind) {
  if (kind === 'erased') return null;
  const sector = new Uint8Array(4096).fill(0xff);
  sector[0x016] = 100; // oscillator tune
  sector.set([64, 64, 64, 64, 64, 128, 128, 128], 0x017); // UHF bias and deviation
  new DataView(sector.buffer).setUint16(0x027, 484, true);
  sector.set([80, 80, 80, 80, 80, 96, 96, 96, 96, 96, 112, 112, 112, 112, 112], 0x040);
  sector.set(sector.subarray(0x017, 0x01f), 0x0a6); // VHF bias and deviation
  sector.set(sector.subarray(0x040, 0x04f), 0x0d0); // VHF drive
  sector.set([10, 30], 0x20a); // receive levels
  for (const [offset, points] of [[0x300, [400, 415, 430, 445, 460]], [0x328, [135, 145, 155, 165, 175]]]) {
    points.forEach((mhz, index) => {
      const bcd = Number.parseInt(String(mhz * 100000), 16);
      const view = new DataView(sector.buffer);
      view.setUint32(offset + index * 4, bcd, true);
      view.setUint32(offset + 20 + index * 4, bcd, true); // duplicate for TX points
    });
  }
  sector[0xfff] = kind === 'bad-primary-tag' ? 0x03 : 0x02;
  const seed = new Uint8Array(12 + 8 + sector.length + 8 + 16);
  seed.set(new TextEncoder().encode('UV8FSEED'));
  const view = new DataView(seed.buffer);
  view.setUint32(8, 2, true);
  view.setUint32(12, 0x1000, true);
  view.setUint32(16, sector.length, true);
  seed.set(sector, 20);
  const next = 20 + sector.length;
  view.setUint32(next, 0x706150, true);
  view.setUint32(next + 4, 16, true);
  view.setUint32(next + 8, 0x4c414346, true); // FCAL
  view.setInt32(next + 12, 4722, true); // nominal 144 MHz + 68 units of 10 Hz
  seed.fill(0xff, next + 16);
  return seed;
}

export function makeFmTxBootFixture(caseId, profile = FM_TX_PROFILE) {
  if (![FM_TX_PROFILE, P02_FM_TX_PROFILE, P03_FM_PROFILE].includes(profile)) throw new Error('Unknown FM TX profile');
  if (!Object.hasOwn(CASES, caseId)) throw new Error('Unknown FM TX fixture case');
  const mic = new Uint8Array(16 + (END - START) * 16);
  mic.set(new TextEncoder().encode('UV8MIC01'));
  const view = new DataView(mic.buffer);
  view.setUint32(8, START, true);
  view.setUint32(12, END - START, true);
  for (let tick = START; tick < END; tick++) {
    const cycle = TONE[Number(tick >= SPLIT) ^ Number(caseId === 'wrong-tone')];
    cycle.forEach((sample, index) => view.setInt16(16 + (tick - START) * 16 + index * 2, sample, true));
  }
  const makeSeed = profile === FM_TX_PROFILE ? calibrationSeed : p02CalibrationSeed;
  return { profile, mic, flash: makeSeed(CASES[caseId]) };
}

const CONTROLS = Object.freeze([
  [3000, 'MENU_OK', true],
  [3120, 'MENU_OK', false],
  [PRESS, 'PTT', true],
  [RELEASE, 'PTT', false],
]);

export function validateFmTxScenario(scenario) {
  const { caseId, profile } = scenario.validation ?? {};
  const p03 = profile === P03_FM_PROFILE;
  const candidate = p03 || profile === P02_FM_TX_PROFILE;
  const analogCase = ANALOG_CASES.exec(caseId);
  const digital = isM17RxCase(caseId) || isM17TxCase(caseId);
  const accepted = candidate ? Object.hasOwn(CASES, caseId) || (p03 && P03_FM_RX_CASES.test(caseId))
    : profile === FM_TX_PROFILE && (digital || analogCase || Object.hasOwn(CASES, caseId));
  if (!accepted ||
      Object.keys(scenario.validation).length !== 2) {
    throw new Error('Invalid FM TX validation profile or fixture case');
  }
  const expectedImage = p03 ? P03_FM_IMAGE_SHA256 : candidate ? P02_FM_TX_IMAGE_SHA256 : FM_TX_IMAGE_SHA256;
  if (scenario.firmwareRef.expectedSha256?.toLowerCase() !== expectedImage ||
      scenario.stopTickMs !== boardValidationStop(caseId) || scenario.tx !== undefined) {
    throw new Error('Board validation requires the pinned image and stop tick, and no legacy tx settings');
  }
  // P02/P03 boot directly to their VFO with the RF present; MENU/OK would open a menu.
  const expected = candidate
    ? ((caseId === 'idle' || analogCase) ? [] : CONTROLS.slice(2))
    : digital
    ? [[3000, 'MENU_OK', true], [3130, 'MENU_OK', false], ...AM_CONTROLS.slice(0, 12),
      [5900, 'LEFT', true], [6850, 'LEFT', false], ...AM_CONTROLS.slice(-2),
      ...(caseId === 'm17-tx-tone' ? [[M17_TX_PRESS, 'PTT', true], [M17_TX_RELEASE, 'PTT', false]] : [])]
    : analogCase
    ? [[3000, 'MENU_OK', true], [3130, 'MENU_OK', false], ...(analogCase[1] === 'am' ? AM_CONTROLS : [])]
    : caseId === 'idle' ? CONTROLS.slice(0, 2) : CONTROLS;
  const actual = [...scenario.inputs].sort((a, b) => a.tickMs - b.tickMs || a.seq - b.seq);
  if (expected.length !== actual.length || actual.some((event, index) => {
    const [tickMs, control, pressed] = expected[index];
    return event.tickMs !== tickMs || event.control !== control || event.pressed !== pressed;
  })) throw new Error('FM TX validation requires the pinned menu/PTT schedule for this case');
}

function uint(value, max) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

export function parseFmTxBoardLine(line) {
  if (typeof line !== 'string' || !line.startsWith('UV008_BOARD ') || line.length > 512) return null;
  let event;
  try { event = JSON.parse(line.slice(12)); } catch { return null; }
  if (event?.schema !== 'uv008.board.v1' || !uint(event.tickMs, M17_TX_STOP) || !uint(event.seq, 65535)) return null;
  const { schema, tickMs, seq, device, kind } = event;
  const common = { schema, tickMs, seq, device, kind };
  if (device === 'trx') {
    if (kind === 'lock' && typeof event.locked === 'boolean') return { ...common, locked: event.locked };
    const { reg, oldValue, newValue } = event;
    if (['reg-read', 'reg-write'].includes(kind) && uint(reg, 255) &&
        uint(oldValue, 65535) && uint(newValue, 65535)) return { ...common, reg, oldValue, newValue };
  }
  if (device === 'gpio') {
    const { value } = event;
    if (kind === 'reg-write' && uint(value, 0xffffffff) && (value & ~P03_SPEAKER_MASK) === 0) {
      return { ...common, value };
    }
  }
  if (device === 'baseband') {
    const { address, value } = event;
    if (kind === 'reg-write' && KNOWN_BASEBAND.has(address) && uint(value, 0xffffffff)) {
      return { ...common, address, value };
    }
    const { port, format, rate, count, firstSample, crc32: crc } = event;
    if (kind === 'fixture-output' && port === 'channel-out' && format === 'm17-dibits-msb' &&
        rate === 4800 && count === 144 && uint(event.bank, 1) &&
        typeof event.symbolsHex === 'string' && /^[0-9a-f]{72}$/.test(event.symbolsHex)) {
      return { ...common, port, format, rate, count, bank: event.bank, symbolsHex: event.symbolsHex };
    }
    if (kind === 'fixture-output' && port === 'speaker-out' && format === 's16le-mono' &&
        rate === 8000 && count === 8 && uint(firstSample, M17_RX_STOP * count) &&
        typeof event.pcmHex === 'string' && /^[0-9a-f]{32}$/.test(event.pcmHex)) {
      return { ...common, port, format, rate, count, firstSample, pcmHex: event.pcmHex };
    }
    const maxBlocks = port === 'channel-out' ? END - START : port === 'speaker-out' ? ANALOG_BLOCKS : 0;
    if (kind === 'fixture-output' && maxBlocks && format === 's16le-mono' &&
        rate === 8000 && count === 8 && uint(firstSample, (maxBlocks - 1) * count) &&
        typeof crc === 'string' && /^[0-9a-f]{8}$/.test(crc)) {
      return { ...common, port, format, rate, count, firstSample, crc32: crc };
    }
  }
  return null;
}

export function assessFmTx(caseId, board, canonical, {
  throughTickMs = STOP, finished = false, overflow = false, profile = FM_TX_PROFILE,
} = {}) {
  if (![FM_TX_PROFILE, P02_FM_TX_PROFILE, P03_FM_PROFILE].includes(profile)) throw new Error('Unknown FM TX profile');
  const p03 = profile === P03_FM_PROFILE;
  if (p03 && !Object.hasOwn(CASES, caseId)) throw new Error('Unknown P03 FM TX case');
  const candidate = p03 || profile === P02_FM_TX_PROFILE;
  const seedHashes = candidate ? P02_SEED_HASHES : SEED_HASHES;
  const refusalFrame = candidate ? '212c0fee' : '5f464762';
  const result = {
    schemaVersion: 'uv008.fm-tx-validation.v1',
    profile,
    imageSha256: p03 ? P03_FM_IMAGE_SHA256 : candidate ? P02_FM_TX_IMAGE_SHA256 : FM_TX_IMAGE_SHA256,
    caseId,
    seedSha256: seedHashes[CASES[caseId]],
    oracle: 'uv008-ideal-modulation-tone-v1',
    stimulusSha256: caseId === 'wrong-tone' ? WRONG_TONE_HASH : TONE_HASH,
    referenceStimulusSha256: TONE_HASH,
    throughTickMs,
    verdict: 'incomplete',
    firmwareTxActive: false,
    enableTickMs: null,
    disableTickMs: null,
    outputBlocks: 0,
    outputSamples: 0,
    firstMismatch: null,
  };
  const negative = ['idle', 'erased', 'corrupt'].includes(caseId);
  const trx = new Map();
  const bb = new Map();
  let controlReadback = false;
  let locked = false;
  let idleRx = false;
  let disableWrite = false;
  let rxRestored = false;
  let seq = 0;
  let lastTick = 0;
  const captured = new Set();
  const fail = (assertion, tickMs = null, sampleIndex = null) => {
    if (!result.firstMismatch) result.firstMismatch = { assertion, tickMs, sampleIndex };
  };

  for (const event of board) {
    const tick = event.tickMs;
    if (tick > throughTickMs) break;
    if (event.seq !== seq++ || tick < lastTick) fail('ordered-board-observations', tick);
    lastTick = tick;
    if (event.device === 'trx') {
      if (event.kind === 'lock') {
        if (!event.locked) locked = false;
      } else if (event.kind === 'reg-write') {
        trx.set(event.reg, event.newValue);
        if (event.reg === 3) {
          controlReadback = false;
          locked = false;
          if (event.newValue === 0xc1fe && negative) fail('unexpected-transceiver-tx', tick);
          if (tick < PRESS && event.newValue === 0xbff1) idleRx = true;
          if (result.disableTickMs !== null && event.newValue === 0) disableWrite = true;
          if (disableWrite && event.newValue === 0xbff1) rxRestored = true;
        }
        if (event.reg === 0x38 || event.reg === 0x39) locked = false;
      } else if (event.reg === 3 && event.newValue === 0xc1fe && trx.get(3) === 0xc1fe) {
        controlReadback = true;
      } else if (event.reg === 0x0c) {
        locked = controlReadback && (event.newValue & 0x200) !== 0;
      }
    } else if (event.kind === 'reg-write') {
      bb.set(event.address, event.value);
      if (event.address === 0x11000560) {
        if (event.value === 1) {
          if (negative || tick < PRESS || tick > 4150 || result.enableTickMs !== null) fail('unexpected-fm-enable', tick);
          if (!locked || !controlReadback) fail('tx-control-and-lock-readback', tick);
          if (trx.get(0x38) !== 0xba44 || trx.get(0x39) !== 0x00db) fail('tx-frequency-words', tick);
          for (const [address, expected] of BASEBAND_CONFIG) {
            if (bb.get(address) !== expected) fail(`baseband-${address.toString(16)}`, tick);
          }
          result.enableTickMs ??= tick;
        }
        if (event.value === 0 && result.enableTickMs !== null && result.disableTickMs === null) {
          result.disableTickMs = tick;
          if (tick < RELEASE || tick > 4360) fail('unexpected-fm-disable', tick);
        }
      }
    } else if (event.kind === 'fixture-output') {
      result.outputBlocks++;
      result.outputSamples += event.count;
      if (event.port !== 'channel-out' || negative || !locked || trx.get(3) !== 0xc1fe || bb.get(0x11000560) !== 1 ||
          tick < START || tick >= END || captured.has(tick)) {
        fail('unexpected-fixture-output', tick, event.firstSample);
      }
      if ([...BASEBAND_CONFIG].some(([address, value]) => bb.get(address) !== value)) {
        fail('fixture-output-on-wrong-route', tick, event.firstSample);
      }
      if (trx.get(0x38) !== 0xba44 || trx.get(0x39) !== 0x00db) {
        fail('fixture-output-on-wrong-frequency', tick, event.firstSample);
      }
      captured.add(tick);
      if (event.firstSample !== (tick - START) * 8 || event.crc32 !== (tick < SPLIT ? CRC_LOW : CRC_HIGH)) {
        fail('fixture-content-or-alignment', tick, event.firstSample);
      }
    }
  }
  result.firmwareTxActive = locked && trx.get(3) === 0xc1fe && bb.get(0x11000560) === 1;
  if (!finished) return result;
  if (overflow) fail('board-observation-limit', throughTickMs);
  if (!seq || !idleRx) fail('missing-firmware-rx-initialization', PRESS);
  if (negative) {
    if (caseId !== 'idle' && !canonical.some(event => event.type === 'frame' &&
        event.tickMs >= PRESS && event.tickMs < RELEASE && event.fbHash === refusalFrame)) {
      fail('firmware-calibration-refusal-frame', RELEASE);
    }
  } else if (result.enableTickMs === null) {
    fail('missing-firmware-fm-enable', 4150);
  } else {
    const first = Math.min(SCORE_START, Math.max(START, result.enableTickMs + 1));
    const end = Math.max(SCORE_END, Math.min(END, result.disableTickMs === null ? 4360 : result.disableTickMs + 1));
    for (let tick = first; tick < end; tick++) {
      if (!captured.has(tick)) {
        fail('missing-fixture-block', tick, (tick - START) * 8);
        break;
      }
    }
    if (result.disableTickMs === null || !disableWrite || !rxRestored) fail('missing-firmware-release', 4360);
  }
  result.verdict = result.firstMismatch ? 'fail' : 'pass';
  return result;
}

export function assessBoardValidation(caseId, board, canonical, options) {
  if (options?.profile === P02_FM_TX_PROFILE) {
    if (!Object.hasOwn(CASES, caseId)) throw new Error('P02 only supports FM TX');
    return assessFmTx(caseId, board, canonical, options);
  }
  const p03 = options?.profile === P03_FM_PROFILE;
  if (p03 && !P03_FM_RX_CASES.test(caseId)) return assessFmTx(caseId, board, canonical, options);
  if (isM17TxCase(caseId)) {
    return { ...assessM17Tx(caseId, board, options), profile: FM_TX_PROFILE,
      imageSha256: FM_TX_IMAGE_SHA256, seedSha256: SEED_HASHES.valid };
  }
  if (isM17RxCase(caseId)) {
    return { ...assessM17Rx(caseId, board, options), profile: FM_TX_PROFILE,
      imageSha256: FM_TX_IMAGE_SHA256, seedSha256: SEED_HASHES.valid };
  }
  const analogCase = ANALOG_CASES.exec(caseId);
  if (!analogCase) return assessFmTx(caseId, board, canonical, options);
  const [, mode, check] = analogCase;
  const { throughTickMs = ANALOG_STOP, finished = false, overflow = false } = options ?? {};
  const am = mode === 'am';
  const detuned = check === 'detuned';
  const result = {
    schemaVersion: 'uv008.analog-rx-validation.v1', profile: p03 ? P03_FM_PROFILE : FM_TX_PROFILE,
    imageSha256: p03 ? P03_FM_IMAGE_SHA256 : FM_TX_IMAGE_SHA256, caseId,
    seedSha256: p03 ? P02_SEED_HASHES.valid : SEED_HASHES.valid,
    oracle: `uv008-ideal-${mode}-speaker-tone-v1`,
    stimulusSha256: ANALOG_HASHES[caseId],
    referenceStimulusSha256: ANALOG_HASHES[`${mode}-rx-tone`],
    throughTickMs, verdict: 'incomplete', mode, firmwareRxActive: false,
    enableTickMs: null, disableTickMs: null, outputBlocks: 0, outputSamples: 0, firstMismatch: null,
  };
  const trx = new Map();
  const bb = new Map();
  const captured = new Set();
  const openWord = p03 ? 0x6142 : am ? 0x7340 : 0x7140;
  const closeWord = p03 ? 0x6042 : 0x7040;
  let speakerPins = 0;
  const tuning = () => trx.get(0x38) === 0xba44 && trx.get(0x39) === 0x00db;
  const route = () => tuning() && trx.get(3) === 0xbff1 && trx.get(0x47) === openWord &&
    trx.get(0x4a) === (am ? 0x5450 : 0x5446) && bb.get(0x11000080) === 0x40 &&
    bb.get(0x11000100) === 0x80 && (!p03 || speakerPins === P03_SPEAKER_MASK);
  const fail = (assertion, tickMs, sampleIndex = null) => {
    result.firstMismatch ??= { assertion, tickMs, sampleIndex };
  };
  let seq = 0;
  let lastTick = 0;
  for (const event of board) {
    const tick = event.tickMs;
    if (tick > throughTickMs) break;
    if (event.seq !== seq++ || tick < lastTick) fail('ordered-board-observations', tick);
    lastTick = tick;
    if (event.device === 'trx' && event.kind === 'reg-write') {
      trx.set(event.reg, event.newValue);
      if (event.reg === 0x47 && tick >= ANALOG_START) {
        if (event.newValue === openWord) {
          if (detuned || result.enableTickMs !== null || tick >= ANALOG_START + 50) fail('unexpected-rx-enable', tick);
          result.enableTickMs ??= tick;
        } else if (event.newValue === closeWord && result.enableTickMs !== null) {
          if (tick < ANALOG_START + ANALOG_BLOCKS) fail('premature-rx-disable', tick);
          result.disableTickMs ??= tick;
        }
      }
    } else if (p03 && event.device === 'gpio' && event.kind === 'reg-write') {
      speakerPins = event.value;
      if ((speakerPins & P03_SPEAKER_AMP) !== 0 && tick >= ANALOG_START &&
          (detuned || result.enableTickMs === null || result.disableTickMs !== null)) {
        fail('unexpected-speaker-route', tick);
      }
    } else if (event.device === 'baseband' && event.kind === 'reg-write') {
      bb.set(event.address, event.value);
    } else if (event.kind === 'fixture-output') {
      result.outputBlocks++;
      result.outputSamples += event.count;
      const offset = tick - ANALOG_START;
      if (event.port !== 'speaker-out' || detuned || !route() || result.enableTickMs === null ||
          (p03 && (tick <= result.enableTickMs || event.count !== 8)) ||
          offset < 0 || offset >= ANALOG_BLOCKS || captured.has(tick)) {
        fail('unexpected-speaker-output', tick, event.firstSample);
      }
      captured.add(tick);
      // CRCs from independently quantized 1 kHz FM and 500 Hz AM references.
      const expected = am ? (offset % 2 ? '81f41afb' : '06bca103') : CRC_LOW;
      if (event.firstSample !== offset * 8 || event.crc32 !== expected) {
        fail('speaker-content-or-alignment', tick, event.firstSample);
      }
    }
  }
  result.firmwareRxActive = route();
  if (!finished) return result;
  if (overflow) fail('board-observation-limit', throughTickMs);
  if (!seq || !tuning() || trx.get(0x4a) !== (am ? 0x5450 : 0x5446)) {
    fail('missing-firmware-rx-configuration', throughTickMs);
  }
  if (p03 && ((speakerPins & P03_SPEAKER_AMP) !== 0 || (!detuned && trx.get(0x47) !== closeWord))) {
    fail('missing-firmware-rx-disable', throughTickMs);
  }
  if (!detuned) {
    if (result.enableTickMs === null) fail('missing-firmware-rx-enable', ANALOG_START + 50);
    if (result.disableTickMs === null || result.firmwareRxActive ||
        (p03 && result.disableTickMs >= ANALOG_STOP)) fail('missing-firmware-rx-disable', throughTickMs);
    for (let tick = Math.min(ANALOG_START + 50, (result.enableTickMs ?? ANALOG_START + 49) + 1);
      tick < ANALOG_START + ANALOG_BLOCKS; tick++) {
      if (!captured.has(tick)) {
        fail('missing-speaker-block', tick, (tick - ANALOG_START) * 8);
        break;
      }
    }
  }
  result.verdict = result.firstMismatch ? 'fail' : 'pass';
  return result;
}
