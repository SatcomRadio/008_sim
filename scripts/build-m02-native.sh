#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
work="$root/build/m02"
qemu="$work/qemu"

host_deps="$root/build/m01b/deps"
if [ -d "$host_deps/root/usr/bin" ]; then
    PATH="$host_deps/root/usr/bin:$PATH"
    PKG_CONFIG="$host_deps/root/usr/bin/pkg-config"
    PKG_CONFIG_PATH="$host_deps/root/usr/lib/x86_64-linux-gnu/pkgconfig:$host_deps/root/usr/share/pkgconfig"
    PKG_CONFIG_SYSROOT_DIR="$host_deps/root"
    LIBRARY_PATH="$host_deps/root/usr/lib/x86_64-linux-gnu"
    LD_LIBRARY_PATH="$host_deps/root/usr/lib/x86_64-linux-gnu"
    export PATH PKG_CONFIG PKG_CONFIG_PATH PKG_CONFIG_SYSROOT_DIR LIBRARY_PATH LD_LIBRARY_PATH
fi
if [ -d "$host_deps/python-site" ]; then
    PYTHONPATH="$host_deps/python-site${PYTHONPATH+:$PYTHONPATH}"
    export PYTHONPATH
fi

sh "$root/scripts/prepare-m02-qemu.sh"

mkdir -p "$work/native"
cd "$work/native"
if [ ! -f build.ninja ]; then
    "$qemu/configure" --target-list=cskyv2-softmmu --disable-docs
fi
ninja qemu-system-cskyv2
./qemu-system-cskyv2 -cpu help
