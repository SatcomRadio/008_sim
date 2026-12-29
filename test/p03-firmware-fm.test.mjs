import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { runUv008Replay } from '../src/cli-uv008.mjs';
import {
  assessBoardValidation,
  FM_TX_IMAGE_SHA256,
  FM_TX_PROFILE,
  makeBoardBootFixture,
  P02_FM_TX_IMAGE_SHA256,
  P02_FM_TX_PROFILE,
  P03_FM_IMAGE_SHA256,
  P03_FM_PROFILE,
} from '../src/fm-tx-validation.mjs';
import { defaultUv008EnginePaths } from '../src/node-uv008.mjs';
import { normalizeScenario } from '../src/scenario.mjs';

const rxFixture = JSON.parse(readFileSync(new URL('../fixtures/p03/fm-rx-tone.json', import.meta.url), 'utf8'));
const txFixture = JSON.parse(readFileSync(new URL('../fixtures/p03/fm-tx-tone.json', import.meta.url), 'utf8'));
const referenceTxFixture = JSON.parse(readFileSync(new URL('../fixtures/m05/fm-tx-tone.json', import.meta.url), 'utf8'));
const imagePath = process.env.UV008_P03_FIRMWARE_IMAGE;
const referenceImagePath = process.env.UV008_FIRMWARE_IMAGE ??
  new URL('../../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin', import.meta.url).pathname;
const p02ImagePath = process.env.UV008_P02_FIRMWARE_IMAGE;
const nativeAvailable = imagePath !== undefined && existsSync(imagePath) && existsSync(defaultUv008EnginePaths.nativeBinary);
const replay = (scenario, options = {}) => runUv008Replay({
  imagePath, scenario, engine: 'native', speed: 'accelerated', icountShift: 4, ...options,
});
const withTxCase = caseId => ({
  ...txFixture,
  validation: { ...txFixture.validation, caseId },
  inputs: caseId === 'idle' ? [] : txFixture.inputs,
});
const withRxCase = caseId => ({
  ...rxFixture,
  validation: { ...rxFixture.validation, caseId },
});

test('P03 fixture IDs reuse the reference analog stimulus and P02 seeds without admitting other profiles or schedules', () => {
  const p02ValidSeed = makeBoardBootFixture('tone', P02_FM_TX_PROFILE).flash;
  for (const caseId of ['tone', 'detuned', 'altered']) {
    const rxCase = `fm-rx-${caseId}`;
    const p03 = makeBoardBootFixture(rxCase, P03_FM_PROFILE);
    assert.deepEqual(p03.analog, makeBoardBootFixture(rxCase).analog, rxCase);
    assert.deepEqual(p03.flash, p02ValidSeed, rxCase);
    assert.equal(p03.mic, undefined, rxCase);
  }
  for (const caseId of ['tone', 'idle', 'erased', 'corrupt', 'wrong-tone']) {
    const p03 = makeBoardBootFixture(caseId, P03_FM_PROFILE);
    const p02 = makeBoardBootFixture(caseId, P02_FM_TX_PROFILE);
    assert.ok(p03.mic instanceof Uint8Array, caseId);
    assert.deepEqual(p03.mic, p02.mic, caseId);
    assert.deepEqual(p03.flash, p02.flash, caseId);
  }

  normalizeScenario(rxFixture);
  normalizeScenario(txFixture);
  for (const caseId of ['am-rx-tone', 'm17-rx-tone', 'm17-tx-tone', 'unknown']) {
    assert.throws(() => normalizeScenario(withRxCase(caseId)), /profile or fixture case/, caseId);
  }
  assert.throws(() => normalizeScenario({
    ...rxFixture, validation: { ...rxFixture.validation, profile: 'uv008-unknown' },
  }), /profile or fixture case/);
  assert.throws(() => normalizeScenario({
    ...rxFixture, validation: { ...rxFixture.validation, txCase: 'tone' },
  }), /profile or fixture case/);
  assert.throws(() => normalizeScenario({
    ...rxFixture, inputs: txFixture.inputs,
  }), /pinned menu\/PTT schedule/);

  for (const scenario of [rxFixture, txFixture]) {
    for (const expectedSha256 of [FM_TX_IMAGE_SHA256, P02_FM_TX_IMAGE_SHA256]) {
      assert.throws(() => normalizeScenario({
        ...scenario,
        firmwareRef: { expectedSha256 },
      }), /pinned image/);
    }
  }
  assert.throws(() => normalizeScenario({
    ...referenceTxFixture,
    firmwareRef: { expectedSha256: P03_FM_IMAGE_SHA256 },
  }), /pinned image/);
  assert.throws(() => normalizeScenario({
    ...txFixture,
    validation: { profile: P02_FM_TX_PROFILE, caseId: txFixture.validation.caseId },
    firmwareRef: { expectedSha256: P03_FM_IMAGE_SHA256 },
  }), /pinned image/);
  assert.throws(() => normalizeScenario({
    ...rxFixture,
    validation: { profile: P02_FM_TX_PROFILE, caseId: rxFixture.validation.caseId },
    firmwareRef: { expectedSha256: P02_FM_TX_IMAGE_SHA256 },
  }), /profile or fixture case/);
});

