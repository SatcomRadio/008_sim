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

Open `docs/index.html` through either hosting mode. Choose a local firmware image, select the engine, then use **Boot** and **Stop** as power controls. No firmware is bundled. Wasm keeps the image in the browser; Native sends it to the local loopback bridge.

The operator panel and replay workbench share one timeline. They stack below 840 CSS pixels. Hold any of the 18 matrix keys, PTT, SK1, SK2 or TOP with a pointer or focus it and hold Space or Enter. Releasing the key or losing focus ends the hold. Click-only assistive activation cannot sustain PTT; use keyboard pass-through. A PTT request does not establish firmware TX. Rotary steps and volume use ordinary buttons and a slider.

Use **Timeline** to select an event or scrub to a tick, and **Live** to return to the latest observations. The LCD reports frame hash and time, not a transcription of firmware pixels. **Firmware capture** shows validation results; **Legacy PTT preview** contains the separate modeled waterfall and audio lane. **Diagnostics** expands the raw metrics.

In static mode the Wasm engine runs entirely in the browser. In local development mode with a native M02 executable, the Native QEMU engine streams frames and accepts input through the loopback API. Resetting either engine boots the last locally selected image again.

### HR_C7000 register coverage

The simulator implements the documented GPIO bank interrupt registers (`INTEN`, `INTMASK`, `INTTYPE_LEVEL`, `INT_POLARITY`, `INTSTATUS`, `RAW_INTSTATUS`, `PORTA_EOI`, and `GPIO_INTR_BOTH_EDGE`) and delivers bank interrupt lines at PIC source bits 15, 14, and 17 for GPIOA/B/C. The debounce table entry is marked read-only while the surrounding documentation treats debounce as configurable; the board model exposes a writable enable and approximates the unspecified hardware sampling source with two consecutive virtual 1 ms samples. External-pin readback remains the raw board input. GPIO pin IRQ timing beyond this level/edge model is not implemented.

