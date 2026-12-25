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
    docs/NOTICE.md \
    docs/coi-serviceworker.js \
    docs/index.html \
    docs/m01.html \
    docs/m02.html \
    docs/app.mjs \
    docs/m02.mjs
do
    require_file "$file"
done

rm -rf docs/runtime
mkdir -p docs/runtime/m01 docs/runtime/m01b/wasm docs/runtime/m02/wasm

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

python3 - <<'PY'
from pathlib import Path

replacements = {
    Path('docs/runtime/m01b/bridge.mjs'): [
        ("../../build/m01b/wasm/qemu-system-cskyv2.js", "./wasm/qemu-system-cskyv2.js"),
    ],
    Path('docs/runtime/m01b/m01b.mjs'): [
        ("../engine/m01b/board.json", "./board.json"),
        ("../engine/m01b/worker.mjs", "./worker.mjs"),
    ],
    Path('docs/runtime/m02/worker.mjs'): [
        ("../../build/m02/wasm/qemu-system-cskyv2.js", "./wasm/qemu-system-cskyv2.js"),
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
        for match in re.finditer(r'["\']([^"\']*\.\./[^"\']*)["\']', text):
            ref = match.group(1)
            if not ref.startswith(('data:', 'http:', 'https:')):
                errors.append(f'{path}: parent traversal reference {ref}')
if errors:
    raise SystemExit('package-docs: invalid docs asset references:\n' + '\n'.join(errors))
print('package-docs: docs asset references validated')
PY

echo "package-docs: packaged docs/runtime successfully"
