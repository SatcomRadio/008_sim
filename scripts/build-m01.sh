#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
: "${CSKY_BIN:?Set CSKY_BIN to the C-SKY toolchain bin directory}"
prefix="$CSKY_BIN/csky-elfabiv2-"

for tool in gcc objcopy readelf; do
    if [ ! -x "${prefix}${tool}" ]; then
        echo "Missing executable C-SKY tool: ${prefix}${tool}" >&2
        exit 1
    fi
done

src="$root/fixtures/m01"
out="$root/build/m01"
mkdir -p "$out"

build() {
    name=$1
    shift
    "${prefix}gcc" -mcpu=ck803sf -mhard-float -std=c99 -Os -ffreestanding -fno-stack-protector -ffunction-sections -nostdlib "$@" -T "$src/fixture.ld" -o "$out/$name.elf" "$src/fixture.c"
    "${prefix}readelf" -h -l -A "$out/$name.elf"
    "${prefix}objcopy" -O binary "$out/$name.elf" "$out/$name.bin"
}

build fixture
build variant -DINITIAL_WORD=0x20
