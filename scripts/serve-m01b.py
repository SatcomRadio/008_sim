#!/usr/bin/env python3
import argparse
import atexit
import base64
import functools
import http.server
import json
import os
import queue
import shutil
import signal
import subprocess
import tempfile
import threading
from pathlib import Path
from urllib.parse import unquote, urlsplit

STATIC_ASSETS = {
    '/docs/', '/docs/index.html', '/docs/m01.html', '/docs/m02.html',
    '/docs/m02.mjs', '/docs/app.mjs', '/docs/coi-serviceworker.js', '/docs/NOTICE.md',
}
RUNTIME_EXTENSIONS = {'.mjs', '.js', '.wasm', '.json'}

parser = argparse.ArgumentParser()
parser.add_argument('--port', type=int, default=8765)
args = parser.parse_args()
root = Path(__file__).resolve().parent.parent
MAX_FIRMWARE_BYTES = 8 * 1024 * 1024
FRAME_BYTES = 160 * 128 * 2


class NativeUv008Manager:
    def __init__(self, simulator_root):
        self.root = simulator_root
        self.binary = simulator_root / 'build/m02/native/qemu-system-cskyv2'
        self.lock = threading.RLock()
        self.operation_lock = threading.Lock()
        self.child = None
        self.tmpdir = None
        self.latest_frame = None
        self.subscribers = []

    def available(self):
        return os.access(self.binary, os.X_OK)

    def _broadcast(self, event, payload):
        message = {'event': event, 'payload': payload}
        with self.lock:
            subscribers = list(self.subscribers)
        for subscriber in subscribers:
            try:
                subscriber.put_nowait(message)
            except queue.Full:
                pass

    def _set_latest_frame(self, frame):
        with self.lock:
            self.latest_frame = frame
        self._broadcast('frame', frame)

    def _stdout_reader(self, child, fb_path):
        try:
            for raw in child.stdout:
                line = raw.decode('utf-8', 'replace').strip()
                parts = line.split()
                if len(parts) == 4 and parts[0] == 'UV008_FRAME':
                    try:
                        seq, pixels, nonzero = (int(parts[1]), int(parts[2]), int(parts[3]))
                        data = fb_path.read_bytes()
                    except (OSError, ValueError):
                        continue
                    if len(data) != FRAME_BYTES:
                        self._broadcast('error', {
                            'message': f'incomplete framebuffer frame {seq}: {len(data)} bytes',
                        })
                        continue
                    self._set_latest_frame({
                        'seq': seq,
                        'pixels': pixels,
                        'nonzero': nonzero,
                        'rgb565': base64.b64encode(data).decode('ascii'),
                    })
        finally:
            if child.poll() is not None:
                self._broadcast('status', {'message': f'native QEMU exited ({child.returncode})'})

    def _stderr_reader(self, child):
        for raw in child.stderr:
            line = raw.decode('utf-8', 'replace').strip()
            if line:
                self._broadcast('error', {'message': line})

    def boot(self, firmware):
        if not firmware:
            raise ValueError('firmware image is empty')
        if len(firmware) > MAX_FIRMWARE_BYTES:
            raise ValueError('firmware image exceeds 8 MiB')
        if not self.available():
            raise RuntimeError('native M02 QEMU executable is not available')
        with self.operation_lock:
            self._stop_impl(broadcast=False)
            tmpdir = Path(tempfile.mkdtemp(prefix='uv008-m02-'))
            try:
                image_path = tmpdir / 'uv008.bin'
                input_path = tmpdir / 'input'
                fb_path = tmpdir / 'fb.bin'
                image_path.write_bytes(firmware)
                input_path.write_text('0 0\n')
                env = os.environ.copy()
                env['UV008_INPUT_PATH'] = str(input_path)
                env['UV008_FB_BIN_PATH'] = str(fb_path)
                child = subprocess.Popen([
                    str(self.binary), '-M', 'uv008-m02', '-nodefaults', '-display', 'none',
                    '-monitor', 'none', '-serial', 'none', '-kernel', str(image_path),
                ], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                   env=env, cwd=str(tmpdir), start_new_session=True)
            except Exception:
                shutil.rmtree(tmpdir, ignore_errors=True)
                raise
            with self.lock:
                self.child = child
                self.tmpdir = tmpdir
                self.latest_frame = None
            threading.Thread(target=self._stdout_reader, args=(child, fb_path), daemon=True).start()
            threading.Thread(target=self._stderr_reader, args=(child,), daemon=True).start()
            self._broadcast('status', {'message': 'native QEMU booting'})

    def write_input(self, key_mask, button_mask):
        key_mask = int(key_mask) & 0xffffffff
        button_mask = int(button_mask) & 0xffffffff
        with self.lock:
            tmpdir = self.tmpdir
            child = self.child
        if tmpdir is None or child is None or child.poll() is not None:
            raise RuntimeError('native M02 QEMU is not running')
        input_path = tmpdir / 'input'
        tmp_path = tmpdir / 'input.tmp'
        tmp_path.write_text(f'{key_mask} {button_mask}\n')
        os.replace(tmp_path, input_path)

    def subscribe(self):
        subscriber = queue.Queue()
        with self.lock:
            self.subscribers.append(subscriber)
            latest = self.latest_frame
        return subscriber, latest

    def unsubscribe(self, subscriber):
        with self.lock:
            try:
                self.subscribers.remove(subscriber)
            except ValueError:
                pass

    def _stop_impl(self, broadcast=True):
        with self.lock:
            child = self.child
            tmpdir = self.tmpdir
            self.child = None
            self.tmpdir = None
            self.latest_frame = None
        if child is not None:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=2)
            else:
                child.wait(timeout=2)
        if tmpdir is not None:
            shutil.rmtree(tmpdir, ignore_errors=True)
        if broadcast and child is not None:
            self._broadcast('status', {'message': 'native QEMU stopped'})

    def stop(self, broadcast=True):
        with self.operation_lock:
            self._stop_impl(broadcast=broadcast)


