#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
work="$root/build/m01b"
qemu="$work/qemu"

sh "$root/scripts/prepare-m01b-qemu.sh"

mkdir -p "$work/native"
cd "$work/native"
if [ ! -f build.ninja ]; then
    "$qemu/configure" --target-list=cskyv2-softmmu --disable-docs
fi
ninja qemu-system-cskyv2
./qemu-system-cskyv2 -cpu help
