#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
work="$root/build/m02"

sh "$root/scripts/prepare-m02-qemu.sh"

mkdir -p "$work/wasm"
cd "$work/wasm"
# Meson does not reliably re-read cross-file linker flags during an incremental
# reconfigure.  Reconfigure from scratch when an older build predates the
# EXIT_RUNTIME link setting required for deterministic replay shutdown.
if [ -f build.ninja ] && ! grep -q -- '-sEXIT_RUNTIME=1' build.ninja; then
    cd "$work"
    rm -rf "$work/wasm"
    mkdir -p "$work/wasm"
    cd "$work/wasm"
fi
if [ ! -f build.ninja ]; then
    emconfigure "$work/qemu/configure" --static --cpu=wasm64 --wasm64-32bit-address-limit \
        --target-list=cskyv2-softmmu --without-default-features --enable-system \
        --disable-tools --disable-docs --enable-tcg-interpreter --cross-prefix= \
        --enable-fdt=internal --disable-debug-info --disable-qom-cast-debug
fi
emmake ninja qemu-system-cskyv2.js
printf '%s\n' '{"type":"module"}' > package.json