PWM channels 0–2 implement the documented `CFG`, `RPT`, `PER`, `FP`, and read-only `STATUS` registers. The default 24 MHz oscillator in §4.2.3 is represented by a fixed 24 MHz virtual-clock conversion, including continuous-mode boundary updates, one-shot cycle completion, software reset, and the analytical digital output bit. There is no PLL retiming, external trigger input, pin mux/wiring model, PWM IRQ/status latch at `0xff0`, per-edge callback, or host-wall-clock timing. See [Document 1](https://www.connectsystems.com/products/top/radios/CS120D/HR_C7000%20Document%201.pdf), Tables 4.12 and 4.6, and [Document 2](https://www.connectsystems.com/products/top/radios/CS120D/HR_C7000%20Document%202.pdf), Tables 20–23, §§5.7.3–5.7.5, Figures 46–49, and §5.8. These are synthetic peripheral semantics, not a stock-boot completeness claim.

The tracked synthetic guests `fixtures/m02/gpio-irq.S` and `fixtures/m02/pwm.S` exercise these behaviors in both Native and Wasm through `test/m02-peripherals.test.mjs`. Set `CSKY_TOOLCHAIN_BIN` to the C-SKY toolchain `bin` directory before running that test file; without it, the peripheral tests skip explicitly.

Document 1 (p. 11) and Document 2 (p. 89) both map `0x14150000` to SPI Master 3, dedicated to eFuse. Document 1 describes generic SPI registers; Document 2 gives instance-specific tables for SPI0–2, not SPI3. Neither specifies the fuse-side protocol or a device profile. An access to that address does not by itself establish an authentication requirement. SPI3 is unchanged.

## M04 deterministic scenarios, JSON CLI, and MCP

M04 adds an input-authoritative replay format and two machine-readable interfaces in addition to the browser UI. All three interfaces use the same `uv008-m02` observation stream:

```text
UV008_INPUT <tickMs> <seq> <keyMask> <buttonMask> <rotarySteps> <volume>
UV008_REG <tickMs> <seq> <NAME> <addr> <oldHex> <newHex>
UV008_FRAME <tickMs> <seq> <n> <pixels> <nonzero> <crc32hash>
```

### Firmware location requirement

No radio firmware is stored in this repository. Tests and examples expect the locally supplied `OpenDMR_UV008_v9.6.bin` outside the simulator repository, normally at:

```text
../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin
```

relative to `submodule/simulator/` (in the reference checkout used for development, `/home/dbaselga/git/SDLC-template/references/closed_opendmr/OpenDMR_UV008_v9.6.bin`). The expected SHA-256 is `dc8ecb2d8e7ab025214c73a5e9eaffcc9d12e29c3ea1f3066d59584b8baf864e`. Set `UV008_FIRMWARE_IMAGE=/path/to/OpenDMR_UV008_v9.6.bin` to override the test lookup. Do not copy the image into `submodule/simulator/`, `docs/`, or any checked-in fixture.

### `uv008.scenario.v1` format

A scenario is small JSON containing no firmware bytes:

```json
{
  "schemaVersion": "uv008.scenario.v1",
  "name": "example",
  "initialState": { "mode": "reset" },
  "seed": 0,
  "stopTickMs": 3400,
  "firmwareRef": {
    "expectedSha256": "dc8ecb2d8e7ab025214c73a5e9eaffcc9d12e29c3ea1f3066d59584b8baf864e"
  },
  "inputs": [
    { "tickMs": 3000, "seq": 0, "control": "MENU_OK", "pressed": true },
    { "tickMs": 3120, "seq": 1, "control": "MENU_OK", "pressed": false }
  ]
}
```

`inputs` are canonicalized by the integer pair `(tickMs, seq)`, which is also the deterministic tie-break for coincident inputs. Keypad and button events require explicit boolean `pressed`. `ROTARY_CW` and `ROTARY_CCW` use a positive integer detent `value` (default `1`), `VOLUME` uses integer `value` in `0..32`, and `POWER` uses boolean `pressed`. Known control names are the 18 keypad keys (`RIGHT`, `EXIT_BACK`, `KEY_3`, `KEY_6`, `KEY_9`, `HASH`, `UP`, `DOWN`, `KEY_2`, `KEY_5`, `KEY_8`, `KEY_0`, `LEFT`, `MENU_OK`, `KEY_1`, `KEY_4`, `KEY_7`, `STAR`), side buttons `PTT`, `SK1`, `SK2`, `TOP`, plus `POWER`, `ROTARY_CW`, `ROTARY_CCW`, and `VOLUME`.

The schema validator rejects unknown controls, negative/non-integer ticks, out-of-range volume values, oversized JSON, and long hex/base64/blob-like embedded binary strings. `fixtures/m04/menu-ok-scenario.json` and `fixtures/m04/rotary-scenario.json` are reference scenarios; they contain no display images or firmware bytes.

### JSON CLI

Run from this repository. `replay` defaults to `--speed normal --engine native --icount-shift 4`:

```sh
node cli.mjs uv008 replay \
  --image ../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin \
  --scenario fixtures/m04/menu-ok-scenario.json

node cli.mjs uv008 replay \
  --image ../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin \
  --scenario fixtures/m04/menu-ok-scenario.json \
  --speed accelerated --engine native --icount-shift 4
```

The command writes exactly one JSON object to stdout and writes diagnostics only to stderr. Usage and validation failures write no stdout and exit nonzero. The result schema is `uv008.replay-result.v1` with `engine`, `speed`, `icountShift`, `scenarioFile` (the resolved absolute scenario path, or `null` for an inline MCP scenario), `stopTickMs`, `exitedCleanly`, `finalFrameHash`, `frameHashes`, `registerTransitions`, and the full canonical `events` array. Register transitions have `{tickMs, seq, name, addr, oldHex, newHex}`. Framebuffer pixels are not serialized; `events` contains the input/register/frame metadata carried by the observation stream.

`inspect` runs the same deterministic replay internally at accelerated speed (which is bit-identical to normal speed when the shift is pinned) and folds the stream at one virtual tick:

```sh
node cli.mjs uv008 inspect \
  --image ../../references/closed_opendmr/OpenDMR_UV008_v9.6.bin \
  --scenario fixtures/m04/menu-ok-scenario.json \
  --at-tick 3050 --engine native --icount-shift 4
```

Its `uv008.inspect-result.v1` object contains `tickMs`, `frameHash`, `controls`, and `registers`. Control state includes masks, rotary position, volume, nested `keys`/`buttons` maps, and direct boolean aliases such as `controls.MENU_OK`. Register values are lowercase eight-digit hex strings folded from the newest transition at or before the tick, with external-pin ports baselined at `0xffffffff` and data/control registers at `0x00000000`.

The display-hash fields use a logical screen-update view. QEMU flushes framebuffer snapshots every 10 ms while the firmware is in the middle of drawing, so the raw `events` stream legitimately contains transitory partial-screen hashes. Contiguous flushes separated by no more than 100 ms are coalesced into one logical update; the update carries the final content hash and is considered to start at the first flush in that burst. `frameHashes` is the ordered first occurrence of those logical content hashes. For the MENU/OK fixture at icount shift 4 this is exactly:

```text
3b740900 -> e6614239 -> 861e13a1
```

These correspond to the startup notice, the post-MENU/OK screen, and the Quick Menu. The full uncoalesced flush sequence remains available in `events`.

One matrix-scanning subtlety is important for `inspect`: a pressed key pulls its column low only while the firmware drives the matching row. At icount shift 4 the low and high `GPIO2_EXT_PORTA` transitions are both observed inside the same integer millisecond, so folding the newest completed transition at tick 3050 yields idle-high `0xffffffff` even though `controls.MENU_OK` is `true`. The press evidence is the repeated transition sequence `0xffffffff -> 0xfffbffff -> 0xffffffff` near tick 3000, not a stable low register value at millisecond granularity.

### Stateful stdio MCP server

Start the zero-dependency server with:

```sh
node src/mcp.mjs
```

It speaks newline-delimited JSON-RPC 2.0: each request or response is one complete JSON object on one line, with no embedded unescaped newlines. stdout carries only protocol messages; logging is confined to stderr. The server implements `initialize` (echoing a compatible requested `protocolVersion`), `notifications/initialized`, `ping`, `tools/list`, and `tools/call`. Tool results use MCP content format, for example `{content:[{type:"text",text:"<JSON string>"}]}`. Sessions are keyed by random UUIDs, each live session owns at most one QEMU process at a time, and stdin close/SIGTERM/SIGINT cleanly destroy sessions and child processes.

Available tools:

| Tool | Purpose |
| --- | --- |
| `uv008_session_start` | `{imagePath, engine?, icountShift?}` boots a free-running paced machine and returns `{sessionId}`. |
| `uv008_set_control` | `{sessionId, control, value}` applies live state. Use booleans for keypad/buttons/`POWER` (call once to press and again with `false` to release), positive detent counts for rotary controls, and integer `0..32` for `VOLUME`. A completed replay exits its engine at the scenario stop tick, so if the machine is no longer running the session is transparently re-booted into live paced mode first and the response carries `restartedLive: true` (the fresh boot restarts from reset; the completed replay record stays available through `uv008_get_timeline`/`uv008_get_registers`). |
| `uv008_replay_scenario` | `{sessionId, scenario|scenarioPath, speed?}` terminates the live boot, runs a fresh deterministic replay to completion, stores the timeline in the session, and returns the replay summary without the full `events` array but with `eventCount` (`speed` defaults to `accelerated`). |
| `uv008_get_registers` | `{sessionId}` returns current/latest values, decoded register details, and recent transitions. |
| `uv008_get_timeline` | `{sessionId, sinceTickMs?}` returns canonical timeline events. |
| `uv008_session_stop` | `{sessionId}` terminates the machine and returns a summary. |

Example protocol lines (written to the server stdin, one per line) are:

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"example","version":"1.0"}}}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"uv008_session_start","arguments":{"imagePath":"/path/to/OpenDMR_UV008_v9.6.bin","engine":"native","icountShift":4}}}
```

### Determinism caveats and rotary/volume evidence

The canonical cross-interface icount shift is **4**. The icount shift is not observationally neutral: shift 0 and shift 4 can produce different event counts, so comparisons across native/Wasm or normal/accelerated runs are meaningful only when the shift is pinned. With shift 4, paced/normal and accelerated native runs produce byte-identical canonical event arrays, and native and in-process Wasm runs produce identical arrays. Wasm is much slower in wall-clock time (tens of seconds even for a short boot-to-MENU/OK replay), so automated tests use a shortened inline scenario for cross-engine equality.

The rotary encoder model drives quadrature bits 13/14 of `GPIO0_EXT_PORTA`. A clockwise detent produces the bit-level sequence `11 -> 10 -> 00 -> 01 -> 11` (`0xffffffff -> 0xffffdfff -> 0xffff9fff -> 0xffffbfff -> 0xffffffff`); counter-clockwise is mirrored. `VOLUME` changes are visible as input echoes, but `OpenDMR_UV008_v9.6` does not perform post-boot ADC channel-0 conversions, so `ADC_DATA_AB` not changing after volume input is known firmware behavior rather than a replay failure.

Run the M04 tests with:

```sh
UV008_FIRMWARE_IMAGE=/path/to/OpenDMR_UV008_v9.6.bin node --test test/m04-replay-cli-mcp.test.mjs
```

If the firmware image is absent, the hardware-dependent tests are skipped with an explicit message.

## M05 firmware validation status

The opt-in `uv008.scenario.v3` fixture checks the exact OpenDMR UV008 v9.6 image's calibration, transceiver control, and codec-to-FM routing. It uses synthetic calibration, not a real radio calibration. It scores deterministic 8 kHz PCM at the ideal modulation input against a fixed reference; it does not model or measure RF power, analog deviation, or microphone hardware.

```sh
node cli.mjs uv008 replay --image "$UV008_FIRMWARE_IMAGE" \
  --scenario fixtures/m05/fm-tx-tone.json --engine native --speed accelerated --icount-shift 4
