import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runM01 } from '../src/m01.mjs';

const fixtureUrl = new URL('../build/m01/fixture.bin', import.meta.url);
const variantUrl = new URL('../build/m01/variant.bin', import.meta.url);
const cliUrl = new URL('../cli.mjs', import.meta.url);
const fixture = readFileSync(fixtureUrl);
const variant = readFileSync(variantUrl);
const fixtureResult = {
  reason: 'budget',
  steps: 16,
  pc: 0x0300100e,
  address: 0x00010000,
  value: 0x105,
};

function words(...opcodes) {
  return Uint8Array.from(opcodes.flatMap((opcode) => [opcode & 255, opcode >>> 8]));
}

test('original fixture reaches the expected RAM result at the budget', () => {
  assert.deepEqual(runM01(fixture), fixtureResult);
});

test('caller budget can stop before the first store', () => {
  assert.equal(runM01(fixture, { maxSteps: 3 }).value, 0);
});

test('variant built from the same source reaches its expected result', () => {
  const result = runM01(variant);
  assert.equal(result.reason, 'budget');
  assert.equal(result.steps, 16);
  assert.equal(result.address, 0x00010000);
  assert.equal(result.value, 0x35);
});

test('rejects empty and odd-length images', () => {
  assert.throws(() => runM01(new Uint8Array()), /non-empty, even-length raw image/);
  assert.throws(() => runM01(new Uint8Array([0])), /non-empty, even-length raw image/);
});

test('rejects an unsupported encoding with the execution PC', () => {
  assert.throws(() => runM01(words(0x6c03)), /PC 0x03001000: Unsupported instruction 0x00006c03/);
});

test('rejects an unmapped instruction fetch beyond the image', () => {
  assert.throws(() => runM01(words(0x3000)), /PC 0x03001002: Unmapped access at 0x03001002/);
});

test('rejects a misaligned word access', () => {
  assert.throws(
    () => runM01(words(0x3780, 0x47c9, 0x2600, 0x9680)),
    /PC 0x03001006: Misaligned access at 0x00010001/,
  );
});

test('decodes alternate assembled operands and relative branches', () => {
  const image = words(0x3780, 0x47c9, 0x35ff, 0xb6a1, 0x9681, 0x24ff, 0x0402, 0xb680, 0x07ff);
  const result = runM01(image, { maxSteps: 10 });
  assert.equal(result.value, 511);
  assert.equal(result.pc, 0x0300100e);
});

test('rejects invalid instruction budgets', () => {
  for (const maxSteps of [-1, Infinity, 1.5]) {
    assert.throws(() => runM01(fixture, { maxSteps }), /non-negative safe integer/);
  }
  assert.deepEqual(runM01(fixture, { maxSteps: 0 }), {
    reason: 'budget',
    steps: 0,
    pc: 0x03001000,
    address: 0x00010000,
    value: 0,
  });
});

function runCli(args) {
  return spawnSync(process.execPath, [fileURLToPath(cliUrl), ...args], { encoding: 'utf8' });
}

test('CLI emits one JSON object for each fixture image', () => {
  for (const [url, expected] of [
    [fixtureUrl, fixtureResult],
    [variantUrl, runM01(variant)],
  ]) {
    const child = runCli([fileURLToPath(url)]);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, '');
    assert.deepEqual(JSON.parse(child.stdout), expected);
  }
});

test('CLI rejects missing arguments and missing images', () => {
  for (const args of [[], [`/tmp/m01-missing-${randomUUID()}.bin`]]) {
    const child = runCli(args);
    assert.notEqual(child.status, 0);
    assert.equal(child.stdout, '');
    assert.notEqual(child.stderr, '');
  }
});
