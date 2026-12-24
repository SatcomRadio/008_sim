#!/usr/bin/env python3
import argparse
import functools
import http.server
from pathlib import Path
from urllib.parse import urlsplit

ASSETS = {
    '/docs/', '/docs/index.html', '/docs/app.mjs', '/src/m01.mjs', '/src/csky.mjs',
    '/src/m01b.mjs', '/engine/m01b/board.json', '/engine/m01b/bridge.mjs',
    '/engine/m01b/worker.mjs', '/build/m01b/wasm/qemu-system-cskyv2.js',
    '/build/m01b/wasm/qemu-system-cskyv2.wasm',
    '/build/m01b/wasm/qemu-system-cskyv2.worker.js',
    '/docs/m02.html', '/docs/m02.mjs', '/engine/m02/bridge.mjs',
    '/engine/m02/worker.mjs', '/build/m02/wasm/qemu-system-cskyv2.js',
    '/build/m02/wasm/qemu-system-cskyv2.wasm',
    '/build/m02/wasm/qemu-system-cskyv2.worker.js',
}

parser = argparse.ArgumentParser()
parser.add_argument('--port', type=int, default=8765)
args = parser.parse_args()
root = Path(__file__).resolve().parent.parent

class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.wasm': 'application/wasm',
    }

    def send_head(self):
        path = urlsplit(self.path).path
        if path == '/':
            self.send_response(302)
            self.send_header('Location', '/docs/index.html')
            self.end_headers()
            return None
        if path == '/docs/':
            path = '/docs/index.html'
            self.path = path
        if path not in ASSETS:
            self.send_error(404)
            return None
        return super().send_head()

    def end_headers(self):
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

class Server(http.server.ThreadingHTTPServer):
    allow_reuse_address = True

server = Server(
    ('127.0.0.1', args.port),
    functools.partial(Handler, directory=str(root)),
)
print(f'listening http://127.0.0.1:{args.port}/docs/ root={root}', flush=True)
server.serve_forever()
