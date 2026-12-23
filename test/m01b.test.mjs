import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import board from '../engine/m01b/board.json' with { type: 'json' };
import { runM01 } from '../src/m01.mjs';
import { runM01b } from '../src/m01b.mjs';

const fixtureUrl = new URL('../build/m01/fixture.bin', import.meta.url);
const variantUrl = new URL('../build/m01/variant.bin', import.meta.url);
const cliUrl = new URL('../cli.mjs', import.meta.url);
const fixture = readFileSync(fixtureUrl);
const variant = readFileSync(variantUrl);
const cases = [
  ['fixture', fixture, fixtureUrl, 16, 0x0300100e, 0x105],
  ['fixture', fixture, fixtureUrl, 0, 0x03001000, 0],
  ['fixture', fixture, fixtureUrl, 3, 0x03001006, 0],
  ['variant', variant, variantUrl, 16, 0x0300100e, 0x35],
  ['variant', variant, variantUrl, 0, 0x03001000, 0],
];

for (const [name, image, , maxSteps, pc, value] of cases) {
  test(`Wasm parity for ${name} at budget ${maxSteps}`, async () => {
    const expected = {
      reason: 'budget',
      steps: maxSteps,
      pc,
      address: 0x00010000,
      value,
    };
    assert.deepEqual(runM01(image, { maxSteps }), expected);
    assert.deepEqual(await runM01b(image, { maxSteps }), expected);
  });
}

test('rejects invalid Wasm instruction budgets before execution', async () => {
  for (const maxSteps of [-1, 1.5, 2 ** 32]) {
    await assert.rejects(
      runM01b(fixture, { maxSteps }),
      /unsigned 32-bit instruction budget/,
    );
  }
});

test('rejects invalid Wasm images before execution', async () => {
  for (const image of [
    new Uint8Array(),
    new Uint8Array(1),
    new Uint8Array(board.imageSize + 2),
  ]) {
    await assert.rejects(
      runM01b(image),
      /non-empty, even-length raw image/,
    );
  }
});

test('Wasm CLI emits exact JSON for each 16-budget fixture image', () => {
  for (const [url, image] of [[fixtureUrl, fixture], [variantUrl, variant]]) {
    const expected = runM01(image);
    const child = spawnSync(
      process.execPath,
      [fileURLToPath(cliUrl), '--engine', 'wasm', fileURLToPath(url)],
      { encoding: 'utf8' },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, '');
    assert.deepEqual(JSON.parse(child.stdout), expected);
  }
});

test('Wasm CLI fails explicitly when engine assets are unavailable', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'm01b-missing-assets-'));
  try {
    cpSync(fileURLToPath(cliUrl), join(temporary, 'cli.mjs'));
    cpSync(fileURLToPath(new URL('../src/', import.meta.url)), join(temporary, 'src'), { recursive: true });
    cpSync(fileURLToPath(new URL('../engine/m01b/', import.meta.url)), join(temporary, 'engine/m01b'), { recursive: true });
    const child = spawnSync(
      process.execPath,
      [join(temporary, 'cli.mjs'), '--engine', 'wasm', fileURLToPath(fixtureUrl)],
      { encoding: 'utf8' },
    );
    assert.equal(child.status, 1);
    assert.equal(child.stdout, '');
    assert.match(child.stderr, /Wasm engine assets unavailable/);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