test('P03 firmware FM RX validation is deterministic and checks the native speaker oracle', {
  timeout: 120000, skip: nativeAvailable ? false : 'requires UV008_P03_FIRMWARE_IMAGE and native QEMU build',
}, async () => {
  const positive = await replay(rxFixture);
  const repeat = await replay(rxFixture);
  assert.deepEqual(repeat.events, positive.events);
  assert.deepEqual(repeat.validation, positive.validation);
  const v = positive.validation;
  assert.equal(v.verdict, 'pass', JSON.stringify(v.firstMismatch));
  assert.equal(v.profile, P03_FM_PROFILE);
  assert.equal(v.imageSha256, P03_FM_IMAGE_SHA256);
  assert.ok(v.enableTickMs >= 10500 && v.enableTickMs < 10550);
  assert.ok(v.disableTickMs >= 11500 && v.disableTickMs < 12000);
  assert.equal(v.firmwareRxActive, false);

  const blocks = v.observations.filter(event => event.kind === 'fixture-output');
  assert.deepEqual(
    blocks.map(event => [event.tickMs, event.firstSample, event.count, event.crc32]),
    Array.from({ length: 11499 - v.enableTickMs }, (_, i) => {
      const t = v.enableTickMs + 1 + i;
      return [t, (t - 10500) * 8, 8, 'f561edb0'];
    }),
  );

  const missing = v.observations
    .filter(event => !(event.kind === 'fixture-output' && event.tickMs === 11499))
    .map((event, seq) => ({ ...event, seq }));
  assert.deepEqual(assessBoardValidation('fm-rx-tone', missing, positive.events, {
    finished: true, profile: P03_FM_PROFILE,
  }).firstMismatch, { assertion: 'missing-speaker-block', tickMs: 11499, sampleIndex: 7992 });

  const detuned = await replay(withRxCase('fm-rx-detuned'));
  assert.equal(detuned.validation.verdict, 'pass', JSON.stringify(detuned.validation.firstMismatch));
  assert.equal(detuned.validation.enableTickMs, null);
  assert.equal(detuned.validation.outputSamples, 0);
  const lastWrite = (validation, reg) => validation.observations
    .filter(event => event.device === 'trx' && event.kind === 'reg-write' && event.reg === reg).at(-1);
  assert.deepEqual(lastWrite(detuned.validation, 0x38), lastWrite(v, 0x38));
  assert.deepEqual(lastWrite(detuned.validation, 0x39), lastWrite(v, 0x39));

  const altered = await replay(withRxCase('fm-rx-altered'));
  assert.equal(altered.validation.verdict, 'fail');
  assert.notEqual(altered.validation.outputSamples, 0);
  const firstOutputTick = v.enableTickMs + 1;
  assert.deepEqual(altered.validation.firstMismatch, {
    assertion: 'speaker-content-or-alignment',
    tickMs: firstOutputTick,
    sampleIndex: (firstOutputTick - 10500) * 8,
  });

  await assert.rejects(
    () => replay(rxFixture, { engine: 'wasm' }),
    /P03 FM is only supported by native QEMU replay/,
  );
  if (existsSync(referenceImagePath)) {
    await assert.rejects(
      () => replay(rxFixture, { imagePath: referenceImagePath }),
      /firmware image SHA-256 mismatch/,
    );
  }
});

