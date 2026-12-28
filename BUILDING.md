# Build and Deploy the UV008 Simulator

Run the commands from the simulator repository root (`submodule/simulator` in the metarepo). No npm install or firmware checkout is required to serve the checked-in browser bundle. To run the radio, supply a compatible raw UV008 image with the file picker; neither the source tree nor the website contains radio firmware.

| Goal | What to use |
| --- | --- |
| Run the browser simulator without compiling anything | Serve the checked-in `docs/` bundle |
| Run the UV008 source build or develop with real-time Native QEMU | Build M02 Native and start the loopback server |
| Connect an MCP client to the simulator | Register the local stdio server |
| Rebuild the WebAssembly engines and web package | Build both Wasm engines, then repackage `docs/` |

## Run the checked-in static site

With Python 3 installed:

```sh
python3 -m http.server 8767 --bind 127.0.0.1 --directory docs
```

Open `http://127.0.0.1:8767/` in a current Chromium or Firefox browser. Use **Wasm**, choose your compatible image, and click **Boot**. `m01.html` is the separate M01 fixture runner: it does not accept radio firmware. Opening `index.html` as a `file://` URL is not supported.

The Wasm engine uses threads and shared memory. The site service worker supplies COOP/COEP/CORP headers and reloads once if needed. Check `window.crossOriginIsolated` in the browser console if the engine cannot start; it must be `true`. Use HTTPS for non-loopback deployment and ensure service workers are enabled if the host does not send the required headers.

## Prepare the pinned engine sources

Only source builds need this step. You need Git, shell tools, Python 3 and access to GitHub and GitLab. In a fresh simulator checkout, run:

```sh
. ./engine/m01b/sources.lock
mkdir -p build/m01b
git clone "$CSKY_QEMU_URL" build/m01b/csky-qemu
git -C build/m01b/csky-qemu checkout --detach "$CSKY_QEMU_COMMIT"
git clone "$QEMU_URL" build/m01b/qemu
git -C build/m01b/qemu checkout --detach "$QEMU_COMMIT"
```

If the checkouts already exist, skip the clone commands and verify `git -C build/m01b/csky-qemu rev-parse HEAD` and `git -C build/m01b/qemu rev-parse HEAD` against `engine/m01b/sources.lock`. The build scripts verify the pins, install the overlay, and apply the simulator patches in the ignored build trees. M02 gets its own QEMU checkout under `build/m02/qemu`. Do not point the scripts at a QEMU tree that contains work you need to keep.

## Native QEMU (local only)

Use a Linux build environment with a host C toolchain and QEMU build dependencies. On Debian 13, install the following packages (or their equivalents on your distribution):

```sh
sudo apt install build-essential git python3 python3-venv ninja-build meson pkgconf \
    flex bison libglib2.0-dev libpixman-1-dev libfdt-dev libffi-dev zlib1g-dev
```

See the pinned QEMU tree's `docs/devel/build-environment.rst` for host-specific details. QEMU may fetch additional build dependencies during configuration. Native QEMU is documented here for Linux; on Windows use a Linux environment such as WSL2. The static site does not need these dependencies and is the portable option.

```sh
sh scripts/build-m02-native.sh
build/m02/native/qemu-system-cskyv2 -machine help
python3 scripts/serve-m01b.py --port 8765
```

The machine list should include `uv008-m02`. Open `http://127.0.0.1:8765/` and verify that **Native QEMU (real-time)** is available. If not, check `http://127.0.0.1:8765/api/m02/capabilities` for `{"native":true}` and confirm that `build/m02/native/qemu-system-cskyv2` is executable and runnable. The page falls back to Wasm when Native is unavailable. The loopback server sends cross-origin isolation headers and accepts the firmware image only for local Native execution. Do not expose it as a public service.

To build the separate M01b native fixture engine, run `sh scripts/build-m01b-native.sh`, then `python3 scripts/check-m01b-native.py` after building the [M01 fixture images](README.md#build-test-and-cli).

## Set up the MCP server

The simulator's MCP server is a local Node.js process using standard input and output (`stdio`). It is separate from the browser UI and the Python loopback server: it does not listen on a port and cannot be deployed with the static site. Use Node.js 20 or newer; no npm install is required. To boot firmware through MCP, build [M02 Native QEMU](#native-qemu-local-only) (you can skip starting the Python server), or [build the M02 Wasm engine](#rebuild-the-wasm-bundle) and select `wasm` when starting a session. Listing tools does not require either engine or a firmware image.

In your MCP client's server settings, add a **stdio** server with Node as the command and the absolute path to `src/mcp.mjs` as its argument. For clients that use an `mcpServers` JSON object:

```json
{
  "mcpServers": {
    "uv008-simulator": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/simulator/src/mcp.mjs"]
    }
  }
}
```

Replace the example paths (`command -v node` shows the Node path on Linux). Reload the client and verify that it lists `uv008_session_start`. To boot, call that tool with `imagePath` set to the absolute path of a compatible local UV008 `.bin`. The default engine is `native`; pass `"engine": "wasm"` to use a built Wasm engine. Use the returned `sessionId` in subsequent calls, and call `uv008_session_stop` when finished. See the [MCP tool reference](README.md#stateful-stdio-mcp-server) for controls, replay, and observations.

To check the MCP connection without a client or firmware, run this from the simulator root. Expect two JSON replies on stdout: the server identity and the list of tools. The ready message on stderr is normal.

```sh
node src/mcp.mjs <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke-test","version":"1.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
EOF
```

## Rebuild the Wasm bundle

Prepare the pinned sources first. Use Emscripten 5.0.2 and the wasm64 target sysroot from the pinned QEMU `tests/docker/dockerfiles/emsdk-wasm64-cross.docker` recipe, or an equivalent prepared environment. [Toolchain provenance](engine/m01b/NOTICE.md#wasm-toolchain-and-target-dependencies-actually-used) records the image digest and versions. A plain Emscripten SDK without the target GLib and related libraries is not sufficient. The scripts do not install the SDK or sysroot. Run from a shell in that prepared environment with `emcc`, `emconfigure`, `emmake`, Ninja and the target pkg-config paths available. Check `emcc --version` before building.

```sh
sh scripts/build-m01b-wasm.sh
sh scripts/build-m02-wasm.sh
bash scripts/package-docs.sh
node --test test/m03-static-docs.test.mjs
```

The two Wasm builds create `qemu-system-cskyv2.js` and `.wasm` under `build/m01b/wasm/` and `build/m02/wasm/`. The packaging script replaces the generated `docs/runtime/` directory, validates the packaged imports and fixtures, and rejects firmware `.bin` files under `docs/`. Use Bash and Python 3 for packaging; use Node.js 20 or newer for the smoke test. When only web assets change, reuse matching built Wasm artifacts and run packaging and the smoke test again.

## Deploy to static hosting

Publish only the contents of `docs/`, including `runtime/`, `coi-serviceworker.js`, and `NOTICE.md`. Keep the directory structure intact; JavaScript module and Wasm URLs are relative and work under a site subpath. For a GitHub Pages branch deployment, select the simulator branch and `/docs` as the source. Do not publish a firmware image, `build/`, or the local Native bridge. See [source and license notices](docs/NOTICE.md) before distributing a rebuilt bundle.

After deploying over HTTPS, open the published URL, check `window.crossOriginIsolated`, then boot a supported local image with **Wasm**. If the Wasm fetch fails, check that the host serves `.wasm` as `application/wasm` and `.mjs` as JavaScript, and that it returns the runtime files rather than an HTML fallback. Native QEMU is intentionally unavailable on a static host.