manager = NativeUv008Manager(root)


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.wasm': 'application/wasm',
        '.md': 'text/markdown; charset=utf-8',
    }

    def send_json(self, payload, status=200):
        body = json.dumps(payload, separators=(',', ':')).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/api/m02/capabilities':
            self.send_json({'native': manager.available()})
            return
        if path == '/api/m02/events':
            self.send_events()
            return
        super().do_GET()

    def do_POST(self):
        path = urlsplit(self.path).path
        try:
            if path == '/api/m02/boot':
                length_raw = self.headers.get('Content-Length')
                if length_raw is None:
                    self.send_json({'ok': False, 'error': 'missing Content-Length'}, 411)
                    return
                try:
                    length = int(length_raw)
                except ValueError:
                    self.send_json({'ok': False, 'error': 'invalid Content-Length'}, 400)
                    return
                if length <= 0:
                    self.send_json({'ok': False, 'error': 'firmware image is empty'}, 400)
                    return
                if length > MAX_FIRMWARE_BYTES:
                    self.send_json({'ok': False, 'error': 'firmware image exceeds 8 MiB'}, 413)
                    return
                firmware = self.rfile.read(length)
                if len(firmware) != length:
                    self.send_json({'ok': False, 'error': 'truncated firmware body'}, 400)
                    return
                manager.boot(firmware)
                self.send_json({'ok': True})
                return
            if path == '/api/m02/input':
                length = int(self.headers.get('Content-Length', '0'))
                if length <= 0 or length > 4096:
                    self.send_json({'ok': False, 'error': 'invalid input body'}, 400)
                    return
                try:
                    payload = json.loads(self.rfile.read(length))
                    key_mask = int(payload.get('keyMask', 0))
                    button_mask = int(payload.get('buttonMask', 0))
                except (TypeError, ValueError, json.JSONDecodeError):
                    self.send_json({'ok': False, 'error': 'invalid input JSON'}, 400)
                    return
                manager.write_input(key_mask, button_mask)
                self.send_json({'ok': True})
                return
            if path == '/api/m02/stop':
                manager.stop()
                self.send_json({'ok': True})
                return
        except (OSError, RuntimeError, ValueError) as exc:
            self.send_json({'ok': False, 'error': str(exc)}, 500)
            return
        self.send_error(404)

    def send_events(self):
        subscriber, latest = manager.subscribe()
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Connection', 'keep-alive')
            self.end_headers()
            self.wfile.write(b': connected\n\n')
            self.wfile.flush()
            if latest is not None:
                self.write_sse('frame', latest)
            while True:
                try:
                    message = subscriber.get(timeout=15)
                except queue.Empty:
                    self.wfile.write(b': keepalive\n\n')
                    self.wfile.flush()
                    continue
                self.write_sse(message['event'], message['payload'])
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass
        finally:
            manager.unsubscribe(subscriber)
            self.close_connection = True

    def write_sse(self, event, payload):
        data = json.dumps(payload, separators=(',', ':'))
        self.wfile.write(f'event: {event}\ndata: {data}\n\n'.encode())
        self.wfile.flush()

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
        runtime_root = (root / 'docs' / 'runtime').resolve()
        runtime_allowed = False
        if path.startswith('/docs/runtime/'):
            candidate = (root / unquote(path).lstrip('/')).resolve()
            runtime_allowed = (
                candidate.is_file()
                and candidate.suffix in RUNTIME_EXTENSIONS
                and candidate != runtime_root
                and runtime_root in candidate.parents
            )
        if path not in STATIC_ASSETS and not runtime_allowed:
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
    daemon_threads = True


def cleanup_manager():
    manager.stop(broadcast=False)


atexit.register(cleanup_manager)


def signal_cleanup(signum, frame):
    cleanup_manager()
    raise SystemExit(128 + signum)


signal.signal(signal.SIGTERM, signal_cleanup)
signal.signal(signal.SIGINT, signal_cleanup)

server = Server(
    ('127.0.0.1', args.port),
    functools.partial(Handler, directory=str(root)),
)
print(f'listening http://127.0.0.1:{args.port}/docs/ root={root}', flush=True)
server.serve_forever()
