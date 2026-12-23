#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
work="$root/build/m01b"

sh "$root/scripts/prepare-m01b-qemu.sh"

mkdir -p "$work/wasm"
cd "$work/wasm"
if [ ! -f build.ninja ]; then
    emconfigure "$work/qemu/configure" --static --cpu=wasm64 --wasm64-32bit-address-limit \
        --target-list=cskyv2-softmmu --without-default-features --enable-system \
        --disable-tools --disable-docs --enable-tcg-interpreter --cross-prefix= \
        --enable-fdt=internal
fi
emmake ninja qemu-system-cskyv2.js
printf '%s\n' '{"type":"module"}' > package.json
