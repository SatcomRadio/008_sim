#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
work="$root/build/m02"

sh "$root/scripts/prepare-m02-qemu.sh"

mkdir -p "$work/wasm"
cd "$work/wasm"
if [ ! -f build.ninja ]; then
    emconfigure "$work/qemu/configure" --static --cpu=wasm64 --wasm64-32bit-address-limit \
        --target-list=cskyv2-softmmu --without-default-features --enable-system \
        --disable-tools --disable-docs --enable-tcg-interpreter --cross-prefix= \
        --enable-fdt=internal --disable-debug-info --disable-qom-cast-debug
fi
emmake ninja qemu-system-cskyv2.js
printf '%s\n' '{"type":"module"}' > package.json
