import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const simulatorRoot = fileURLToPath(new URL('../', import.meta.url));
const cliPath = join(simulatorRoot, 'cli.mjs');
const toolchainBin = process.env.CSKY_TOOLCHAIN_BIN;
const toolchainPrograms = [
  'csky-elfabiv2-as',
  'csky-elfabiv2-ld',
  'csky-elfabiv2-objcopy',
];
const toolchainMissing = !toolchainBin || toolchainPrograms.some(
  program => !existsSync(join(toolchainBin, program)),
);
const toolchainSkip = 'CSKY_TOOLCHAIN_BIN must name a directory containing csky-elfabiv2-as, csky-elfabiv2-ld, and csky-elfabiv2-objcopy';

function runChecked(command, args, label) {
  const child = spawnSync(command, args, {
    cwd: simulatorRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(
    child.status,
    0,
    `${label} failed with status ${child.status}; stdout:\n${child.stdout}\nstderr:\n${child.stderr}`,
  );
  return child;
}

function buildFixture(sourceName, workDir) {
  const source = join(simulatorRoot, 'fixtures/m02', sourceName);
  const base = sourceName.replace(/\.S$/, '');
  const objectPath = join(workDir, `${base}.o`);
  const elfPath = join(workDir, `${base}.elf`);
  const imagePath = join(workDir, `${base}.bin`);
  runChecked(join(toolchainBin, 'csky-elfabiv2-as'), [
    '-mcpu=ck803', source, '-o', objectPath,
  ], `${sourceName} assembly`);
  runChecked(join(toolchainBin, 'csky-elfabiv2-ld'), [
    '-Ttext=0x03001000', objectPath, '-o', elfPath,
  ], `${sourceName} link`);
  runChecked(join(toolchainBin, 'csky-elfabiv2-objcopy'), [
    '-O', 'binary', elfPath, imagePath,
  ], `${sourceName} objcopy`);
  return imagePath;
}

function writeScenario(workDir, name, stopTickMs, inputs) {
  const scenarioPath = join(workDir, 'scenario.json');
  writeFileSync(scenarioPath, `${JSON.stringify({
    schemaVersion: 'uv008.scenario.v1',
    name,
    initialState: { mode: 'reset' },
    seed: 0,
    stopTickMs,
    firmwareRef: {},
    inputs,
  }, null, 2)}\n`);
  return scenarioPath;
}

function runReplay(imagePath, scenarioPath, engine) {
  const child = spawnSync(process.execPath, [
    cliPath,
    'uv008', 'replay',
    '--image', imagePath,
    '--scenario', scenarioPath,
    '--speed', 'accelerated',
    '--engine', engine,
    '--icount-shift', '4',
  ], {
    cwd: simulatorRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120000,
    killSignal: 'SIGKILL',
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, `${engine} CLI failed with status ${child.status}; stderr:\n${child.stderr}`);
  assert.equal(child.stderr, '', `${engine} CLI stderr must be empty`);
  const lines = child.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 1, `${engine} CLI must emit one JSON object`);
  return JSON.parse(lines[0]);
}

function assertPassMarker(result, engine) {
  assert.equal(result.exitedCleanly, true, `${engine} did not exit cleanly`);
  const markers = result.registerTransitions.filter(event => event.name === 'GPIO1_DR');
  assert.equal(markers.length, 1, `${engine} must write exactly one GPIO1_DR result marker`);
  assert.equal(markers[0].addr, '0x14100000', `${engine} result marker address`);
  assert.equal(markers[0].oldHex, '0x00000000', `${engine} result marker old value`);
  assert.equal(markers[0].newHex, '0x00000001', `${engine} result marker is not pass`);
}

function compareEngines(nativeResult, wasmResult) {
  assert.deepEqual(
    nativeResult.events,
    wasmResult.events,
    'native and wasm canonical event streams differ',
  );
}

function peripheralTest(name, sourceName, stopTickMs, inputs) {
  test(name, { skip: toolchainMissing ? toolchainSkip : false }, () => {
    const workDir = mkdtempSync(join(tmpdir(), `uv008-m02-${sourceName.replace(/\.S$/, '')}-`));
    try {
      const imagePath = buildFixture(sourceName, workDir);
      const scenarioPath = writeScenario(workDir, name, stopTickMs, inputs);
      const nativeResult = runReplay(imagePath, scenarioPath, 'native');
      const wasmResult = runReplay(imagePath, scenarioPath, 'wasm');
      assertPassMarker(nativeResult, 'native');
      assertPassMarker(wasmResult, 'wasm');
      compareEngines(nativeResult, wasmResult);
    } catch (error) {
      error.message = `${error.message}\nscratch retained at ${workDir}`;
      throw error;
    }
    rmSync(workDir, { recursive: true, force: true });
  });
}

peripheralTest('M02 GPIO IRQ and debounce guest fixture', 'gpio-irq.S', 20, [
  { tickMs: 3, seq: 0, control: 'PTT', pressed: true },
  { tickMs: 4, seq: 0, control: 'PTT', pressed: false },
  { tickMs: 6, seq: 0, control: 'PTT', pressed: true },
  { tickMs: 10, seq: 0, control: 'PTT', pressed: false },
  { tickMs: 14, seq: 0, control: 'PTT', pressed: true },
  { tickMs: 17, seq: 0, control: 'PTT', pressed: false },
]);

peripheralTest('M02 PWM guest fixture', 'pwm.S', 25, []);