test('P03 firmware FM TX validation keeps the P02-style refusal and wrong-tone matrix', {
  timeout: 120000, skip: nativeAvailable ? false : 'requires UV008_P03_FIRMWARE_IMAGE and native QEMU build',
}, async () => {
  const positive = await replay(txFixture);
  assert.equal(positive.validation.verdict, 'pass', JSON.stringify(positive.validation.firstMismatch));
  assert.equal(positive.validation.profile, P03_FM_PROFILE);
  assert.equal(positive.validation.imageSha256, P03_FM_IMAGE_SHA256);
  assert.equal(positive.validation.firmwareTxActive, false);
  assert.notEqual(positive.validation.outputSamples, 0);
  assert.notEqual(positive.validation.enableTickMs, null);
  assert.notEqual(positive.validation.disableTickMs, null);

  for (const caseId of ['idle', 'erased', 'corrupt']) {
    const result = await replay(withTxCase(caseId));
    assert.equal(result.validation.verdict, 'pass', caseId);
    assert.equal(result.validation.enableTickMs, null, caseId);
    assert.equal(result.validation.outputSamples, 0, caseId);
  }

  const wrongTone = await replay(withTxCase('wrong-tone'));
  assert.equal(wrongTone.validation.verdict, 'fail');
  assert.equal(wrongTone.validation.firstMismatch?.assertion, 'fixture-content-or-alignment');
  assert.notEqual(wrongTone.validation.outputSamples, 0);

  await assert.rejects(
    () => replay(txFixture, { engine: 'wasm' }),
    /P03 FM is only supported by native QEMU replay/,
  );
  if (existsSync(referenceImagePath)) {
    await assert.rejects(
      () => replay(txFixture, { imagePath: referenceImagePath }),
      /firmware image SHA-256 mismatch/,
    );
  }
});

