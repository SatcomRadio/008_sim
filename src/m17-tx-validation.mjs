export const M17_TX_STOP = 14500;
export const M17_TX_PRESS = 8000;
export const M17_TX_RELEASE = 12300;
export const isM17TxCase = id => id === 'm17-tx-tone' || id === 'm17-tx-idle';

export function makeM17TxFixture() {
  const start = 8050;
  const blocks = 4400;
  const fixture = new Uint8Array(16 + blocks * 16);
  fixture.set(new TextEncoder().encode('UV8MIC01'));
  const view = new DataView(fixture.buffer);
  view.setUint32(8, start, true);
  view.setUint32(12, blocks, true);
  for (let n = 0; n < blocks * 8; n++) {
    const t = (n % 320) * Math.PI * 2 / 8000;
    view.setInt16(16 + n * 2, Math.round(8700 * Math.sin(t * 425) + 2400 * Math.sin(t * 825)), true);
  }
  return fixture;
}

// M17 over-the-air FEC and whitening constants, applied to modem-bank bits.
const randomizer = 'd6b5e23082ff8462ba4e9690d898dd5d0cc85243911df86e682f35da14eacd76198dd580d133871357182d2978c3'
  .match(/../g).map(word => parseInt(word, 16));
const golayRows = [0xc75, 0x63b, 0xf68, 0x7b4, 0x3da, 0xd99, 0x6cd, 0x367, 0xdc6, 0xa97, 0x93e, 0x8eb];

function parity(word) {
  return (0x6996 >>> ((word ^ (word >>> 4)) & 15)) & 1;
}

function unpack(bytes) {
  return Array.from({ length: 368 }, (_, i) => {
    const j = (45 * i + 92 * i * i) % 368;
    return ((bytes[j >> 3] ^ randomizer[j >> 3]) >> (7 - (j & 7))) & 1;
  });
}

// Error-free modem capture must have a zero-distance path ending in state 0.
// A corrected RF frame is not a passing simulator trace.
function decode(bits, length, kind) {
  let states = new Map([[0, 0n]]);
  let cursor = kind === 'stream' ? 96 : 0;
  let coded = 0;
  for (let i = 0; i < length + 4; i++) {
    const observed = Array.from({ length: 2 }, () => {
      const k = coded++;
      return (kind === 'stream' ? k % 12 === 11 : (k % 61) % 4 === 2) ? -1 : bits[cursor++];
    });
    const next = new Map();
    for (const [s, path] of states) {
      for (let b = 0; b <= Number(i < length); b++) {
        const reg = (s << 1) | b;
        if (observed[0] !== -1 && observed[0] !== parity(reg & 0x19)) continue;
        if (observed[1] !== -1 && observed[1] !== parity(reg & 0x17)) continue;
        const target = reg & 15;
        if (next.has(target)) return null;
        next.set(target, (path << 1n) | BigInt(b));
      }
    }
    if (!next.size) return null;
    states = next;
  }
  const path = states.get(0);
  if (cursor !== bits.length || path === undefined) return null;
  return Array.from({ length: length / 8 }, (_, i) => Number((path >> BigInt(length - 4 - 8 * i)) & 255n));
}

function crc(bytes) {
  let value = 0xffff;
  for (const byte of bytes) {
    value ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) value = ((value << 1) ^ (value & 0x8000 ? 0x5935 : 0)) & 0xffff;
  }
  return value;
}

function checkLich(bits, setup, index) {
  const chunk = [...setup.slice(index * 5, index * 5 + 5), index << 5];
  for (let i = 0; i < 4; i++) {
    const a = i * 12;
    const data = Array.from({ length: 12 }, (_, j) => (chunk[(a + j) >> 3] >> (7 - ((a + j) & 7))) & 1);
    const expected = data.reduce((check, bit, j) => check ^ (bit ? golayRows[j] : 0), 0);
    for (let j = 0; j < 12; j++) {
      if (bits[i * 24 + j] !== data[j] || bits[i * 24 + 12 + j] !== ((expected >> (11 - j)) & 1)) return false;
    }
  }
  return true;
}

function codecPitch(a, b) {
  let index = ((a & 0x3f) << 1) | (b >> 7);
  for (const shift of [1, 2, 4]) index ^= index >>> shift;
  return a & 0x40 ? 50 + (350 * index) / 128 : 0;
}

