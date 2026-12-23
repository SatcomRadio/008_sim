# 008_sim

Zastone UV008 / Vitai emulator

M01 is a deliberately small C-SKY CK803S fixture runner. It executes only a raw BIN image built for entry address `0x03001000`; it does not load ELF files or radio firmware, and no radio firmware is loaded or executed. The shared engine currently implements only the six demonstrated 16-bit instruction forms: `movi`, `lsli`, `st.w`, `ld.w`, `addi`, and `br`.

The source-built fixture writes an initial word to RAM at `0x00010000`, reads it back, adds 21, writes the sum, and then loops. The variant is built from the same source with a different initial word. RAM is zero-initialized, 4 KiB at `0x00010000`, and instructions execute until the caller-supplied budget is exhausted.

## Toolchain

Builds require the already downloaded Xuantie-800 V3.10.33 / GCC 6.3.0 `csky-elfabiv2` toolchain. The expected archive is `csky-elfabiv2-tools-x86_64-minilibc-20250328.tar.gz` with SHA-256 `ad5c8564ada7fbf77acb952448b03a394d7aafb56c945b2f8698d598076a69f9`. The build script does not download or install tools.

## Build, test, and CLI

Run these commands from this repository:

```sh
CSKY_BIN="$(realpath ../../.agents/temp/m01-csky/toolchain/bin)" sh scripts/build-m01.sh
node --test test/m01.test.mjs
node cli.mjs build/m01/fixture.bin
node cli.mjs build/m01/variant.bin
python3 -m http.server 8765 --bind 127.0.0.1
```

The ELF inspection emitted by the build must show a little-endian 32-bit C-SKY executable with entry `0x03001000` and an executable readable `LOAD` segment at that address. The raw BIN files are the runner inputs.

Expected CLI observations are JSON objects equivalent to:

```json
{"reason":"budget","steps":16,"pc":50335758,"address":65536,"value":261}
```

for `fixture.bin` (`0x00000105` at `0x00010000`) and the same shape with value `53` (`0x00000035`) for `variant.bin`.

The JavaScript interface is:

```js
runM01(rawImageUint8Array, { maxSteps: 16 })
```

It returns `{ reason, steps, pc, address, value }`, where `reason` is `'budget'` and the remaining fields are numbers. Change `maxSteps` to supply a different instruction budget.

## Firefox acceptance

Start the static server as above, then open this URL in Firefox on Linux:

```text
http://127.0.0.1:8765/web/
```

Select `build/m01/fixture.bin`, choose Run, and verify:

```text
0x00010000 = 0x00000105
Stop: budget after 16 steps
```

Repeat in the same page with `build/m01/variant.bin` and verify:

```text
0x00010000 = 0x00000035
Stop: budget after 16 steps
```

Reloading or rerunning starts from reset.
