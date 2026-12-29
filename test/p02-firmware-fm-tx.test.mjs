import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { runUv008Replay } from '../src/cli-uv008.mjs';
import {
  FM_TX_IMAGE_SHA256,
  FM_TX_PROFILE,
  makeBoardBootFixture,
  P02_FM_TX_IMAGE_SHA256,
  P02_FM_TX_PROFILE,
} from '../src/fm-tx-validation.mjs';
import { defaultUv008EnginePaths } from '../src/node-uv008.mjs';
import { normalizeScenario } from '../src/scenario.mjs';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/p02/fm-tx-tone.json', import.meta.url), 'utf8'));
const imagePath = process.env.UV008_P02_FIRMWARE_IMAGE;
const referenceImagePath = process.env.UV008_FIRMWARE_IMAGE ??
  new URL('../../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin', import.meta.url).pathname;
const nativeAvailable = imagePath !== undefined && existsSync(imagePath) && existsSync(defaultUv008EnginePaths.nativeBinary);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const replay = (scenario, options = {}) => runUv008Replay({
  imagePath, scenario, engine: 'native', speed: 'accelerated', icountShift: 4, ...options,
});
const withCase = caseId => ({
  ...fixture,
  validation: { ...fixture.validation, caseId },
  inputs: caseId === 'idle' ? [] : fixture.inputs,
});

test('P02 fixture IDs resolve pinned synthetic bytes and only the PTT schedule', () => {
  assert.deepEqual(makeBoardBootFixture('tone', P02_FM_TX_PROFILE).mic, makeBoardBootFixture('tone').mic);
  assert.equal(sha256(makeBoardBootFixture('tone', P02_FM_TX_PROFILE).flash),
    '9c1ffc51ea3440448bf61a40dc8b88862c2af553304d4021dd2c4abed057cfbf');
  assert.equal(sha256(makeBoardBootFixture('corrupt', P02_FM_TX_PROFILE).flash),
    '2158c5614c727283ffe56c6c2ec8c8c1f76bdee5ae18cf5e1f4b5bfff6acc539');
  assert.equal(makeBoardBootFixture('erased', P02_FM_TX_PROFILE).flash, null);

  const normalized = normalizeScenario(fixture);
  assert.deepEqual(normalized.inputs.map(event => [event.tickMs, event.control, event.pressed]), [
    [4000, 'PTT', true],
    [4300, 'PTT', false],
  ]);
  assert.throws(() => normalizeScenario({
    ...fixture, validation: { ...fixture.validation, profile: 'uv008-unknown' },
  }), /profile or fixture case/);
  assert.throws(() => normalizeScenario({
    ...fixture, validation: { ...fixture.validation, caseId: 'fm-rx-tone' },
  }), /profile or fixture case/);
  assert.throws(() => normalizeScenario({
    ...fixture,
    firmwareRef: { expectedSha256: FM_TX_IMAGE_SHA256 },
  }), /pinned image/);
  assert.throws(() => normalizeScenario({
    ...fixture,
    validation: { profile: FM_TX_PROFILE, caseId: fixture.validation.caseId },
    firmwareRef: { expectedSha256: P02_FM_TX_IMAGE_SHA256 },
  }), /pinned image/);
  assert.throws(() => normalizeScenario({
    ...fixture,
    inputs: [
      { tickMs: 3000, seq: 0, control: 'MENU_OK', pressed: true },
      { tickMs: 3120, seq: 1, control: 'MENU_OK', pressed: false },
      ...fixture.inputs,
    ],
  }), /pinned menu\/PTT schedule/);
});

test('P02 firmware FM validation is deterministic and profile-gated in native Node replay', {
  timeout: 60000, skip: nativeAvailable ? false : 'requires UV008_P02_FIRMWARE_IMAGE and native QEMU build',
}, async () => {
  const positive = await replay(fixture);
  const repeat = await replay(fixture);
  assert.deepEqual(repeat.events, positive.events);
  assert.deepEqual(repeat.validation, positive.validation);
  assert.equal(positive.validation.profile, P02_FM_TX_PROFILE);
  assert.equal(positive.validation.imageSha256, P02_FM_TX_IMAGE_SHA256);
  assert.equal(positive.validation.verdict, 'pass');
  assert.equal(positive.validation.firstMismatch, null);
  assert.notEqual(positive.validation.enableTickMs, null);
  assert.notEqual(positive.validation.disableTickMs, null);
  assert.notEqual(positive.validation.outputSamples, 0);

  for (const caseId of ['idle', 'erased', 'corrupt']) {
    const result = await replay(withCase(caseId));
    assert.equal(result.validation.verdict, 'pass', caseId);
    assert.equal(result.validation.enableTickMs, null, caseId);
    assert.equal(result.validation.outputSamples, 0, caseId);
  }

  const wrongTone = await replay(withCase('wrong-tone'));
  assert.equal(wrongTone.validation.verdict, 'fail');
  assert.equal(wrongTone.validation.firstMismatch?.assertion, 'fixture-content-or-alignment');
  assert.notEqual(wrongTone.validation.outputSamples, 0);
  assert.equal(wrongTone.validation.enableTickMs, positive.validation.enableTickMs);
  assert.equal(wrongTone.validation.disableTickMs, positive.validation.disableTickMs);

  await assert.rejects(
    () => replay(fixture, { engine: 'wasm' }),
    /P02 FM TX is only supported by native QEMU replay/,
  );
  await assert.rejects(
    () => replay(fixture, { imagePath: referenceImagePath }),
    /firmware image SHA-256 mismatch/,
  );
});
