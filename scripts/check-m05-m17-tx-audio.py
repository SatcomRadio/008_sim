"""Score decoded audio from a pinned M05 M17 TX CLI replay (Linux).

Usage: python3 scripts/check-m05-m17-tx-audio.py CAPTURE.json OPEN_DMR_CHECKOUT
Requires a host C compiler, Git, and libcodec2.so.1.2. Synthetic fixture only.
"""

from ctypes import CDLL, POINTER, c_int, c_short, c_ubyte, c_void_p
import json
import math
from pathlib import Path
import struct
import subprocess
import sys
import tempfile


OPEN_DMR_REV = "722edb305b5a532666d800f57c9326c41e72f0f3"
IMAGE_SHA = "dc8ecb2d8e7ab025214c73a5e9eaffcc9d12e29c3ea1f3066d59584b8baf864e"
MIC_SHA = "9cba21abc395fb768d5cc75c8d56daf136958eb5607c4a8ce5679b4d0ce8ef35"


def decode(payload):
    if len(payload) != 210 * 8:
        raise ValueError("expected 210 Codec 2 3200 frames")
    lib = CDLL("libcodec2.so.1.2")
    lib.codec2_create.argtypes = [c_int]
    lib.codec2_create.restype = c_void_p
    lib.codec2_destroy.argtypes = [c_void_p]
    lib.codec2_destroy.restype = None
    lib.codec2_decode.argtypes = [c_void_p, POINTER(c_short), POINTER(c_ubyte)]
    lib.codec2_decode.restype = None
    state = lib.codec2_create(0)  # Codec 2 3200
    if not state:
        raise RuntimeError("could not initialize Codec 2 3200")
    try:
        pcm = (c_short * 160)()
        output = []
        for i in range(0, len(payload), 8):
            lib.codec2_decode(state, pcm, (c_ubyte * 8).from_buffer_copy(payload[i:i+8]))
            output.extend(pcm)
        return output
    finally:
        lib.codec2_destroy(state)


def energies(pcm):
    # Aligned 100 ms windows; omit the first 0.4 s and everything after 3.9 s.
    n = 800
    for start in range(3200, 31200, n):
        raw = pcm[start:start+n]
        signal = [v * (.5 - .5 * math.cos(2 * math.pi * i / n)) for i, v in enumerate(raw)]
        bands = []
        for lo, hi in [(350, 480), (700, 960)]:
            power = sum(abs(sum(v * complex(math.cos(a * i), math.sin(a * i))
                                for i, v in enumerate(signal)))**2
                        for a in (2 * math.pi * f / 8000 for f in range(lo, hi + 1, 10)))
            bands.append(power)
        yield (sum(v*v for v in raw), *bands)


def matching_windows(pcm, reference):
    # Phase-independent total and band energies, within +/-12 dB each.
    return sum(all(y > 0 and 0.063 <= x/y <= 15.85 for x, y in zip(window, expected))
               for window, expected in zip(energies(pcm), reference))


def main(capture_path, sources_path):
    replay = json.loads(Path(capture_path).read_text())
    v = replay["validation"]
    if not replay["exitedCleanly"] or (v["caseId"], v["verdict"], v["imageSha256"],
                                      v["stimulusSha256"]) != ("m17-tx-tone", "pass", IMAGE_SHA, MIC_SHA):
        raise SystemExit("expected a completed passing pinned M17 TX tone capture")
    banks = [bytes.fromhex(row["symbolsHex"]) for row in v["observations"]
             if row["kind"] == "fixture-output" and row["format"] == "m17-dibits-msb"]
    if len(banks) != 145 or any(len(bank) != 36 for bank in banks):
        raise SystemExit("expected 145 modem slots of 144 dibits each")
    source = Path(sources_path).resolve()
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip()
    diff = subprocess.run(["git", "diff", "--quiet", "HEAD", "--", "src/services", "m17/c"], cwd=source)
    if commit != OPEN_DMR_REV or diff.returncode != 0:
        raise SystemExit(f"expected unmodified OpenDMR reference sources at {OPEN_DMR_REV}")

    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory)
        wire = work / "modem.dibits"
        captured = work / "captured.c2"
        encoder = work / "c2enc"
        decoder = work / "m17decode"
        subprocess.run(["cc", "-O2", "-Isrc/services", "-o", decoder, "m17/c/m17_core_test.c",
                        "src/services/m17_core.c", "src/services/crc.c"], cwd=source, check=True)
        subprocess.run(["cc", "-O2", "-Isrc/services", "-o", encoder, "m17/c/c2enc_run.c",
                        "src/services/c2enc.c", "src/services/c2dec.c"], cwd=source, check=True)
        wire.write_bytes(bytes((b >> shift) & 3 for bank in banks for b in bank for shift in (6, 4, 2, 0)))
        summary = subprocess.check_output([decoder, wire, captured], text=True).splitlines()[-1]
        if summary != "streams 105 (bad 0), lsf 1 (bad 0), lich ok 105 bad 0, eot 24, syncs lost 0":
            raise SystemExit(f"independent decoder rejected capture: {summary}")

        def reference(f, g):
            pcm = work / "tone.pcm"
            c2 = work / "tone.c2"
            samples = [round(8700 * math.sin(2 * math.pi * f * n / 8000) +
                             2400 * math.sin(2 * math.pi * g * n / 8000)) for n in range(33600)]
            pcm.write_bytes(struct.pack("<33600h", *samples))
            subprocess.run([encoder, pcm, c2], check=True, capture_output=True)
            return decode(c2.read_bytes())

        expected = list(energies(reference(425, 825)))
        wrong = matching_windows(reference(1000, 1500), expected)
        observed = matching_windows(decode(captured.read_bytes()), expected)

    passed = observed >= 32 and wrong < 32
    print(json.dumps({"verdict": "pass" if passed else "fail", "matchingWindows": observed,
                      "totalWindows": 35, "wrongToneMatchingWindows": wrong}))
    return 0 if passed else 1


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    sys.exit(main(*sys.argv[1:]))
