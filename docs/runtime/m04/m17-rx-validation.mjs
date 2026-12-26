// The first 27 reference frames from OpenDMR's synthetic m17_tone1k.txt
// (722edb305b5a532666d800f57c9326c41e72f0f3; see docs/NOTICE.md).
const FRAMES = `
55f717bdea11cadfad6afa26ce90dac0c5654e885c05d107e4666c333fd8847ada62998bd083f2358697f71c4ca858c2
ff5d15fc510bab592bc2cf3de1e13b7a11904233bcfec805e27d7174af2046180e1126e2c81dadff7187f5b0a8bca55e
ff5d34bd510b8b5903eaaf7d81a1633a59900a2bb4e6c805f06f6766af30401a0c1524e2cc18a97b75067430293c25df
ff5d15bd710a8b792be28f3da1a9732a11900a7bb4e6c01df06f6564bf22561e881124e2c81ca97f7106741009bda55f
ff5d94fd702a8a7943eaaf5d8181632a59d80a7bb4e6d01df86d6366bd32501a881720e4cc99a97bf5037410093d24df
ff5d94fd302a8a794be2af5d81897b2259d80a7bb6e6d01dfa6d6566bd32541a8c9720e4cc19a97bf5037430293d24df
ff5d94bd302a8a7943eaef1d8189632259d8027bb6e6c00df86d6364bd30541e8c9320e0cc98a9fb7582f430293c24df
ff5d15bc110bab592bc2cf3de1e13b7a11904233befec805e27d7174af2046180e9126e2c81cadff7187f59088bca55e
ff5d34fd110b8b5903eaaf7d81a1633a59900a2bb6e6c805f06f6766af30401a0c9524e2cc19a97b75067410093c25df
ff5d15fd310a8b792bea8f3da1a9732a11900a7bb6e4c01df06f6164bf22561e081124e2c81ca87f7106743029bda55f
ff5d94bd302a8a7943e2af5d8181632a59d80a7bb6e4d01df86d6766bd32501a081720e4cc99a87bf5037430293d24df
ff5d94bd302a8a794beaaf5d81897b3259d80a7bb6e4d01dfa6d6566bd32541a8c1720e4cc19a87bf5037410093d24df
ff5d94fd302a8a7943e2ef1d8189633259d8027bb6e4c00df86d6364bd30541e8c1320e0cc98a8fb7582f410093c24df
ff5d15fc510bab592bcacf3de1e13b7a11904233bcfcc805e27d7574af2046188e9126e2c81cacff7187f5b0a8bca55e
ff5d34bd510b8b5903e2af7d81a1633a59900a2bb4e4c805f06f6366af30401a8c9524e2cc19a87b75067430293c25df
ff5d15bd710a8b792bea8f3da1a9732a11900a7bb4e4c01df06f6164bf22561e089124e2c81da87f7106741009bda55f
ff5d94fd702a8a7943e2af5d8181632a59d80a7bb4e4d01df86d6766bd32501a089720e4cc98a87bf5037410093d24df
ff5d94fd302a8a794beaaf5d81897b3259d80a7bb4e6d01dfa6d6562bd32541a0c1720e4cc19a87bf5037430093d24df
ff5d94bd302a8a7943e2ef1d8189633259d8027bb4e6c00df86d6360bd30541e0c1320e0cc98a8fb7582f430093c24df
ff5d15bc110bab592bcacf3de1e13b6a11904233bcfec805e27d7170af2046188e1126e2c81cacff7187f590a8bca55e
ff5d34fd110b8b5903e2af7d81a1632a59900a2bb4e6c805f06f6762af30401a8c1524e2cc19a87b75067410293c25df
ff5d15fd710a8b792bea8f3da1a9732a11900a7bb6e6c01df06f6160bf22561e889124e2c81da87f7106743009bda55f
ff5d94bd702a8a7943e2af5d8181632a59d80a7bb6e6d01df86d6762bd32501a889720e4cc98a87bf5037430093d24df
ff5d94bd702a8a794beaaf5d81897b3259d80a7bb6e6d01dfa6d6562bd32541a0c9720e4cc18a87bf5037410293d24df
ff5d94fd702a8a7943e2ef1d8189633259d8027bb6e6c00df86d6360bd30541e0c9320e0cc99a8fb7582f410293c24df
ff5d15fc510bab592bc2cf3de1e13b6a11904233befcc805e27d7570af2046180e1126e2c81cadff7187f5b088bca55e
ff5d34bd510b8b5903eaaf7d81a1632a59900a2bb6e4c805f06f6362af30401a0c1524e2cc19a97b75067430093c25df
`.trim().split(/\s+/);