```

At shift 4, native and Node Wasm FM TX replay matched at both speeds. The pinned FM RX and AM RX fixtures (`fixtures/m05/fm-rx-tone.json` and `fixtures/m05/am-rx-tone.json`) score separate ideal speaker routes with known tones, detuned controls, and altered input. These fixtures do not measure receiver sensitivity. In Firefox, select the local firmware file, load a firmware fixture, then click **Replay Scenario**. Fixture replay does not request microphone permission. Scrubbing shows fixture capture and, for FM TX, the firmware-observed center frequency; occupied bandwidth and power are not displayed. CLI `inspect` and MCP `uv008_get_timeline` expose the same tick-bounded validation separately from canonical input/register/frame events.

The M17 TX fixture checks actual modem dibits, CRC-valid link setup, stream sequencing, termination, and the Codec 2 pitch field. The M17 RX fixture starts with synthetic discriminator samples and checks the timed PCM produced by the firmware's prompt FIFO. Both deterministic M17 replays matched across native and Node Wasm at normal and accelerated speeds at shift 4. The shared runtime scores M17 TX framing and pitch. To also score decoded synthetic audio, save the M17 TX replay JSON and run `python3 scripts/check-m05-m17-tx-audio.py capture.json /path/to/pinned/OpenDMR` on Linux (Git, host C compiler, and `libcodec2.so.1.2` required). In Firefox, **Play captured M17 RX audio** plays the validated speaker-out PCM; it does not monitor the microphone.

For live FM in Firefox, select **Wasm (in-browser)**, check **Boot with live FM microphone port (Wasm)**, boot the pinned image, dismiss the startup screen and click **Enable mic**. Hold **PTT** to feed the same firmware-gated FM codec route as the fixture. Browser input stays volatile and local; it is not monitored or exported. The native browser microphone meter is preview-only.

The profile is disabled for ordinary replay. The legacy PTT preview and v2 scenarios are not firmware validation.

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
