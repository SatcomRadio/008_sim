#!/usr/bin/env python3
import argparse
import atexit
import base64
import binascii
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
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit

STATIC_ASSETS = {
    '/docs/', '/docs/index.html', '/docs/m01.html', '/docs/m02.html',
    '/docs/uv008-ui.css',
    '/docs/m02.mjs', '/docs/app.mjs', '/docs/mic-input.mjs', '/docs/mic-worklet.js',
    '/docs/coi-serviceworker.js', '/docs/NOTICE.md',
}
RUNTIME_EXTENSIONS = {'.mjs', '.js', '.wasm', '.json'}

parser = argparse.ArgumentParser()
parser.add_argument('--port', type=int, default=8765)
args = parser.parse_args()
root = Path(__file__).resolve().parent.parent
MAX_FIRMWARE_BYTES = 8 * 1024 * 1024
MAX_BOOT_JSON_BYTES = 16 * 1024 * 1024
FRAME_BYTES = 160 * 128 * 2
FM_MIC_TONE_SHA256 = '75f4ee11fc355056f3b39e1697e5422f435af524404c65b2f625c881a9c7f04f'
FM_MIC_WRONG_TONE_SHA256 = '8ee7db0f6149bc0a0bbe4c373b30a84d79ec02a2d6c499867365695abab3abc0'
M17_MIC_TONE_SHA256 = '9cba21abc395fb768d5cc75c8d56daf136958eb5607c4a8ce5679b4d0ce8ef35'
FM_FLASH_VALID_SHA256 = '6a9c3b1c46032dc0085d3b06e74a28c266720866f5bc2ae1e009e7f4621ba6fa'
FM_FLASH_CORRUPT_SHA256 = '712b7800913a4134a738c7e84411bbfda0e8a8afc9d70a519d4cb69dbaf4a947'
FM_FIXTURE_HASHES = {
    'tone': (FM_MIC_TONE_SHA256, FM_FLASH_VALID_SHA256, None, None),
    'idle': (FM_MIC_TONE_SHA256, FM_FLASH_VALID_SHA256, None, None),
    'erased': (FM_MIC_TONE_SHA256, None, None, None),
    'corrupt': (FM_MIC_TONE_SHA256, FM_FLASH_CORRUPT_SHA256, None, None),
    'wrong-tone': (FM_MIC_WRONG_TONE_SHA256, FM_FLASH_VALID_SHA256, None, None),
    'fm-rx-tone': (None, FM_FLASH_VALID_SHA256, 'fa8009702a8a8c9e6b37060a408de35c2eff998c366926bdd2d5573f61203e63', None),
    'fm-rx-detuned': (None, FM_FLASH_VALID_SHA256, '8316c7767a1f5273ab9c91fb3ec45dc999c7b1c88b7c359d62524bf96f68fb47', None),
    'fm-rx-altered': (None, FM_FLASH_VALID_SHA256, 'd86371c3eede7f8a988f818de990d16058b1b8ccbaad99c4985f66f8c230c6a7', None),
    'am-rx-tone': (None, FM_FLASH_VALID_SHA256, '3cc6c072e84c4ac17824a4df9daa9522c60f14e5b9a5b909f76e06a702888cfc', None),
    'am-rx-detuned': (None, FM_FLASH_VALID_SHA256, '16f6be62dd2683622d23d5ac466e67617b7f08f5993e29385d3e914937fb54c4', None),
    'am-rx-altered': (None, FM_FLASH_VALID_SHA256, '39d2ec4027be3d07eb6f8bfb74ba46d1d2236f4b75a3a50f4c244671d327f478', None),
    'm17-rx-tone': (None, FM_FLASH_VALID_SHA256, None, '775f9bbf566af20cd2be3125f4d672078b0db052f00b83e7907ab2fa0a991514'),
    'm17-rx-corrupt-sync': (None, FM_FLASH_VALID_SHA256, None, 'f8f41695b9550fa56144b7bc2832667cf33b69f28130f115973c0a28d3d78b63'),
    'm17-tx-tone': (M17_MIC_TONE_SHA256, FM_FLASH_VALID_SHA256, None, None),
    'm17-tx-idle': (M17_MIC_TONE_SHA256, FM_FLASH_VALID_SHA256, None, None),
}