export function checkM17Wire(bytes, ticks) {
  let offset = 0;
  const result = { frames: 0, pitchedCodecFrames: 0, eosTickMs: null, endTickMs: null };
  const fail = (assertion, at = offset) => ({ ...result, mismatch: { assertion, tickMs: ticks[at] ?? ticks.at(-1) ?? M17_TX_PRESS } });
  while (bytes[offset] === 0x77) offset++;
  if (offset < 24 || bytes[offset] !== 0x55 || bytes[offset + 1] !== 0xf7) return fail('m17-preamble-or-setup-sync');
  const setup = decode(unpack(bytes.slice(offset + 2, offset + 48)), 240, 'setup');
  if (!setup || crc(setup) !== 0 || setup[12] !== 0 || setup[13] !== 5) return fail('m17-link-setup-integrity');
  offset += 48;
  while (offset + 48 <= bytes.length && result.eosTickMs === null) {
    if (bytes[offset] !== 0xff || bytes[offset + 1] !== 0x5d) return fail('m17-stream-sync');
    const bits = unpack(bytes.slice(offset + 2, offset + 48));
    const stream = decode(bits, 144, 'stream');
    if (!stream || !checkLich(bits, setup, result.frames % 6)) return fail('m17-stream-integrity');
    if (((stream[0] & 127) * 256 + stream[1]) !== result.frames) return fail('m17-frame-number');
    result.frames++;
    for (const pos of [2, 10]) {
      const pitch = codecPitch(stream[pos], stream[pos + 1]);
      if (pitch >= 385 && pitch <= 400) result.pitchedCodecFrames++;
    }
    if (stream[0] & 128) result.eosTickMs = ticks[offset + 47];
    offset += 48;
  }
  if (result.frames !== 105 || result.eosTickMs === null ||
      result.eosTickMs < M17_TX_RELEASE || result.eosTickMs > M17_TX_RELEASE + 200) return fail('m17-eos-timing');
  for (let i = 0; i < 48; i++) {
    if (bytes[offset + i] !== (i % 2 ? 0x5d : 0x55)) return fail('m17-end-marker', offset + i);
  }
  result.endTickMs = ticks[offset + 47];
  if (bytes.slice(offset + 48).some(byte => byte !== 0)) return fail('m17-unexpected-tail', offset + 48);
  if (result.pitchedCodecFrames < 190) return fail('m17-codec-pitch-field');
  return result;
}

export function assessM17Tx(caseId, board, { throughTickMs = M17_TX_STOP, finished = false, overflow = false } = {}) {
  const result = {
    schemaVersion: 'uv008.m17-tx-validation.v1', direction: 'tx', mode: 'm17', caseId, throughTickMs,
    stimulusSha256: '9cba21abc395fb768d5cc75c8d56daf136958eb5607c4a8ce5679b4d0ce8ef35',
    oracle: 'uv008-m17-exact-dibits-and-codec2-pitch-v1',
    firmwareTxActive: false, enableTickMs: null, disableTickMs: null,
    outputSymbols: 0, outputSlots: 0, firstMismatch: null, verdict: 'incomplete',
  };
  const trx = new Map();
  const modem = new Map();
  const bytes = [];
  const ticks = [];
  const fail = (assertion, tickMs) => { result.firstMismatch ??= { assertion, tickMs }; };
  const idle = caseId === 'm17-tx-idle';
  const setUp = () => trx.get(0x38) === 0xba44 && trx.get(0x39) === 0x00db &&
    modem.get(0x11000100) === 2 && modem.get(0x11000400) === 0x82;
  const route = () => setUp() && trx.get(3) === 0xc1fe && modem.get(0x11000408) === 0x81;
  let seq = 0;
  let lastTick = 0;
  let lastSlot = null;
  for (const event of board) {
    const tick = event.tickMs;
    if (tick > throughTickMs) break;
    if (event.seq !== seq++ || tick < lastTick) fail('ordered-board-observations', tick);
    lastTick = tick;
    if (event.device === 'trx' && event.kind === 'reg-write') trx.set(event.reg, event.newValue);
    if (event.device === 'baseband' && event.kind === 'reg-write') {
      modem.set(event.address, event.value);
      if (event.address === 0x11000408 && event.value === 0x81) {
        if (idle || result.enableTickMs !== null || tick < M17_TX_PRESS || tick >= M17_TX_RELEASE) {
          fail('unexpected-m17-tx-enable', tick);
        }
        result.enableTickMs ??= tick;
      } else if (event.address === 0x11000408 && result.enableTickMs !== null) {
        if (tick < M17_TX_RELEASE || tick > M17_TX_RELEASE + 250) fail('m17-tx-disable-timing', tick);
        result.disableTickMs ??= tick;
      }
    }
    if (event.kind !== 'fixture-output') continue;
    const rightTiming = lastSlot === null
      ? tick > result.enableTickMs && tick - result.enableTickMs <= 30
      : tick === lastSlot + 30;
    if (idle || !route() || result.enableTickMs === null || result.disableTickMs !== null || !rightTiming ||
        event.format !== 'm17-dibits-msb' || event.bank !== result.outputSlots % 2) {
      fail('unexpected-m17-modem-slot', tick);
      continue;
    }
    for (let i = 0; i < event.symbolsHex.length; i += 2) {
      bytes.push(parseInt(event.symbolsHex.slice(i, i + 2), 16));
      ticks.push(tick);
    }
    lastSlot = tick;
    result.outputSlots++;
    result.outputSymbols += 144;
  }
  result.firmwareTxActive = route();
  if (!finished) return result;
  if (overflow) fail('board-observation-limit', throughTickMs);
  if (!seq || trx.get(3) !== 0xbff1) fail('missing-m17-rx-restoration', throughTickMs);
  if (!idle) {
    if (result.enableTickMs === null || result.disableTickMs === null || result.firmwareTxActive) {
      fail('missing-m17-tx-transition', throughTickMs);
    }
    if (lastSlot === null || !(result.disableTickMs > lastSlot && result.disableTickMs - lastSlot <= 30)) {
      fail('missing-m17-final-slot', result.disableTickMs ?? throughTickMs);
    }
    const { mismatch, ...framing } = checkM17Wire(bytes, ticks);
    result.framing = framing;
    if (mismatch) fail(mismatch.assertion, mismatch.tickMs);
  }
  result.verdict = result.firstMismatch ? 'fail' : 'pass';
  return result;
}
