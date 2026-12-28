# M01b source and build provenance

This notice describes the local experimental M01b replacement-engine inputs. It is provenance information, not legal advice. Native and Wasm build outputs are generated under ignored `build/` paths; packaged browser copies are tracked under `docs/runtime/`. See the [static distribution notice](../../docs/NOTICE.md).

## Pinned sources

- upstream QEMU: `https://gitlab.com/qemu-project/qemu.git` at `022aa313628fd74154d21de13d7bd66db46c044e` (version 11.1.50)
- csky-qemu overlay: `https://github.com/awkaplan/csky-qemu.git` at `74ec08fbc9f894fc43e766cdafc0d3483dbe54e5`
- qemu-wasm reference only: `https://github.com/ktock/qemu-wasm.git` at `0ef7b4e2814b231705d8371dd7997f5b72e70baf`

The ktock/qemu-wasm commit was used only as a reference point. The actual target is the pinned upstream QEMU wasm64/TCI configuration using QEMU's TCG interpreter; it is not the older experimental qemu-wasm wasm32 JIT port.

## Wasm toolchain and target dependencies actually used

The build followed QEMU 11.1.50's `tests/docker/dockerfiles/emsdk-wasm64-cross.docker` recipe using the anonymously read-only OCI image repository `registry.gitlab.com/qemu-project/qemu/qemu/emsdk-wasm64-cross`. The selected image was tag `latest`, resolved and pulled as digest:

```text
sha256:c7e05b4d0052cbc9e069add4ca01d80bab034c5d07ea1415e0522fcac6497812
```

The `staging-11-1` image inspected during bring-up contained Emscripten 4.0.10 and did not match the pinned recipe, so it was not used. The selected sysroot/toolchain contained:

- Emscripten / emcc 5.0.2, revision `dc80f645ee70178c11666de0c3860d9e064d50e4`
- GLib 2.84.0
- pixman 0.44.2 (prepared in the sysroot; disabled in the final minimal QEMU feature configuration)
- zlib 1.3.2
- libffi 3.5.2
- embedded Node v22.16.0 in the SDK; host verification used plain `/usr/bin/node` v20.19.2

QEMU's internal dtc wrap was used for FDT:

```text
https://gitlab.com/qemu-project/dtc.git
revision b6910bec11614980a21e46fbccc35934b671bd81
project version 1.6.0
```

The reproducible input is QEMU's pinned Docker recipe or an equivalent prepared target sysroot. The ignored local `build/m01b/wasm-toolchain/env.sh` merely records the environment used in this workspace; tracked build scripts neither create it nor download these dependencies.

## Local patches and changed files

The overlay is installed only into the dedicated ignored QEMU checkout. The overlay checkout itself is unmodified. M01b adds reviewable patches under `engine/m01b/patches/`:

- `0001-m01b-fixture-machine.patch`: extends `hw/csky/meson.build` and adds the fixture-only `hw/csky/m01b-fixture.c` machine. The generated ignored `hw/csky/m01b-board.h` is derived from `engine/m01b/board.json`.
- `0002-m01b-wasm-budget.patch`: adds the Emscripten-only controlled one-shot budget execution path to that fixture machine. It is guarded by `__EMSCRIPTEN__` and is not a general QEMU core or accelerator change.

No radio board, radio firmware, QEMU core execution engine, or upstream overlay file is modified. These patches are local experimental inputs and have not been submitted upstream.

## License and distribution caution

QEMU's `LICENSE` states that the QEMU emulator as a whole is released under GNU GPL version 2, while individual parts carry compatible per-file licenses; `COPYING` contains the GPL text. The csky-qemu overlay documents per-file GPL/LGPL/all-permissive terms in its own license file. The M01b machine source added by 0001 carries `GPL-2.0-or-later` in its SPDX line, matching its QEMU integration context.

The wasm output statically incorporates QEMU object code and target dependency libraries and is linked with Emscripten runtime support. Before any distribution of QEMU-derived `.wasm`, JavaScript loader, source, or a service using them, review the actual license texts and per-file SPDX notices for QEMU, the csky-qemu overlay, dtc, GLib, pixman, zlib, libffi, and Emscripten, including source-code delivery, notice preservation, and copyleft obligations. This notice does not itself satisfy or waive those requirements.
