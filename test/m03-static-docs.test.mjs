import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../docs/', import.meta.url));
const read = path => readFileSync(join(root, path), 'utf8');

function walk(directory = root) {
  return readdirSync(directory).flatMap(name => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

test('docs/index.html is the UV008 simulator entry point', () => {
  const html = read('index.html');
  for (const expected of [
    'id="lcd"', 'id="boot"', 'id="reset"', 'id="status"', 'id="metrics"',
    'id="image"', 'id="engine"', 'id="key-menu"', 'id="btn-ptt"',
    'id="tx-waterfall"', 'id="tx-audio-lane"', 'id="mic-enable"', 'id="tx-center"', 'id="tx-sensitivity"',
    'src="./coi-serviceworker.js"', 'src="./m02.mjs"', 'no real RF is emitted',
    'href="./m01.html"', 'href="./NOTICE.md"',
    '<link rel="stylesheet" href="./uv008-ui.css">',
  ]) {
    assert.ok(html.includes(expected), `missing ${expected}`);
  }
  assert.ok(html.indexOf('coi-serviceworker.js') < html.indexOf('m02.mjs'));
});

test('docs/m01.html is the M01/M01b fixture runner', () => {
  const html = read('m01.html');
  for (const expected of [
    'id="image"', 'id="engine"', 'id="run"', 'id="engine-status"', 'id="result"',
    '<option value="reference">Reference</option>', '<option value="wasm">Wasm</option>',
    'src="./coi-serviceworker.js"', 'src="./app.mjs"',
    'href="./index.html"', 'href="./NOTICE.md"',
  ]) {
    assert.ok(html.includes(expected), `missing ${expected}`);
  }
  assert.ok(html.indexOf('coi-serviceworker.js') < html.indexOf('app.mjs'));
});

test('docs/m02.html redirects cleanly to ./index.html', () => {
  const html = read('m02.html');
  assert.match(html, /<meta http-equiv="refresh" content="0; url=\.\/index\.html">/);
  assert.ok(html.includes('href="./index.html"'));
});

test('all static module, script, worker, and asset URL references resolve inside docs', () => {
  const patterns = [
    /<script[^>]+src=["']([^"']+)["']/g,
    /\bimport\s*(?:[^()]*?\s+from\s*)?["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bnew\s+Worker\s*\(\s*["']([^"']+)["']/g,
    /\bnew\s+Worker\s*\(\s*new\s+URL\s*\(\s*["']([^"']+)["']/g,
    /\bnew\s+URL\s*\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g,
  ];
  const docsRoot = resolve(root);
  const failures = [];
  const files = walk().filter(path => /\.(?:html|js|mjs|css)$/.test(path));
  assert.ok(files.length > 10, 'expected packaged docs runtime files');
  for (const path of files) {
    const text = readFileSync(path, 'utf8');
    const generated = path.endsWith(`${sep}qemu-system-cskyv2.js`);
    const styles = path.endsWith('.css')
      ? [/\burl\(\s*["']?([^"')\s]+)/gi, /@import\s+["']([^"']+)/gi]
      : [/<link\b(?=[^>]*\brel=["']stylesheet["'])[^>]*\bhref=["']([^"']+)/gi];
    for (const pattern of [...patterns, ...styles]) {
      for (const match of text.matchAll(pattern)) {
        const reference = match[1];
        if (styles.includes(pattern) && /^(?:\/|[a-z][\w+.-]*:)/i.test(reference)) {
          failures.push(`${path}: non-relative stylesheet dependency ${reference}`);
          continue;
        }
        if (generated && !reference.endsWith('qemu-system-cskyv2.js') && !reference.endsWith('qemu-system-cskyv2.wasm')) {
          continue;
        }
        if (/^\/(?:docs|engine|src|build)(?:\/|$)/.test(reference)) {
          failures.push(`${path}: forbidden root-absolute ${reference}`);
          continue;
        }
        if (/^(?:\/api\/|data:|blob:|https?:|node:|#)/.test(reference)) continue;
        const target = resolve(join(path, '..'), reference);
        if (!(target + sep).startsWith(docsRoot + sep) && target !== docsRoot) {
          failures.push(`${path}: escapes docs ${reference}`);
        } else if (!existsSync(target)) {
          failures.push(`${path}: unresolved ${reference}`);
        }
      }
    }
    if (!generated) {
      for (const [, reference] of text.matchAll(/["']([^"'\r\n]*\.\.\/[^"'\r\n]*)["']/g)) {
        const m02Adapter = ['bridge.mjs', 'worker.mjs'].some(name => path === join(root, 'runtime/m02', name));
        if (m02Adapter && reference === '../m04/fm-tx-validation.mjs') continue;
        if (!/^(?:data:|https?:)/.test(reference)) failures.push(`${path}: parent traversal ${reference}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('there are zero firmware .bin files anywhere under docs', () => {
  assert.deepEqual(walk().filter(path => path.endsWith('.bin')), []);
});

test('NOTICE.md and coi-serviceworker.js exist, are linked, and document provenance', () => {
  assert.ok(existsSync(join(root, 'NOTICE.md')));
  assert.ok(existsSync(join(root, 'coi-serviceworker.js')));
  assert.ok(read('index.html').includes('href="./NOTICE.md"'));
  assert.ok(read('m01.html').includes('href="./NOTICE.md"'));
  assert.ok(read('index.html').includes('src="./coi-serviceworker.js"'));
  assert.ok(read('m01.html').includes('src="./coi-serviceworker.js"'));
  const notice = read('NOTICE.md');
  for (const expected of [
    '74ec08f', '022aa313', 'Emscripten / emcc 5.0.2',
    'engine/m01b/patches/', 'engine/m02/patches/', 'GPL-2.0', 'LGPL-2.1',
    'No proprietary radio firmware',
  ]) {
    assert.ok(notice.includes(expected), `NOTICE missing ${expected}`);
  }
});
