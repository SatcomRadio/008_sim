# 008_sim

Zastone UV008 / Vitai emulator experiments.

M01 is a deliberately small C-SKY CK803S fixture runner. It executes only raw BIN images built for entry address `0x03001000`; it does not load ELF files or radio firmware. The shared reference engine implements only the six demonstrated 16-bit instruction forms: `movi`, `lsli`, `st.w`, `ld.w`, `addi`, and `br`. M01b and M02 add QEMU-derived engines for fixture parity and UV008 hardware emulation.

No proprietary radio firmware (`.bin`) or CPS files are bundled in this repository or in the static `docs/` site.

## Execution and hosting modes

### 1. Self-contained static site in `docs/`

After packaging, `docs/` is a self-contained static website. `docs/index.html` always serves the latest UV008 simulator. `docs/m01.html` serves the M01/M01b fixture runner, and `docs/NOTICE.md` records source, license, patch, and toolchain provenance.

Package the checked-in JavaScript modules and verified Wasm artifacts with:

```sh
sh scripts/package-docs.sh
```

The packaging step is idempotent, copies runtime files under `docs/runtime/`, rewrites only the packaged copies so the Node.js CLI continues to use `build/`, validates that rewritten imports resolve inside `docs/`, and refuses to package or retain any `.bin` file.

Any static file host can serve the resulting directory. For example:

```sh
python3 -m http.server 8767 --bind 127.0.0.1 --directory docs
```

Then open `http://127.0.0.1:8767/`. The site also works from a subpath such as GitHub Pages' `/008_sim/` because application references are relative. The in-browser Wasm engine uses pthreads/shared memory and therefore needs cross-origin isolation. `docs/coi-serviceworker.js` installs a small service worker that adds COOP/COEP/CORP headers and reloads once. Browsers only permit service workers on HTTPS pages or loopback hosts such as `localhost` and `127.0.0.1`; plain HTTP on a non-loopback host cannot provide the required isolation.

The static UV008 page never uploads firmware. Use its file picker to select a local firmware image. Native acceleration is automatically disabled in static mode because there is no `/api/m02/*` service.

### 2. Local development server with optional Native QEMU

For local development and optional real-time Native QEMU acceleration, run:

```sh
python3 scripts/serve-m01b.py --port 8765
```

Open `http://127.0.0.1:8765/`; the server redirects to `/docs/index.html`. It sends `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, and `Cache-Control: no-store`; serves only the explicit `docs/` application files and approved `docs/runtime/**` assets; never serves `.bin` firmware files; and exposes loopback-only `/api/m02/*` endpoints when `build/m02/native/qemu-system-cskyv2` is executable. When available, **Native QEMU (real-time)** is enabled and selected automatically. Otherwise the page uses the in-browser Wasm engine.

The static Wasm mode works in current Firefox/Chromium-family browsers on Linux, macOS, and Windows when served with cross-origin isolation. Native QEMU is a local development convenience:

- **Linux:** use the native Linux build produced by `scripts/build-m02-native.sh` with the documented host dependencies.
- **macOS:** install the Xcode command-line tools and use Homebrew for QEMU build dependencies such as Ninja, pkg-config, GLib, pixman, libfdt, flex, and bison before adapting/running the native build in a Unix shell.
- **Windows:** use WSL2 (recommended) or an MSYS2 environment with the corresponding C toolchain and QEMU dependencies; the Native QEMU helper assumes Unix process and filesystem semantics.

## Toolchain

M01 fixture builds require the already downloaded Xuantie-800 V3.10.33 / GCC 6.3.0 `csky-elfabiv2` toolchain. The expected archive is `csky-elfabiv2-tools-x86_64-minilibc-20250328.tar.gz` with SHA-256 `ad5c8564ada7fbf77acb952448b03a394d7aafb56c945b2f8698d598076a69f9`. The build script does not download or install tools.

## Build, test, and CLI

Run these commands from this repository:

```sh
CSKY_BIN="$(realpath ../../.agents/temp/m01-csky/toolchain/bin)" sh scripts/build-m01.sh
/usr/bin/node --test test/m01.test.mjs test/m01b.test.mjs test/m03-static-docs.test.mjs
/usr/bin/node cli.mjs build/m01/fixture.bin
/usr/bin/node cli.mjs build/m01/variant.bin
/usr/bin/node cli.mjs --engine wasm build/m01/fixture.bin
/usr/bin/node cli.mjs --engine wasm build/m01/variant.bin
```

The ELF inspection emitted by the M01 build must show a little-endian 32-bit C-SKY executable with entry `0x03001000` and an executable readable `LOAD` segment at that address. The raw BIN files are runner inputs and are not served by the web application.

Expected CLI observations are JSON objects equivalent to:

```json
{"reason":"budget","steps":16,"pc":50335758,"address":65536,"value":261}
```

for `fixture.bin` (`0x00000105` at `0x00010000`) and the same shape with value `53` (`0x00000035`) for `variant.bin`.

The JavaScript interfaces are:

```js
import { runM01 } from './src/m01.mjs';
import { runM01b } from './src/m01b.mjs';

runM01(rawImageUint8Array, { maxSteps: 16 });
await runM01b(rawImageUint8Array, { maxSteps: 16 });
```

Both return `{ reason, steps, pc, address, value }`; `runM01b` is asynchronous and rejects explicitly on initialization, validation, execution, or timeout failures. There is no fallback to the reference engine when Wasm is selected.

## M01/M01b browser fixture runner

Open `docs/m01.html` through either hosting mode. With **Reference** selected (the default), choose `build/m01/fixture.bin` and verify:

```text
0x00010000 = 0x00000105
Stop: budget after 16 steps
```

Then select **Wasm**, choose the same file, and verify:

```text
Engine: Wasm
0x00010000 = 0x00000105
Stop: budget after 16 steps
PC: 0x0300100e
```

Repeating with `build/m01/variant.bin` gives `0x00000035` with the same PC and step count. Fixture bytes are read only by the browser file picker.

## M02 UV008 simulator

Open `docs/index.html` through either hosting mode. Select the firmware image locally; no firmware file is bundled with or uploaded by the page. The UI models the 18-key UV008 matrix plus PTT, SK1, SK2, and TOP side buttons. The rotary/volume knob is not yet modeled.

In static mode the Wasm engine runs entirely in the browser. In local development mode with a native M02 executable, the Native QEMU engine streams frames and accepts input through the loopback API. Resetting either engine boots the last locally selected image again.

## QEMU source builds and provenance

M01b/M02 QEMU source inputs are pinned in `engine/m01b/sources.lock` and prepared in ignored `build/` directories. The checkout preparation scripts verify pinned csky-qemu and upstream QEMU commits, install the overlay, apply reviewable patches, and generate board headers. They do not install toolchains.

Relevant build commands are:

```sh
sh scripts/build-m01b-native.sh
python3 scripts/check-m01b-native.py
sh scripts/build-m01b-wasm.sh
sh scripts/build-m02-native.sh
sh scripts/build-m02-wasm.sh
```

Native builds require the QEMU host dependencies described by the csky-qemu overlay. Wasm builds require a prepared Emscripten SDK and wasm target sysroot matching QEMU's pinned `emsdk-wasm64-cross` recipe. The ignored local convenience environment files under `build/` record workspace-specific paths and are not tracked inputs.

See `docs/NOTICE.md` and `engine/m01b/NOTICE.md` for exact pinned commits, toolchain components, patches, GPL/LGPL provenance, and distribution obligations.
