import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { runUv008Replay } from '../src/cli-uv008.mjs';
import { assessBoardValidation, makeBoardBootFixture } from '../src/fm-tx-validation.mjs';
import { defaultUv008EnginePaths } from '../src/node-uv008.mjs';

const scenario = JSON.parse(readFileSync(new URL('../fixtures/m05/m17-rx-tone.json', import.meta.url), 'utf8'));
const imagePath = process.env.UV008_FIRMWARE_IMAGE ??
  new URL('../../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin', import.meta.url).pathname;
const nativeAvailable = existsSync(imagePath) && existsSync(defaultUv008EnginePaths.nativeBinary);
const wasmAvailable = existsSync(defaultUv008EnginePaths.wasmModule);
const replay = (caseId, options = {}) => runUv008Replay({
  imagePath, engine: 'native', speed: 'accelerated', icountShift: 4,
  scenario: { ...scenario, validation: { ...scenario.validation, caseId } },
  ...options,
});

test('M17 RX reference and corrupt sync discriminator samples are pinned', () => {
  for (const [id, hash] of [
    ['m17-rx-tone', '775f9bbf566af20cd2be3125f4d672078b0db052f00b83e7907ab2fa0a991514'],
    ['m17-rx-corrupt-sync', 'f8f41695b9550fa56144b7bc2832667cf33b69f28130f115973c0a28d3d78b63'],
  ]) {
    assert.equal(createHash('sha256').update(makeBoardBootFixture(id).m17Rx).digest('hex'), hash);
  }
});

test('stock firmware M17 RX decodes a tone but rejects corrupted sync', {
  timeout: 60000, skip: !nativeAvailable,
}, async () => {
  const tone = await replay('m17-rx-tone');
  const { validation } = tone;
  assert.equal(validation.verdict, 'pass', JSON.stringify(validation.firstMismatch));
  assert.equal(validation.firmwareRxActive, false);
  assert.equal(validation.audioScore.samples, 4800);

  const missing = validation.observations
    .filter(event => !(event.kind === 'fixture-output' && event.tickMs === 8500))
    .map((event, seq) => ({ ...event, seq }));
  assert.deepEqual(assessBoardValidation('m17-rx-tone', missing, tone.events, {
    finished: true,
  }).firstMismatch, { assertion: 'missing-m17-speaker-block', tickMs: 8500 });

  const malformed = await replay('m17-rx-corrupt-sync');
  assert.equal(malformed.validation.verdict, 'pass', JSON.stringify(malformed.validation.firstMismatch));
  assert.equal(malformed.validation.outputSamples, 0);
  assert.equal(malformed.validation.enableTickMs, null);
});

test('M17 RX native and Wasm record the same guest-produced speaker PCM', {
  timeout: 260000, skip: !(nativeAvailable && wasmAvailable),
}, async () => {
  const native = await replay('m17-rx-tone');
  const wasm = await replay('m17-rx-tone', { engine: 'wasm', timeoutMs: 240000 });
  assert.equal(wasm.validation.verdict, 'pass', JSON.stringify(wasm.validation.firstMismatch));
  assert.deepEqual(wasm.validation, native.validation);
  assert.deepEqual(wasm.events, native.events);
});