export const M17_RX_START = 8000;
export const M17_RX_STOP = 9800;
const M17_RX_HASHES = Object.freeze({
  'm17-rx-tone': '775f9bbf566af20cd2be3125f4d672078b0db052f00b83e7907ab2fa0a991514',
  'm17-rx-corrupt-sync': 'f8f41695b9550fa56144b7bc2832667cf33b69f28130f115973c0a28d3d78b63',
});

export function isM17RxCase(caseId) {
  return caseId === 'm17-rx-tone' || caseId === 'm17-rx-corrupt-sync';
}

function pulse(t) {
  if (t === 0) return 0.5 + 2 / Math.PI;
  if (Math.abs(t) === 0.5) return (1 + 2 / Math.PI) / (2 * Math.sqrt(2));
  return (Math.sin(Math.PI * t / 2) + 2 * t * Math.cos(3 * Math.PI * t / 2)) /
    (Math.PI * t * (1 - 4 * t * t));
}

export function makeM17RxFixture(caseId) {
  const symbols = Array(192).fill(0);
  const levels = [1, 3, -1, -3];
  for (let n = 0; n < 96; n++) symbols.push(3, -3);
  for (const frame of FRAMES) {
    for (let i = 0; i < frame.length; i += 2) {
      const byte = caseId === 'm17-rx-corrupt-sync' && i < 4 ? 0 : parseInt(frame.slice(i, i + 2), 16);
      for (const shift of [6, 4, 2, 0]) symbols.push(levels[(byte >> shift) & 3]);
    }
  }
  symbols.push(...Array(960).fill(0));
  const sampleCount = Math.ceil(symbols.length * 5 / 3);
  const halves = Math.ceil(sampleCount / 256);
  const fixture = new Uint8Array(16 + halves * 512);
  fixture.set(new TextEncoder().encode('UV8M17R1'));
  const view = new DataView(fixture.buffer);
  view.setUint32(8, M17_RX_START, true);
  view.setUint32(12, halves, true);
  for (let n = 0; n < sampleCount; n++) {
    const t = n * 3 / 5;
    let sample = 0;
    for (let i = Math.max(0, Math.floor(t) - 7); i < Math.min(symbols.length, Math.floor(t) + 9); i++) {
      sample += symbols[i] * pulse(t - i);
    }
    view.setInt16(16 + n * 2, Math.round(2400 * sample));
  }
  return fixture;
}

