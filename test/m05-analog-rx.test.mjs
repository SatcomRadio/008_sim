import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { runUv008Replay } from '../src/cli-uv008.mjs';
import { assessBoardValidation, makeBoardBootFixture } from '../src/fm-tx-validation.mjs';
import { defaultUv008EnginePaths } from '../src/node-uv008.mjs';
import { normalizeScenario } from '../src/scenario.mjs';

const imagePath = process.env.UV008_FIRMWARE_IMAGE ??
  new URL('../../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin', import.meta.url).pathname;
const nativeAvailable = existsSync(imagePath) && existsSync(defaultUv008EnginePaths.nativeBinary);
const wasmAvailable = existsSync(defaultUv008EnginePaths.wasmModule);
const reference = {
  fm: { enable: 10501, disable: 11515, count: 7984, hash: 'fa8009702a8a8c9e6b37060a408de35c2eff998c366926bdd2d5573f61203e63' },
  am: { enable: 10512, disable: 11709, count: 7896, hash: '3cc6c072e84c4ac17824a4df9daa9522c60f14e5b9a5b909f76e06a702888cfc' },
};

for (const [mode, { enable, disable, count, hash }] of Object.entries(reference)) {
  const scenario = JSON.parse(readFileSync(new URL(`../fixtures/m05/${mode}-rx-tone.json`, import.meta.url), 'utf8'));
  const replay = (kind, options = {}) => runUv008Replay({
    imagePath, engine: 'native', speed: 'accelerated', icountShift: 4,
    scenario: { ...scenario, validation: { ...scenario.validation, caseId: `${mode}-rx-${kind}` } },
    ...options,
  });

  test(`${mode.toUpperCase()} RX fixture pins the board stimulus and firmware controls`, () => {
    const { analog } = makeBoardBootFixture(scenario.validation.caseId);
    assert.equal(createHash('sha256').update(analog).digest('hex'), hash);
    normalizeScenario(scenario);
    assert.throws(() => normalizeScenario({ ...scenario, inputs: scenario.inputs.slice(1) }), /pinned/);
  });

  test(`${mode.toUpperCase()} RX stock firmware opens and closes its speaker route`, {
    timeout: 75000, skip: !nativeAvailable,
  }, async () => {
    const positive = await replay('tone');
    const { validation, events } = positive;
    assert.equal(validation.verdict, 'pass', JSON.stringify(validation.firstMismatch));
    assert.equal(validation.outputSamples, count);
    assert.equal(validation.enableTickMs, enable);
    assert.equal(validation.disableTickMs, disable);
    assert.equal(validation.firmwareRxActive, false);
    const missing = validation.observations
      .filter(event => !(event.kind === 'fixture-output' && event.tickMs === 11499))
      .map((event, seq) => ({ ...event, seq }));
    assert.deepEqual(assessBoardValidation(scenario.validation.caseId, missing, events, {
      finished: true,
    }).firstMismatch, { assertion: 'missing-speaker-block', tickMs: 11499, sampleIndex: 7992 });

    const detuned = await replay('detuned');
    assert.equal(detuned.validation.verdict, 'pass', JSON.stringify(detuned.validation.firstMismatch));
    assert.equal(detuned.validation.outputSamples, 0);
    const altered = await replay('altered');
    assert.equal(altered.validation.verdict, 'fail');
    assert.deepEqual(altered.validation.firstMismatch, {
      assertion: 'speaker-content-or-alignment', tickMs: enable + 1, sampleIndex: (enable + 1 - 10500) * 8,
    });
  });

  test(`${mode.toUpperCase()} RX native and Wasm validation parity`, {
    timeout: 260000, skip: !(nativeAvailable && wasmAvailable),
  }, async () => {
    const native = await replay('tone');
    const wasm = await replay('tone', { engine: 'wasm', timeoutMs: 240000 });
    assert.equal(wasm.validation.verdict, 'pass', JSON.stringify(wasm.validation.firstMismatch));
    assert.deepEqual(wasm.validation, native.validation);
    assert.deepEqual(wasm.events, native.events);
  });
}
