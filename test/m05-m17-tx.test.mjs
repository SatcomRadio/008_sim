import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { runUv008Replay } from '../src/cli-uv008.mjs';
import { assessBoardValidation, makeBoardBootFixture } from '../src/fm-tx-validation.mjs';
import { defaultUv008EnginePaths } from '../src/node-uv008.mjs';

const scenario = JSON.parse(readFileSync(new URL('../fixtures/m05/m17-tx-tone.json', import.meta.url), 'utf8'));
const imagePath = process.env.UV008_FIRMWARE_IMAGE ??
  new URL('../../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin', import.meta.url).pathname;
const nativeAvailable = existsSync(imagePath) && existsSync(defaultUv008EnginePaths.nativeBinary);
const wasmAvailable = existsSync(defaultUv008EnginePaths.wasmModule);
const replay = options => runUv008Replay({
  imagePath, engine: 'native', speed: 'accelerated', icountShift: 4, scenario, ...options,
});

test('M17 TX drives a pinned synthetic microphone signal', () => {
  const { mic } = makeBoardBootFixture('m17-tx-tone');
  assert.equal(createHash('sha256').update(mic).digest('hex'),
    '9cba21abc395fb768d5cc75c8d56daf136958eb5607c4a8ce5679b4d0ce8ef35');
});

test('M17 TX modem output has valid framing and a Codec 2 pitch response', {
  skip: !nativeAvailable, timeout: 60000,
}, async () => {
  const tone = await replay();
  const { validation } = tone;
  assert.equal(validation.verdict, 'pass', JSON.stringify(validation.firstMismatch));
  assert.deepEqual(validation.framing, {
    frames: 105, pitchedCodecFrames: 209, eosTickMs: 12421, endTickMs: 12451,
  });
  const corrupt = validation.observations.map(event => {
    if (event.kind !== 'fixture-output' || event.tickMs !== 8191) return event;
    const start = event.symbolsHex.indexOf('55f7') + 4;
    assert.ok(start >= 4);
    return { ...event, symbolsHex: event.symbolsHex.slice(0, start) + '0'.repeat(72 - start) };
  });
  assert.deepEqual(assessBoardValidation('m17-tx-tone', corrupt, tone.events, {
    finished: true,
  }).firstMismatch, { assertion: 'm17-link-setup-integrity', tickMs: 8191 });

  const idle = await replay({ scenario: {
    ...scenario, validation: { ...scenario.validation, caseId: 'm17-tx-idle' }, inputs: scenario.inputs.slice(0, -2),
  } });
  assert.equal(idle.validation.verdict, 'pass', JSON.stringify(idle.validation.firstMismatch));
  assert.equal(idle.validation.outputSymbols, 0);
});

test('M17 TX native and Wasm record the same firmware-generated symbols', {
  timeout: 280000, skip: !(nativeAvailable && wasmAvailable),
}, async () => {
  const native = await replay();
  const wasm = await replay({ engine: 'wasm', timeoutMs: 260000 });
  assert.equal(wasm.validation.verdict, 'pass', JSON.stringify(wasm.validation.firstMismatch));
  assert.deepEqual(wasm.validation, native.validation);
  assert.deepEqual(wasm.events, native.events);
});
