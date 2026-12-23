#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
work="$root/build/m01b"
board="$root/engine/m01b"
. "$board/sources.lock"
overlay="$work/csky-qemu"
qemu="$work/qemu"

check_head() {
    if [ "$(git -C "$1" rev-parse --show-toplevel)" != "$1" ] ||
       [ "$(git -C "$1" rev-parse HEAD)" != "$2" ]; then
        echo "Wrong or missing pinned checkout: $1 (expected $2)" >&2
        exit 1
    fi
}

check_head "$overlay" "$CSKY_QEMU_COMMIT"
check_head "$qemu" "$QEMU_COMMIT"
if [ "$(cat "$overlay/QEMU_COMMIT")" != "$QEMU_COMMIT" ]; then
    echo "Overlay QEMU_COMMIT does not match sources.lock" >&2
    exit 1
fi

"$overlay/install.sh" "$qemu"

wasm_patch="$board/patches/0002-m01b-wasm-budget.patch"
if git -C "$qemu" apply --reverse --check "$wasm_patch" 2>/dev/null; then
    git -C "$qemu" apply --reverse "$wasm_patch"
fi

apply_patch_part() {
    patch=$1
    include=$2
    if git -C "$qemu" apply --reverse --check --include="$include" "$patch" 2>/dev/null; then
        return
    fi
    git -C "$qemu" apply --include="$include" "$patch"
}

patch="$board/patches/0001-m01b-fixture-machine.patch"
apply_patch_part "$patch" hw/csky/meson.build
apply_patch_part "$patch" hw/csky/m01b-fixture.c

patch="$wasm_patch"
apply_patch_part "$patch" hw/csky/m01b-fixture.c

python3 - "$board/board.json" "$qemu/hw/csky/m01b-board.h" <<'PY'
import json
import sys

source, destination = sys.argv[1:]
with open(source, encoding="utf-8") as stream:
    board = json.load(stream)

def macro_name(key):
    result = []
    for char in key:
        if char.isupper():
            result.append("_" + char)
        else:
            result.append(char.upper())
    return "".join(result)

lines = [
    "#ifndef M01B_BOARD_H",
    "#define M01B_BOARD_H",
]
for key in (
    "machine",
    "cpu",
    "imageAddress",
    "imageSize",
    "resetPc",
    "ramAddress",
    "ramSize",
    "observationAddress",
):
    value = board[key]
    if isinstance(value, str):
        rendered = json.dumps(value)
    elif isinstance(value, int):
        rendered = "%#x" % value
    else:
        raise TypeError(f"unsupported board value for {key}: {value!r}")
    lines.append(f"#define M01B_{macro_name(key)} {rendered}")
lines.append("#endif")
with open(destination, "w", encoding="utf-8") as stream:
    stream.write("\n".join(lines) + "\n")
PY