export function assessM17Rx(caseId, board, { throughTickMs = M17_RX_STOP, finished = false, overflow = false } = {}) {
  const result = {
    schemaVersion: 'uv008.m17-rx-validation.v1', caseId, mode: 'm17', throughTickMs,
    stimulusSha256: M17_RX_HASHES[caseId],
    referenceStimulusSha256: M17_RX_HASHES['m17-rx-tone'],
    oracle: 'uv008-m17-codec2-1khz-band-v1',
    firmwareRxActive: false, enableTickMs: null, disableTickMs: null,
    outputSamples: 0, outputBlocks: 0, firstMismatch: null, verdict: 'incomplete',
  };
  const fail = (assertion, tickMs) => { result.firstMismatch ??= { assertion, tickMs }; };
  const negative = caseId === 'm17-rx-corrupt-sync';
  const band = [500, 950, 975, 1000, 1025, 1050, 2000];
  const bins = finished ? band.map(() => [0, 0]) : [];
  const scoreStart = 8300;
  const scoreEnd = 8900;
  const trx = new Map();
  let sequence = 0;
  let latestTick = 0;
  let prompt = false;
  let workMode;
  let bandwidth;
  let lastOutput;
  let sumSquares = 0;
  let scored = 0;
  const configured = () => trx.get(3) === 0xbff1 && trx.get(0x38) === 0xba44 &&
    trx.get(0x39) === 0x00db && workMode === 0x80 && bandwidth === 0x0f;
  for (const event of board) {
    const tick = event.tickMs;
    if (tick > throughTickMs) break;
    if (event.seq !== sequence++ || tick < latestTick) fail('ordered-board-observations', tick);
    latestTick = tick;
    if (event.device === 'trx' && event.kind === 'reg-write') trx.set(event.reg, event.newValue);
    if (event.device === 'baseband' && event.kind === 'reg-write') {
      if (event.address === 0x11000100) workMode = event.value;
      if (event.address === 0x11000500) bandwidth = event.value;
      if (event.address === 0x11000080) {
        const nextPrompt = (event.value & 0x80) !== 0;
        if (tick >= M17_RX_START && nextPrompt && !prompt) {
          if (negative || !configured() || result.enableTickMs !== null || tick > 8250) {
            fail('unexpected-m17-prompt-enable', tick);
          }
          result.enableTickMs ??= tick;
        }
        if (tick >= M17_RX_START && !nextPrompt && prompt && result.enableTickMs !== null) {
          result.disableTickMs ??= tick;
        }
        prompt = nextPrompt;
      }
    }
    if (event.kind !== 'fixture-output') continue;
    if (negative || !configured() || !prompt || result.enableTickMs === null ||
        event.port !== 'speaker-out' || typeof event.pcmHex !== 'string' ||
        event.firstSample !== (tick - M17_RX_START) * 8) {
      fail('unexpected-m17-speaker-output', tick);
      continue;
    }
    if (lastOutput !== undefined && tick !== lastOutput + 1) fail('missing-m17-speaker-block', lastOutput + 1);
    lastOutput = tick;
    result.outputBlocks++;
    result.outputSamples += 8;
    if (!finished || tick < scoreStart || tick >= scoreEnd) continue;
    for (let offset = 0; offset < 32; offset += 4) {
      const word = parseInt(event.pcmHex.slice(offset + 2, offset + 4) + event.pcmHex.slice(offset, offset + 2), 16);
      const sample = (word << 16) >> 16;
      sumSquares += sample * sample;
      for (let i = 0; i < band.length; i++) {
        const angle = 2 * Math.PI * band[i] * scored / 8000;
        bins[i][0] += sample * Math.cos(angle);
        bins[i][1] += sample * Math.sin(angle);
      }
      scored++;
    }
  }
  result.firmwareRxActive = result.enableTickMs !== null && prompt && configured();
  if (!finished) return result;
  if (overflow) fail('board-observation-limit', throughTickMs);
  if (!sequence || !configured()) fail('missing-m17-rx-configuration', throughTickMs);
  if (!negative) {
    if (result.enableTickMs === null || result.disableTickMs === null || result.firmwareRxActive) {
      fail('missing-m17-prompt-transition', throughTickMs);
    }
    const rms = Math.sqrt(sumSquares / scored);
    const amplitudes = bins.map(([real, imaginary]) => Math.hypot(real, imaginary) * 2 / scored);
    const tone = amplitudes[3];
    const other = Math.max(...amplitudes.filter((_, i) => i !== 3));
    if (scored !== (scoreEnd - scoreStart) * 8 || !(rms >= 2500 && rms <= 12000) ||
        !(tone >= 250 && tone >= 2 * other)) {
      fail('m17-speaker-tone-band', scoreStart);
    }
    result.audioScore = { windowStartMs: scoreStart, windowEndMs: scoreEnd,
      samples: scored, rms: Math.round(rms) || 0, toneAmplitude: Math.round(tone) || 0 };
  }
  result.verdict = result.firstMismatch ? 'fail' : 'pass';
  return result;
}
