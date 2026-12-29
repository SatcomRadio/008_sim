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

patch0001="$board/patches/0001-m02-uv008-machine.patch"
patch0002="$board/patches/0002-m04-deterministic-clock-and-observations.patch"
patch0003="$board/patches/0003-m05-flash-fixture-and-trx-control.patch"
patch0004="$board/patches/0004-hrc7000-config-registers.patch"
patch0005="$board/patches/0005-hrc7000-gpio-pwm.patch"
patch0006="$board/patches/0006-p02-native-fm-tx-profile.patch"
patch0007="$board/patches/0007-p03-native-fm-profile.patch"
apply_patch_part "$patch0001" hw/csky/meson.build
# Once a later board-C patch is present, 0001 can no longer be reverse-checked
# against the final m02-uv008.c contents.  Treat the newest reverse check as
# proof that the earlier file-specific parts are already in place as well.
if ! git -C "$qemu" apply --reverse --check --include=hw/csky/m02-uv008.c "$patch0007" 2>/dev/null; then
    if ! git -C "$qemu" apply --reverse --check --include=hw/csky/m02-uv008.c "$patch0005" 2>/dev/null; then
        if ! git -C "$qemu" apply --reverse --check --include=hw/csky/m02-uv008.c "$patch0004" 2>/dev/null; then
            if ! git -C "$qemu" apply --reverse --check --include=hw/csky/m02-uv008.c "$patch0003" 2>/dev/null; then
                if ! git -C "$qemu" apply --reverse --check --include=hw/csky/m02-uv008.c "$patch0002" 2>/dev/null; then
                    apply_patch_part "$patch0001" hw/csky/m02-uv008.c
                    apply_patch_part "$patch0002" hw/csky/m02-uv008.c
                fi
                apply_patch_part "$patch0003" hw/csky/m02-uv008.c
            fi
            apply_patch_part "$patch0004" hw/csky/m02-uv008.c
        fi
        apply_patch_part "$patch0005" hw/csky/m02-uv008.c
    fi
    apply_patch_part "$patch0006" hw/csky/m02-uv008.c
    apply_patch_part "$patch0007" hw/csky/m02-uv008.c
fi
apply_patch_part "$patch0002" accel/tcg/icount-common.c
apply_patch_part "$patch0002" configs/meson/emscripten.txt