test('P03 native board rejects wrong images, profiles, fixture shapes, AM, and M17 before boot', {
  timeout: 30000, skip: nativeAvailable ? false : 'requires UV008_P03_FIRMWARE_IMAGE and native QEMU build',
}, t => {
  const artifactRoot = new URL('../build/test-artifacts/p03-qemu-gates/', import.meta.url).pathname;
  mkdirSync(artifactRoot, { recursive: true });
  const artifactDir = mkdtempSync(join(artifactRoot, 'run-'));
  t.diagnostic(`native loader artifacts: ${artifactDir}`);
  const rx = makeBoardBootFixture('fm-rx-tone', P03_FM_PROFILE);
  const tx = makeBoardBootFixture('tone', P03_FM_PROFILE);
  const am = makeBoardBootFixture('am-rx-tone');
  writeFileSync(join(artifactDir, 'analog.fixture'), rx.analog);
  writeFileSync(join(artifactDir, 'flash.seed'), rx.flash);
  writeFileSync(join(artifactDir, 'mic.fixture'), tx.mic);
  writeFileSync(join(artifactDir, 'am-analog.fixture'), am.analog);
  writeFileSync(join(artifactDir, 'm17.fixture'), new Uint8Array([0]));
  writeFileSync(join(artifactDir, 'input'), '0 0 0 0\n');
  writeFileSync(join(artifactDir, 'schedule'), '');

  const qemu = defaultUv008EnginePaths.nativeBinary;
  const args = image => [
    '-M', 'uv008-m02', '-nodefaults', '-display', 'none', '-monitor', 'none', '-serial', 'none',
    '-accel', 'tcg,thread=single', '-icount', 'shift=4,align=off,sleep=off', '-kernel', resolve(image),
  ];
  const fixtureEnv = (kind = 'mic') => {
    const env = {
      UV008_FLASH_SEED_PATH: join(artifactDir, 'flash.seed'),
    };
    if (kind === 'mic' || kind === 'both') env.UV008_MIC_FIXTURE_PATH = join(artifactDir, 'mic.fixture');
    if (kind === 'analog' || kind === 'both') env.UV008_ANALOG_FIXTURE_PATH = join(artifactDir, 'analog.fixture');
    return env;
  };
  const gate = (name, image, profile, extraEnv, stderrPattern) => {
    const env = { ...process.env };
    for (const key of ['UV008_TRX_PROFILE', 'UV008_FLASH_SEED_PATH', 'UV008_MIC_FIXTURE_PATH',
      'UV008_ANALOG_FIXTURE_PATH', 'UV008_M17_RX_PATH', 'UV008_M17_TX']) {
      delete env[key];
    }
    Object.assign(env, {
      UV008_INPUT_PATH: join(artifactDir, 'input'),
      UV008_FB_BIN_PATH: join(artifactDir, `${name}.fb`),
      UV008_SCHEDULE_PATH: join(artifactDir, 'schedule'),
      UV008_STOP_TICK: '10',
    }, extraEnv);
    if (profile !== null) env.UV008_TRX_PROFILE = profile;
    const result = spawnSync(qemu, args(image), { cwd: artifactDir, env, encoding: 'utf8', timeout: 10000 });
    writeFileSync(join(artifactDir, `${name}.stdout`), result.stdout ?? '');
    writeFileSync(join(artifactDir, `${name}.stderr`), result.stderr ?? '');
    writeFileSync(join(artifactDir, `${name}.status`), `${result.status}\n`);
    writeFileSync(join(artifactDir, `${name}.command.txt`), [
      `cd ${artifactDir}`,
      ...Object.entries(env).filter(([key]) => key.startsWith('UV008_')).map(([key, value]) => `${key}=${value}`),
      `${qemu} ${args(image).join(' ')}`,
      '',
    ].join('\n'));
    assert.equal(result.status, 1, `${name}: ${result.stderr}`);
    assert.match(result.stderr, stderrPattern, name);
  };

  if (existsSync(referenceImagePath)) {
    gate('p03-loads-v96', referenceImagePath, P03_FM_PROFILE, fixtureEnv('mic'),
      /unsupported firmware for uv008-p03-native-fm-v1/);
  } else {
    t.diagnostic('v9.6 image absent: P03-with-v9.6 loader case not exercised');
  }
  gate('v96-loads-p03', imagePath, FM_TX_PROFILE, {},
    /unsupported firmware for uv008-v9\.6-control-v1/);
  if (p02ImagePath !== undefined && existsSync(p02ImagePath)) {
    gate('p02-loads-p03', imagePath, P02_FM_TX_PROFILE, fixtureEnv('mic'),
      /unsupported firmware for uv008-p02-native-fm-tx-v1/);
    gate('p03-loads-p02', p02ImagePath, P03_FM_PROFILE, fixtureEnv('mic'),
      /unsupported firmware for uv008-p03-native-fm-v1/);
  } else {
    t.diagnostic('P02 image absent: P02/P03 loader swap cases not exercised');
  }
  gate('unknown-profile', imagePath, 'uv008-unknown', fixtureEnv('mic'),
    /unsupported UV008 transceiver profile: uv008-unknown/);
  gate('both-mic-and-analog', imagePath, P03_FM_PROFILE, fixtureEnv('both'),
    /P03 profile requires exactly one native FM mic or analog fixture/);
  gate('no-mic-or-analog', imagePath, P03_FM_PROFILE, { UV008_FLASH_SEED_PATH: join(artifactDir, 'flash.seed') },
    /P03 profile requires exactly one native FM mic or analog fixture/);
  gate('am-analog', imagePath, P03_FM_PROFILE, {
    UV008_ANALOG_FIXTURE_PATH: join(artifactDir, 'am-analog.fixture'),
    UV008_FLASH_SEED_PATH: join(artifactDir, 'flash.seed'),
  }, /P03 supports native FM RX only/);
  gate('m17-rx-present', imagePath, P03_FM_PROFILE, {
    ...fixtureEnv('analog'), UV008_M17_RX_PATH: join(artifactDir, 'm17.fixture'),
  }, /P03 profile requires exactly one native FM mic or analog fixture/);
  gate('m17-tx-present', imagePath, P03_FM_PROFILE, {
    ...fixtureEnv('analog'), UV008_M17_TX: '0',
  }, /P03 profile requires exactly one native FM mic or analog fixture/);
});
