#!/usr/bin/env python3
import json
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BOARD_PATH = ROOT / "engine" / "m01b" / "board.json"
QEMU = ROOT / "build" / "m01b" / "native" / "qemu-system-cskyv2"
IMAGES = {
    "fixture": ROOT / "build" / "m01" / "fixture.bin",
    "variant": ROOT / "build" / "m01" / "variant.bin",
}
CONNECT_TIMEOUT = 5.0
REQUEST_TIMEOUT = 5.0
TERMINATE_TIMEOUT = 2.0


def request(sock, payload):
    def read_byte():
        data = sock.recv(1)
        if not data:
            raise EOFError("QEMU debugger disconnected")
        return data

    if isinstance(payload, str):
        payload = payload.encode("ascii")
    sock.sendall(b"$" + payload + b"#%02x" % (sum(payload) % 256))
    if read_byte() != b"+" or read_byte() != b"$":
        raise RuntimeError(f"invalid debugger acknowledgement for {payload!r}")
    reply = bytearray()
    while (byte := read_byte()) != b"#":
        reply.extend(byte)
    if bytes(read_byte() + read_byte()) != b"%02x" % (sum(reply) % 256):
        raise RuntimeError("invalid debugger packet checksum")
    sock.sendall(b"+")
    return bytes(reply)


def require_stop_reply(reply, context):
    if reply == b"S05" or reply.startswith(b"T05"):
        return
    raise RuntimeError(f"{context}: expected S05/T05 stop reply, got {reply!r}")


def decode_hex_exact(reply, length, context):
    try:
        decoded = bytes.fromhex(reply.decode("ascii"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise RuntimeError(f"{context}: invalid hex reply {reply!r}") from exc
    if len(decoded) != length:
        raise RuntimeError(
            f"{context}: expected {length} bytes, got {len(decoded)} from {reply!r}"
        )
    return decoded


def observe(sock, board):
    endianness = board["endianness"]
    pc_reply = request(sock, "p48")
    pc = int.from_bytes(decode_hex_exact(pc_reply, 4, "p48"), endianness)
    address = board["observationAddress"]
    memory_reply = request(sock, f"m{address:x},4")
    value = int.from_bytes(decode_hex_exact(memory_reply, 4, "memory read"), endianness)
    return {"pc": pc, "address": address, "value": value}


def connect_debugger(socket_path, process, stderr_path):
    deadline = time.monotonic() + CONNECT_TIMEOUT
    last_error = None
    while True:
        if process.poll() is not None:
            stderr = Path(stderr_path).read_text(errors="replace")[-2000:]
            raise RuntimeError(
                f"QEMU exited before debugger connection with status "
                f"{process.returncode}; stderr: {stderr}"
            )
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            sock.connect(str(socket_path))
            sock.settimeout(REQUEST_TIMEOUT)
            return sock
        except OSError as exc:
            last_error = exc
            sock.close()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(
                    f"timed out connecting to QEMU debugger: {last_error}"
                ) from exc
            time.sleep(min(0.025, remaining))


def reap_process(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=TERMINATE_TIMEOUT)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=TERMINATE_TIMEOUT)
    return process.returncode


def run_case(board, image_name, budget, expected_pc, expected_value):
    image = IMAGES[image_name]
    machine = board["machine"]
    cpu = board["cpu"]
    endianness = board["endianness"]
    if endianness not in ("little", "big"):
        raise ValueError(f"unsupported endianness {endianness!r}")

    with tempfile.TemporaryDirectory(prefix="m01b-") as temporary:
        temporary_path = Path(temporary)
        socket_path = temporary_path / "gdb.sock"
        stdout_path = temporary_path / "qemu.stdout"
        stderr_path = temporary_path / "qemu.stderr"
        command = [
            str(QEMU),
            "-M", machine,
            "-cpu", cpu,
            "-display", "none",
            "-nodefaults",
            "-monitor", "none",
            "-serial", "none",
            "-accel", "tcg,thread=single",
            "-kernel", str(image),
            "-S",
            "-gdb", f"unix:{socket_path},server=on,wait=off",
        ]
        with stdout_path.open("wb") as stdout, stderr_path.open("wb") as stderr:
            process = subprocess.Popen(command, stdout=stdout, stderr=stderr)
            sock = None
            try:
                sock = connect_debugger(socket_path, process, stderr_path)
                supported = request(sock, "qSupported")
                if not supported or supported.startswith(b"E"):
                    raise RuntimeError(f"qSupported failed with {supported!r}")
                status = request(sock, "?")
                require_stop_reply(status, "initial status")

                initial = observe(sock, board)
                if initial != {
                    "pc": board["resetPc"],
                    "address": board["observationAddress"],
                    "value": 0,
                }:
                    raise RuntimeError(f"initial observation mismatch: {initial}")

                steps = 0
                while steps < budget:
                    reply = request(sock, "s")
                    require_stop_reply(reply, f"step {steps + 1}")
                    steps += 1

                final = observe(sock, board)
            finally:
                if sock is not None:
                    sock.close()
                reap_process(process)

        result = {
            "reason": "budget",
            "steps": steps,
            "pc": final["pc"],
            "address": final["address"],
            "value": final["value"],
        }
        expected = {
            "reason": "budget",
            "steps": budget,
            "pc": expected_pc,
            "address": board["observationAddress"],
            "value": expected_value,
        }
        evidence = {
            "fixture": image_name,
            "image": str(image),
            "machine": machine,
            "cpu": cpu,
            "initial": initial,
            "result": result,
            "expected": expected,
        }
        evidence["pass"] = result == expected
        print(json.dumps(evidence, sort_keys=True), flush=True)
        return evidence["pass"]


def main():
    if not QEMU.is_file():
        raise FileNotFoundError(f"missing native QEMU executable: {QEMU}")
    with BOARD_PATH.open(encoding="utf-8") as stream:
        board = json.load(stream)
    for image in IMAGES.values():
        if not image.is_file() or image.stat().st_size == 0:
            raise FileNotFoundError(f"missing or empty fixture image: {image}")
        if image.stat().st_size > board["imageSize"]:
            raise ValueError(f"fixture image exceeds board image memory: {image}")

    cases = [
        ("fixture", 0, board["resetPc"], 0),
        ("variant", 0, board["resetPc"], 0),
        ("fixture", 3, 0x03001006, 0),
        ("fixture", board["defaultBudget"], 0x0300100E, 0x105),
        ("variant", board["defaultBudget"], 0x0300100E, 0x35),
    ]
    passed = 0
    for image_name, budget, expected_pc, expected_value in cases:
        try:
            if run_case(board, image_name, budget, expected_pc, expected_value):
                passed += 1
        except Exception as exc:
            print(json.dumps({
                "fixture": image_name,
                "budget": budget,
                "error": str(exc),
                "pass": False,
            }, sort_keys=True), flush=True)
    print(json.dumps({"summary": {"passed": passed, "total": len(cases)}}), flush=True)
    return 0 if passed == len(cases) else 1


if __name__ == "__main__":
    sys.exit(main())
