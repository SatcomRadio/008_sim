#!/usr/bin/env bash
set -eu

cd "$(dirname "$0")/.."

require_file() {
    if [ ! -f "$1" ]; then
        echo "package-docs: missing required file: $1" >&2
        exit 1
    fi
}

for file in \
    src/csky.mjs \
    src/m01.mjs \
    engine/m01b/board.json \
    engine/m01b/bridge.mjs \
    engine/m01b/worker.mjs \
    src/m01b.mjs \
    build/m01b/wasm/qemu-system-cskyv2.js \
    build/m01b/wasm/qemu-system-cskyv2.wasm \
    engine/m02/bridge.mjs \
    engine/m02/worker.mjs \
    build/m02/wasm/qemu-system-cskyv2.js \
    build/m02/wasm/qemu-system-cskyv2.wasm \
    src/scenario.mjs \
    src/session.mjs \
    src/tx-model.mjs \
    src/tx-audio.mjs \
    src/fm-tx-validation.mjs \
    src/m17-rx-validation.mjs \
    src/m17-tx-validation.mjs \
    fixtures/m04/menu-ok-scenario.json \
    fixtures/m04/rotary-scenario.json \
    fixtures/m05/tx-ptt-scenario.json \
    fixtures/m05/fm-tx-tone.json \
    fixtures/m05/fm-rx-tone.json \
    fixtures/m05/am-rx-tone.json \
    fixtures/m05/m17-rx-tone.json \
    fixtures/m05/m17-tx-tone.json \
    docs/NOTICE.md \
    docs/coi-serviceworker.js \
    docs/index.html \
    docs/uv008-ui.css \
    docs/m01.html \
    docs/m02.html \
    docs/app.mjs \
    docs/m02.mjs \
    docs/mic-input.mjs \
    docs/mic-worklet.js
do
    require_file "$file"
done

if ! LC_ALL=C grep -aFq 'UV008_LIVE_MIC ' build/m02/wasm/qemu-system-cskyv2.wasm; then
    echo 'package-docs: M02 Wasm lacks the live microphone board port; rebuild with scripts/build-m02-wasm.sh' >&2
    exit 1
fi

rm -rf docs/runtime
mkdir -p docs/runtime/m01 docs/runtime/m01b/wasm docs/runtime/m02/wasm docs/runtime/m04

cp src/csky.mjs docs/runtime/m01/csky.mjs
cp src/m01.mjs docs/runtime/m01/m01.mjs
cp engine/m01b/board.json docs/runtime/m01b/board.json
cp engine/m01b/bridge.mjs docs/runtime/m01b/bridge.mjs
cp engine/m01b/worker.mjs docs/runtime/m01b/worker.mjs
cp src/m01b.mjs docs/runtime/m01b/m01b.mjs
cp build/m01b/wasm/qemu-system-cskyv2.js docs/runtime/m01b/wasm/qemu-system-cskyv2.js
cp build/m01b/wasm/qemu-system-cskyv2.wasm docs/runtime/m01b/wasm/qemu-system-cskyv2.wasm
cp engine/m02/bridge.mjs docs/runtime/m02/bridge.mjs
cp engine/m02/worker.mjs docs/runtime/m02/worker.mjs
cp build/m02/wasm/qemu-system-cskyv2.js docs/runtime/m02/wasm/qemu-system-cskyv2.js
cp build/m02/wasm/qemu-system-cskyv2.wasm docs/runtime/m02/wasm/qemu-system-cskyv2.wasm
cp src/scenario.mjs docs/runtime/m04/scenario.mjs
cp src/session.mjs docs/runtime/m04/session.mjs
cp src/tx-model.mjs docs/runtime/m04/tx-model.mjs
cp src/tx-audio.mjs docs/runtime/m04/tx-audio.mjs
cp src/fm-tx-validation.mjs docs/runtime/m04/fm-tx-validation.mjs
cp src/m17-rx-validation.mjs docs/runtime/m04/m17-rx-validation.mjs
cp src/m17-tx-validation.mjs docs/runtime/m04/m17-tx-validation.mjs
cp fixtures/m04/menu-ok-scenario.json docs/runtime/m04/menu-ok-scenario.json
cp fixtures/m04/rotary-scenario.json docs/runtime/m04/rotary-scenario.json
cp fixtures/m05/tx-ptt-scenario.json docs/runtime/m04/tx-ptt-scenario.json
cp fixtures/m05/fm-tx-tone.json docs/runtime/m04/fm-tx-tone.json
cp fixtures/m05/fm-rx-tone.json docs/runtime/m04/fm-rx-tone.json
cp fixtures/m05/am-rx-tone.json docs/runtime/m04/am-rx-tone.json
cp fixtures/m05/m17-rx-tone.json docs/runtime/m04/m17-rx-tone.json
cp fixtures/m05/m17-tx-tone.json docs/runtime/m04/m17-tx-tone.json

python3 - <<'PY'
import json
import re
from pathlib import Path

replacements = {
    Path('docs/runtime/m01b/bridge.mjs'): [
        ("../../build/m01b/wasm/qemu-system-cskyv2.js", "./wasm/qemu-system-cskyv2.js"),
    ],
    Path('docs/runtime/m01b/m01b.mjs'): [
        ("../engine/m01b/board.json", "./board.json"),
        ("../engine/m01b/worker.mjs", "./worker.mjs"),
    ],
    Path('docs/runtime/m02/bridge.mjs'): [
        ("../../src/fm-tx-validation.mjs", "../m04/fm-tx-validation.mjs"),
    ],
    Path('docs/runtime/m02/worker.mjs'): [
        ("../../build/m02/wasm/qemu-system-cskyv2.js", "./wasm/qemu-system-cskyv2.js"),
        ("../../src/fm-tx-validation.mjs", "../m04/fm-tx-validation.mjs"),
    ],
}
for path, edits in replacements.items():
    text = path.read_text()
    for old, new in edits:
        if old not in text:
            raise SystemExit(f'package-docs: expected rewrite source missing in {path}: {old}')
        text = text.replace(old, new)
    path.write_text(text)