def fm_fixture_bytes(payload):
    if not any(key in payload for key in ('fmTxCase', 'fmMicB64', 'fmFlashB64', 'fmAnalogB64', 'fmM17RxB64')):
        return None
    case = payload.get('fmTxCase')
    if not isinstance(case, str) or case not in FM_FIXTURE_HASHES:
        raise ValueError('invalid synthetic board fixture')
    result = []
    for key, expected_hash, size in zip(
            ('fmMicB64', 'fmFlashB64', 'fmAnalogB64', 'fmM17RxB64'), FM_FIXTURE_HASHES[case],
            (70416 if case in ('m17-tx-tone', 'm17-tx-idle') else 4816,
             2496, 16026 if case.startswith('fm-rx-') else 16024, 22032)):
        text = payload.get(key)
        if expected_hash is None:
            if text is not None:
                raise ValueError('invalid synthetic board fixture')
            result.append(None)
            continue
        if not isinstance(text, str) or len(text) != 4 * ((size + 2) // 3):
            raise ValueError('invalid synthetic board fixture')
        try:
            data = base64.b64decode(text, validate=True)
        except binascii.Error:
            raise ValueError('invalid synthetic board fixture') from None
        if len(data) != size or sha256(data).hexdigest() != expected_hash:
            raise ValueError('invalid synthetic board fixture')
        result.append(data)
    return (*result, case in ('m17-tx-tone', 'm17-tx-idle'))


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
        self.live_rotary_steps = 0
        self.live_volume = 0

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
                if line.startswith('UV008_BOARD '):
                    if len(line) <= 512:
                        self._broadcast('board', {'line': line})
                    continue
                parts = line.split()
                if not parts:
                    continue
                try:
                    if len(parts) == 7 and parts[0] == 'UV008_INPUT':
                        self._broadcast('input', {
                            'tickMs': int(parts[1]),
                            'seq': int(parts[2]),
                            'keyMask': int(parts[3], 16),
                            'buttonMask': int(parts[4], 16),
                            'rotarySteps': int(parts[5]),
                            'volume': int(parts[6]),
                        })
                        continue
                    if len(parts) == 7 and parts[0] == 'UV008_REG':
                        self._broadcast('register', {
                            'tickMs': int(parts[1]),
                            'seq': int(parts[2]),
                            'reg': parts[3],
                            'addr': int(parts[4], 16),
                            'oldValue': int(parts[5], 16),
                            'newValue': int(parts[6], 16),
                        })
                        continue
                    if parts[0] == 'UV008_FRAME' and len(parts) in (4, 7):
                        if len(parts) == 7:
                            tick_ms = int(parts[1])
                            seq = int(parts[2])
                            frame_seq = int(parts[3])
                            pixels = int(parts[4])
                            nonzero = int(parts[5])
                            fb_hash = int(parts[6], 16)
                        else:
                            tick_ms = None
                            seq = int(parts[1])
                            frame_seq = seq
                            pixels = int(parts[2])
                            nonzero = int(parts[3])
                            fb_hash = None
                        data = fb_path.read_bytes()
                    else:
                        continue
                except (OSError, ValueError):
                    continue
                if len(data) != FRAME_BYTES:
                    self._broadcast('error', {
                        'message': f'incomplete framebuffer frame {frame_seq}: {len(data)} bytes',
                    })
                    continue
                self._set_latest_frame({
                    'tickMs': tick_ms,
                    'seq': seq,
                    'frameSeq': frame_seq,
                    'pixels': pixels,
                    'nonzero': nonzero,
                    'fbHash': fb_hash,
                    'rgb565': base64.b64encode(data).decode('ascii'),
                })
        finally:
            code = child.poll()
            if code is None:
                try:
                    code = child.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    return
            self._broadcast('exited', {'code': code})
            self._broadcast('status', {'message': f'native QEMU exited ({code})'})

    def _stderr_reader(self, child):
        for raw in child.stderr:
            line = raw.decode('utf-8', 'replace').strip()
            # QEMU prints this line whenever the manager intentionally stops a
            # superseded or user-stopped instance with SIGTERM. It is shutdown
            # noise rather than an engine failure and would otherwise make a
            # normal scenario-replay replacement look like an error in the UI.
            if line and 'terminating on signal 15' not in line:
                self._broadcast('error', {'message': line})

    def boot(self, firmware, schedule=None, stop_tick_ms=None, icount_shift=None, paced=False, fm_fixture=None):
        if not firmware:
            raise ValueError('firmware image is empty')
        if len(firmware) > MAX_FIRMWARE_BYTES:
            raise ValueError('firmware image exceeds 8 MiB')
        if not self.available():
            raise RuntimeError('native M02 QEMU executable is not available')
        if icount_shift is not None:
            icount_shift = int(icount_shift)
            if icount_shift < 0 or icount_shift > 10:
                raise ValueError('icountShift must be in the range 0..10')
        if stop_tick_ms is not None:
            stop_tick_ms = int(stop_tick_ms)
        with self.operation_lock:
            self._stop_impl(broadcast=False)
            tmpdir = Path(tempfile.mkdtemp(prefix='uv008-m02-'))
            try:
                image_path = tmpdir / 'uv008.bin'
                input_path = tmpdir / 'input'
                fb_path = tmpdir / 'fb.bin'
                image_path.write_bytes(firmware)
                input_path.write_text('0 0 0 0\n')
                env = os.environ.copy()
                for key in (
                        'UV008_TRX_PROFILE', 'UV008_FLASH_SEED_PATH', 'UV008_MIC_FIXTURE_PATH',
                        'UV008_ANALOG_FIXTURE_PATH', 'UV008_M17_RX_PATH', 'UV008_M17_TX', 'UV008_TRX_TRACE',
                        'UV008_FLASH_TRACE',
                        'UV008_MMIO_TRACE'):
                    env.pop(key, None)
                env['UV008_INPUT_PATH'] = str(input_path)
                env['UV008_FB_BIN_PATH'] = str(fb_path)
                if schedule is not None:
                    schedule_path = tmpdir / 'schedule'
                    schedule_path.write_text(schedule)
                    env['UV008_SCHEDULE_PATH'] = str(schedule_path)
                if stop_tick_ms is not None:
                    env['UV008_STOP_TICK'] = str(stop_tick_ms)
                if fm_fixture is not None:
                    mic_bytes, flash_bytes, analog_bytes, m17_rx_bytes, m17_tx = fm_fixture
                    env['UV008_TRX_PROFILE'] = 'uv008-v9.6-control-v1'
                    if m17_tx:
                        env['UV008_M17_TX'] = '1'
                    for fixture_bytes, fixture_name, env_name in (
                            (mic_bytes, 'mic-fixture', 'UV008_MIC_FIXTURE_PATH'),
                            (flash_bytes, 'flash-seed', 'UV008_FLASH_SEED_PATH'),
                            (analog_bytes, 'analog-fixture', 'UV008_ANALOG_FIXTURE_PATH'),
                            (m17_rx_bytes, 'm17-rx', 'UV008_M17_RX_PATH')):
                        if fixture_bytes is not None:
                            fixture_path = tmpdir / fixture_name
                            fixture_path.write_bytes(fixture_bytes)
                            env[env_name] = str(fixture_path)
                command = [
                    str(self.binary), '-M', 'uv008-m02', '-nodefaults', '-display', 'none',
                    '-monitor', 'none', '-serial', 'none',
                ]
                if icount_shift is not None:
                    sleep = 'on' if paced else 'off'
                    command += [
                        '-accel', 'tcg,thread=single',
                        '-icount', f'shift={icount_shift},align=off,sleep={sleep}',
                    ]
                command += ['-kernel', str(image_path)]
                child = subprocess.Popen(
                    command,
                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    env=env, cwd=str(tmpdir), start_new_session=True)
            except Exception:
                shutil.rmtree(tmpdir, ignore_errors=True)
                raise
            with self.lock:
                self.child = child
                self.tmpdir = tmpdir
                self.latest_frame = None
                self.live_rotary_steps = 0
                self.live_volume = 0
            threading.Thread(target=self._stdout_reader, args=(child, fb_path), daemon=True).start()
            threading.Thread(target=self._stderr_reader, args=(child,), daemon=True).start()
            self._broadcast('status', {'message': 'native QEMU booting'})

    def write_input(self, key_mask, button_mask, rotary_steps=None, volume=None):
        key_mask = int(key_mask) & 0xffffffff
        button_mask = int(button_mask) & 0xffffffff
        with self.lock:
            if rotary_steps is not None:
                self.live_rotary_steps = int(rotary_steps)
            if volume is not None:
                self.live_volume = int(volume)
            rotary_steps = self.live_rotary_steps
            volume = self.live_volume
            tmpdir = self.tmpdir
            child = self.child
        if tmpdir is None or child is None or child.poll() is not None:
            raise RuntimeError('native M02 QEMU is not running')
        input_path = tmpdir / 'input'
        tmp_path = tmpdir / 'input.tmp'
        tmp_path.write_text(f'{key_mask} {button_mask} {rotary_steps} {volume}\n')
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
                content_type = self.headers.get('Content-Type', '').split(';', 1)[0].strip().lower()
                json_mode = content_type == 'application/json'
                max_length = MAX_BOOT_JSON_BYTES if json_mode else MAX_FIRMWARE_BYTES
                if length <= 0:
                    self.send_json({'ok': False, 'error': 'firmware image is empty'}, 400)
                    return
                if length > max_length:
                    self.send_json({'ok': False, 'error': 'boot body is too large'}, 413)
                    return
                body = self.rfile.read(length)
                if len(body) != length:
                    self.send_json({'ok': False, 'error': 'truncated boot body'}, 400)
                    return
                if json_mode:
                    try:
                        payload = json.loads(body)
                        if not isinstance(payload, dict):
                            raise ValueError('boot JSON must be an object')
                        image_b64 = payload.get('imageB64')
                        if not isinstance(image_b64, str) or not image_b64:
                            raise ValueError('boot JSON requires nonempty imageB64')
                        firmware = base64.b64decode(image_b64, validate=True)
                        schedule = payload.get('schedule')
                        if schedule is not None and not isinstance(schedule, str):
                            raise ValueError('schedule must be a string')
                        stop_tick_ms = payload.get('stopTickMs')
                        if stop_tick_ms is not None:
                            stop_tick_ms = int(stop_tick_ms)
                        icount_shift = payload.get('icountShift')
                        if icount_shift is not None:
                            icount_shift = int(icount_shift)
                        paced = payload.get('paced', False)
                        if not isinstance(paced, bool):
                            raise ValueError('paced must be a boolean')
                        fm_fixture = fm_fixture_bytes(payload)
                    except (TypeError, ValueError, json.JSONDecodeError, binascii.Error) as exc:
                        self.send_json({'ok': False, 'error': f'invalid boot JSON: {exc}'}, 400)
                        return
                    manager.boot(
                        firmware,
                        schedule=schedule,
                        stop_tick_ms=stop_tick_ms,
                        icount_shift=icount_shift,
                        paced=paced,
                        fm_fixture=fm_fixture,
                    )
                else:
                    manager.boot(body)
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
                    rotary_steps = payload.get('rotarySteps')
                    if rotary_steps is not None:
                        rotary_steps = int(rotary_steps)
                    volume = payload.get('volume')
                    if volume is not None:
                        volume = int(volume)
                except (TypeError, ValueError, json.JSONDecodeError):
                    self.send_json({'ok': False, 'error': 'invalid input JSON'}, 400)
                    return
                manager.write_input(key_mask, button_mask, rotary_steps, volume)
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
