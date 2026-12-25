# QEMU-derived WebAssembly runtime provenance and license notice

This notice covers the M01b and M02 QEMU-derived JavaScript and WebAssembly assets packaged under `docs/runtime/`. It is provenance information, not legal advice.

## Pinned upstream sources

- upstream QEMU 11.1.50: `https://gitlab.com/qemu-project/qemu.git` at `022aa313628fd74154d21de13d7bd66db46c044e` (`022aa313`)
- csky-qemu overlay: `https://github.com/awkaplan/csky-qemu.git` at `74ec08fbc9f894fc43e766cdafc0d3483dbe54e5` (`74ec08f`)

The csky-qemu overlay supplies the C-SKY target integration layered over the pinned upstream QEMU tree.

## Build toolchain and dependencies

The builds followed QEMU 11.1.50's `tests/docker/dockerfiles/emsdk-wasm64-cross.docker` recipe using the anonymously read-only OCI image repository `registry.gitlab.com/qemu-project/qemu/qemu/emsdk-wasm64-cross`, resolved at digest:

```text
sha256:c7e05b4d0052cbc9e069add4ca01d80bab034c5d07ea1415e0522fcac6497812
```

Relevant pinned or recorded components are:

- Emscripten / emcc 5.0.2, revision `dc80f645ee70178c11666de0c3860d9e064d50e4`
- GLib 2.84.0
- zlib 1.3.2
- libffi 3.5.2
- dtc 1.6.0, revision `b6910bec11614980a21e46fbccc35934b671bd81`

## Simulator patches

The QEMU-derived runtime is built with these reviewable simulator patches from this repository:

- `engine/m01b/patches/0001-m01b-fixture-machine.patch`
- `engine/m01b/patches/0002-m01b-wasm-budget.patch`
- `engine/m02/patches/0001-m02-uv008-machine.patch`

## Licenses and source availability

QEMU as a whole is distributed under the GNU General Public License, version 2 (GPL-2.0). Individual QEMU components carry compatible per-file licenses, including LGPL-2.1 for applicable libraries and permissive licenses for selected files; consult the upstream `COPYING`, `LICENSE`, and per-file SPDX notices for exact terms. The csky-qemu overlay likewise documents per-file GPL/LGPL/all-permissive terms.

Corresponding source is available from this repository together with the exact pinned upstream source commits and patch files listed above. Recipients redistributing these QEMU-derived `.wasm` or JavaScript loader assets must preserve applicable notices and satisfy GPL-2.0/LGPL-2.1 source-code and copyleft obligations.

## Firmware exclusion

No proprietary radio firmware (`.bin`) or CPS/configuration files are included in, bundled with, uploaded by, or required to be distributed with this static site. Firmware selection is strictly a local browser file-picker operation performed by the user.