for path in replacements:
    text = path.read_text()
    if '/build/' in text or '../engine/' in text:
        raise SystemExit(f'package-docs: rewrite did not apply cleanly in {path}')

# The shared M04 modules are copied as a sibling pair, so their existing
# same-directory import is already the packaged form. Verify that no source
# tree, bare-package, or parent-relative import slipped through instead.
m04_errors = []
import_patterns = [
    re.compile(r'\bimport\s*(?:[^()]*?\s+from\s*)?["\']([^"\']+)["\']'),
    re.compile(r'\bimport\s*\(\s*["\']([^"\']+)["\']\s*\)'),
]
for path in sorted(Path('docs/runtime/m04').glob('*.mjs')):
    text = path.read_text()
    for pattern in import_patterns:
        for match in pattern.finditer(text):
            ref = match.group(1)
            if not ref.startswith('./'):
                m04_errors.append(f'{path}: external or non-packaged import {ref}')
                continue
            target = (path.parent / ref).resolve()
            if target.parent != path.parent.resolve() or not target.is_file():
                m04_errors.append(f'{path}: import escapes docs/runtime/m04 or is missing: {ref}')
if m04_errors:
    raise SystemExit('package-docs: invalid m04 module imports:\n' + '\n'.join(m04_errors))

fixture_schemas = {
    'menu-ok-scenario.json': 'uv008.scenario.v1',
    'rotary-scenario.json': 'uv008.scenario.v1',
    'tx-ptt-scenario.json': 'uv008.scenario.v2',
    'fm-tx-tone.json': 'uv008.scenario.v3',
    'fm-rx-tone.json': 'uv008.scenario.v3',
    'am-rx-tone.json': 'uv008.scenario.v3',
    'm17-rx-tone.json': 'uv008.scenario.v3',
    'm17-tx-tone.json': 'uv008.scenario.v3',
}
for fixture, schema in fixture_schemas.items():
    path = Path('docs/runtime/m04') / fixture
    data = json.loads(path.read_text())
    if data.get('schemaVersion') != schema:
        raise SystemExit(f'package-docs: invalid scenario schema in {path}')

bins = [str(path) for path in Path('docs').rglob('*.bin')]
if bins:
    raise SystemExit('package-docs: .bin files are forbidden in docs/: ' + ', '.join(bins))
PY

python3 - <<'PY'
import re
from pathlib import Path

root = Path('docs').resolve()
patterns = [
    re.compile(r'<script[^>]+src=["\']([^"\']+)["\']'),
    re.compile(r'\bimport\s*(?:[^()]*?\s+from\s*)?["\']([^"\']+)["\']'),
    re.compile(r'\bimport\s*\(\s*["\']([^"\']+)["\']\s*\)'),
    re.compile(r'\bnew\s+Worker\s*\(\s*["\']([^"\']+)["\']'),
    re.compile(r'\bnew\s+Worker\s*\(\s*new\s+URL\s*\(\s*["\']([^"\']+)["\']'),
    re.compile(r'\bnew\s+URL\s*\(\s*["\']([^"\']+)["\']\s*,\s*import\.meta\.url\s*\)'),
]
errors = []
fm_validation_parent_import_files = {
    (root / 'runtime/m02/bridge.mjs').resolve(),
    (root / 'runtime/m02/worker.mjs').resolve(),
}
for path in sorted(root.rglob('*')):
    if path.suffix not in {'.html', '.js', '.mjs'} or not path.is_file():
        continue
    text = path.read_text(errors='ignore')
    generated = path.name == 'qemu-system-cskyv2.js'
    for pattern in patterns:
        for match in pattern.finditer(text):
            ref = match.group(1)
            if generated and ref not in {'qemu-system-cskyv2.js', 'qemu-system-cskyv2.wasm', './qemu-system-cskyv2.js', './qemu-system-cskyv2.wasm'}:
                continue
            if re.match(r'^/(docs|engine|src|build)(?:/|$)', ref):
                errors.append(f'{path}: forbidden root-absolute reference {ref}')
                continue
            if ref.startswith(('/api/', 'data:', 'blob:', 'http:', 'https:', 'node:', '#')):
                continue
            target = (path.parent / ref).resolve()
            try:
                target.relative_to(root)
            except ValueError:
                errors.append(f'{path}: reference escapes docs/: {ref}')
                continue
            if not target.exists():
                errors.append(f'{path}: unresolved reference {ref}')
    if '../' in text and not generated:
        for match in re.finditer(r'["\']([^"\'\r\n]*\.\./[^"\'\r\n]*)["\']', text):
            ref = match.group(1)
            if not ref.startswith(('data:', 'http:', 'https:')):
                if ref == '../m04/fm-tx-validation.mjs' and path.resolve() in fm_validation_parent_import_files:
                    continue
                errors.append(f'{path}: parent traversal reference {ref}')
if errors:
    raise SystemExit('package-docs: invalid docs asset references:\n' + '\n'.join(errors))
print('package-docs: docs asset references validated')
PY

echo "package-docs: packaged docs/runtime successfully"
