import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { runUv008Replay } from '../src/cli-uv008.mjs';
import { assessFmTx, makeFmTxBootFixture } from '../src/fm-tx-validation.mjs';
import { defaultUv008EnginePaths } from '../src/node-uv008.mjs';
import { normalizeScenario } from '../src/scenario.mjs';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/m05/fm-tx-tone.json', import.meta.url), 'utf8'));
const imagePath = process.env.UV008_FIRMWARE_IMAGE ??
  new URL('../../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin', import.meta.url).pathname;
const nativeAvailable = existsSync(imagePath) && existsSync(defaultUv008EnginePaths.nativeBinary);
const wasmAvailable = existsSync(defaultUv008EnginePaths.wasmModule);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const replay = (scenario, options = {}) => runUv008Replay({
  imagePath, scenario, engine: 'native', speed: 'accelerated', icountShift: 4, ...options,
});

test('FM fixture IDs resolve pinned synthetic bytes and cannot alter the validation schedule', () => {
  const tone = makeFmTxBootFixture('tone');
  assert.equal(sha256(tone.mic), '75f4ee11fc355056f3b39e1697e5422f435af524404c65b2f625c881a9c7f04f');
  assert.equal(sha256(tone.flash), '6a9c3b1c46032dc0085d3b06e74a28c266720866f5bc2ae1e009e7f4621ba6fa');
  assert.equal(sha256(makeFmTxBootFixture('corrupt').flash), '712b7800913a4134a738c7e84411bbfda0e8a8afc9d70a519d4cb69dbaf4a947');
  assert.notEqual(sha256(makeFmTxBootFixture('wrong-tone').mic), sha256(tone.mic));
  assert.throws(() => normalizeScenario({
    ...fixture, validation: { ...fixture.validation, url: '/tone.wav' },
  }), /profile or fixture case/);
  assert.throws(() => normalizeScenario({
    ...fixture, inputs: fixture.inputs.slice(0, 3),
  }), /pinned menu\/PTT schedule/);
});

test('stock firmware FM validation exercises real native board controls and independent stimulus checks', {
  timeout: 60000, skip: nativeAvailable ? false : 'requires the accepted firmware and native QEMU build',
}, async () => {
  const positive = await replay(fixture);
  assert.equal(positive.transmit, undefined, 'validation is not the PTT preview');
  assert.equal(positive.validation.verdict, 'pass');
  assert.equal(positive.validation.enableTickMs, 4114);
  assert.equal(positive.validation.disableTickMs, 4315);
  assert.equal(positive.validation.outputSamples, 1608);
  assert.equal(positive.validation.firmwareTxActive, false);
  assert.equal(positive.events.some(event => event.device === 'trx'), false);
  const outputs = positive.validation.observations.filter(event => event.kind === 'fixture-output');
  assert.equal(outputs[0].tickMs, 4115);
  assert.equal(outputs.at(-1).tickMs, 4315);

  const withoutBlock = positive.validation.observations
    .filter(event => !(event.kind === 'fixture-output' && event.tickMs === 4200))
    .map((event, seq) => ({ ...event, seq }));
  assert.deepEqual(assessFmTx('tone', withoutBlock, positive.events, { finished: true }).firstMismatch, {
    assertion: 'missing-fixture-block', tickMs: 4200, sampleIndex: 800,
  });
  const withoutTail = positive.validation.observations
    .filter(event => !(event.kind === 'fixture-output' && event.tickMs === 4315))
    .map((event, seq) => ({ ...event, seq }));
  const tailResult = assessFmTx('tone', withoutTail, positive.events, { finished: true });
  assert.equal(tailResult.verdict, 'fail');
  assert.deepEqual(tailResult.firstMismatch, {
    assertion: 'missing-fixture-block', tickMs: 4315, sampleIndex: 1720,
  });

  const wrongFrequency = positive.validation.observations.flatMap(event => {
    if (event.kind !== 'fixture-output' || event.tickMs !== 4200) return [event];
    const trx = { schema: event.schema, tickMs: event.tickMs, device: 'trx' };
    return [
      { ...trx, kind: 'reg-write', reg: 0x38, oldValue: 0xba44, newValue: 0xba45 },
      { ...trx, kind: 'reg-read', reg: 3, oldValue: 0xc1fe, newValue: 0xc1fe },
      { ...trx, kind: 'reg-read', reg: 0x0c, oldValue: 0x200, newValue: 0x200 },
      event,
    ];
  }).map((event, seq) => ({ ...event, seq }));
  const assessment = assessFmTx('tone', wrongFrequency, positive.events, { finished: true });
  assert.equal(assessment.verdict, 'fail');
  assert.deepEqual(assessment.firstMismatch, {
    assertion: 'fixture-output-on-wrong-frequency', tickMs: 4200, sampleIndex: 800,
  });

  for (const caseId of ['idle', 'erased', 'corrupt', 'wrong-tone']) {
    const result = await replay({
      ...fixture,
      validation: { ...fixture.validation, caseId },
      inputs: caseId === 'idle' ? fixture.inputs.slice(0, 2) : fixture.inputs,
    });
    if (caseId === 'wrong-tone') {
      assert.equal(result.validation.verdict, 'fail');
      assert.deepEqual(result.validation.firstMismatch, {
        assertion: 'fixture-content-or-alignment', tickMs: 4115, sampleIndex: 120,
      });
    } else {
      assert.equal(result.validation.verdict, 'pass', caseId);
      assert.equal(result.validation.enableTickMs, null, caseId);
      assert.equal(result.validation.outputSamples, 0, caseId);
    }
  }
});

test('bounded FM inspection has no future observations and is not a final verdict', {
  timeout: 30000, skip: nativeAvailable ? false : 'requires the accepted firmware and native QEMU build',
}, async () => {
  const { validation } = await replay(fixture, { transmitThroughTickMs: 4200 });
  assert.equal(validation.verdict, 'incomplete');
  assert.equal(validation.firmwareTxActive, true);
  assert.equal(validation.disableTickMs, null);
  assert.equal(validation.observations.at(-1).tickMs, 4200);
});

test('native and Wasm produce the same FM board observations, verdict and canonical events', {
  timeout: 240000, skip: nativeAvailable && wasmAvailable ? false : 'requires both builds and the accepted image',
}, async () => {
  const native = await replay(fixture);
  const wasm = await replay(fixture, { engine: 'wasm', timeoutMs: 220000 });
  assert.equal(wasm.validation.verdict, 'pass');
  assert.deepEqual(wasm.validation, native.validation);
  assert.deepEqual(wasm.events, native.events);
});
