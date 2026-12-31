#!/usr/bin/env python3
"""Runs the flasher in Espressif's emulator (github.com/espressif/esp-emulator) and checks its verdicts.

    ./build.sh fake && ESP_EMU=/path/to/esp-emu MAKE_EFUSE=/path/to/tools/make-efuse.py test/run.py

P4_V1_ROM is the ROM of the older chips, esp32p4_rev0_rom.elf, from ESP-IDF's tool "esp-rom-elfs".
The emulator has no ESP32-C6: the images "v3" and "v1" must say so, and the image "fake" has a model of the
C6 (firmware/main/c6_fake.c) that goes through every way an update can end."""
import json, os, pathlib, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor

BUILD = pathlib.Path(__file__).resolve().parent.parent / "build"
T = "2.13.1"
FLASH = 4 << 20
# name, image, chip revision, scenario, expected result, reports that must (True) or must not (False) come before it
CASES = [
    ("v3 image, no C6", "v3", "3.2", None, dict(status="failed", step="link", c6=None), {"progress": False, "restart": False}),
    ("v1 image, no C6", "v1", "1.3", None, dict(status="failed", step="link", c6=None), {"progress": False, "restart": False}),
    ("factory firmware", "fake", "3.2", 0, dict(status="updated", **{"from": None}, c6=T), {"progress": True, "restart": True}),
    ("2.12.0", "fake", "3.2", 1, dict(status="updated", **{"from": "2.12.0"}, c6=T), {"progress": True, "restart": True}),
    ("already current", "fake", "3.2", 2, dict(status="current", c6=T), {"progress": False, "restart": False}),
    ("already current, flash anyway", "fake", "3.2", 2, dict(status="updated", **{"from": T}, c6=T), {"progress": True, "restart": True}),
    ("newer, flash anyway", "fake", "3.2", 3, dict(status="newer", c6="3.1.0"), {"progress": False, "restart": False}),
    ("newer", "fake", "3.2", 3, dict(status="newer", c6="3.1.0"), {"progress": False, "restart": False}),
    ("no link", "fake", "3.2", 4, dict(status="failed", step="link"), {"progress": False, "restart": False}),
    ("image refused", "fake", "3.2", 5, dict(status="failed", step="end", c6="2.7.0"), {"progress": True, "restart": False}),
    ("transfer fails", "fake", "3.2", 6, dict(status="failed", step="write"), {"progress": True, "restart": False}),
    ("dead afterwards", "fake", "3.2", 7, dict(status="failed", step="restart", c6=None), {"restart": True}),
    ("unchanged afterwards", "fake", "3.2", 8, dict(status="failed", step="version"), {"restart": True}),
]


def run(case, tmp):
    name, image, rev, scenario, expected, before = case
    base = pathlib.Path(tmp) / "".join(c if c.isalnum() else "-" for c in name)
    flash = bytearray((BUILD / f"flasher-{image}.bin").read_bytes().ljust(FLASH, b"\xff"))
    if scenario is not None:
        flash[0x3FF000] = scenario
    if "flash anyway" in name:
        flash[0x1F000] = 0x46
    base.with_suffix(".bin").write_bytes(flash)
    subprocess.run([sys.executable, os.environ["MAKE_EFUSE"], "--chip", "esp32p4", "--chip-rev", rev,
                    "-o", f"{base}.efuse"], check=True, capture_output=True)
    p = subprocess.Popen([os.environ["ESP_EMU"], "--chip", "esp32p4", "--firmware", f"{base}.bin", "--efuse", f"{base}.efuse",
                          "--psram-size", "32M", "--timeout", "90s", "--net", "user,net=10.0.2.0/24",
                          *(["--rom", os.environ["P4_V1_ROM"]] if rev.startswith("1.") else [])], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
    text, reports, result = "", [], None
    for raw in p.stdout:
        line = raw.decode(errors="replace")
        text += line
        if "@C6 {" in line:
            reports.append(json.loads(line[line.index("@C6 ") + 4:]))
            if reports[-1]["event"] == "result":
                result = reports[-1]
                break
    p.kill()
    p.wait()
    seen = {r["event"] for r in reports}
    problems = []
    if result is None:
        problems.append("no result")
    else:
        problems += [f"{k} is {result.get(k)!r}, not {v!r}" for k, v in expected.items() if result.get(k) != v]
    problems += [f"{e} {'missing' if want else 'unexpected'}" for e, want in before.items() if (e in seen) != want]
    if "Guru Meditation" in text or "abort()" in text:
        problems.append("crashed")
    return name, problems, result, text


with tempfile.TemporaryDirectory() as tmp, ThreadPoolExecutor(int(os.environ.get("JOBS", 3))) as pool:
    failed = 0
    for name, problems, result, text in pool.map(lambda c: run(c, tmp), CASES):
        print("FAIL" if problems else "ok  ", name, "; ".join(problems) or result)
        if problems:
            failed += 1
            print("    " + "\n    ".join(text.splitlines()[-25:]))
sys.exit(f"{failed} failed" if failed else 0)
