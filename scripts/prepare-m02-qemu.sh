#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
work="$root/build/m02"
board="$root/engine/m02"
m01b="$root/build/m01b"
. "$root/engine/m01b/sources.lock"
overlay="$m01b/csky-qemu"
qemu="$work/qemu"

check_head() {
    if [ "$(git -C "$1" rev-parse --show-toplevel)" != "$1" ] ||
       [ "$(git -C "$1" rev-parse HEAD)" != "$2" ]; then
        echo "Wrong or missing pinned checkout: $1 (expected $2)" >&2
        exit 1
    fi
}

check_head "$overlay" "$CSKY_QEMU_COMMIT"
if [ ! -d "$qemu/.git" ]; then
    check_head "$m01b/qemu" "$QEMU_COMMIT"
    mkdir -p "$work"
    git clone --quiet "$m01b/qemu" "$qemu"
fi
check_head "$qemu" "$QEMU_COMMIT"
if [ "$(cat "$overlay/QEMU_COMMIT")" != "$QEMU_COMMIT" ]; then
    echo "Overlay QEMU_COMMIT does not match sources.lock" >&2
    exit 1
fi

"$overlay/install.sh" "$qemu"

apply_patch_part() {
    patch=$1
    include=$2
    if git -C "$qemu" apply --reverse --check --include="$include" "$patch" 2>/dev/null; then
        return
    fi
    git -C "$qemu" apply --include="$include" "$patch"
}

patch="$board/patches/0001-m02-uv008-machine.patch"
apply_patch_part "$patch" hw/csky/meson.build
apply_patch_part "$patch" hw/csky/m02-uv008.c
