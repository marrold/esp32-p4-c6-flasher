#!/usr/bin/env python3
"""Goes through the web page in Chromium against an emulated ESP32-P4: backup, update, restore.

    ./build.sh fake && ESP_EMU=... MAKE_EFUSE=... test/page.py [screenshot directory]

Needs playwright with Chromium, and aiohttp. The page gets a serial port made of a WebSocket to this script,
which starts the emulator again whenever the page releases the chip's reset line: in download mode or not,
depending on DTR, as the reset circuit on the boards does."""
import asyncio, hashlib, json, os, pathlib, re, signal, socket, sys, tempfile
from aiohttp import web
from playwright.async_api import async_playwright, expect

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else None
FLASH = 4 << 20

FAKE_SERIAL = """
(() => {
  let ws, control, waiting = [];
  const call = (m) => new Promise((ok, no) => { waiting.push([ok, no]); ws.send(JSON.stringify(m)); });
  const port = {
    readable: null, writable: null,
    getInfo: () => ({ usbVendorId: 0x1a86, usbProductId: 0x55d3 }),
    addEventListener() {}, removeEventListener() {},
    async open() {
      if (port.readable) throw new DOMException('The port is already open.', 'InvalidStateError');
      ws = new WebSocket(`ws://${location.host}/serial`); ws.binaryType = 'arraybuffer';
      await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new DOMException('Failed to open', 'NetworkError')); });
      ws.onmessage = (e) => { if (typeof e.data === 'string') waiting.shift()[0](); else try { control.enqueue(new Uint8Array(e.data)); } catch {} };
      port.readable = new ReadableStream({ start(c) { control = c; } });
      const me = ws;
      port.writable = new WritableStream({ write(d) { me.send(d); } });
    },
    async close() {
      if (port.readable.locked || port.writable.locked) throw new TypeError('Cannot close a locked port');
      ws.close(); port.readable = port.writable = null;
    },
    async setSignals(s) { await call(s); },
    async getSignals() { return {}; },
  };
  Object.defineProperty(navigator, 'serial', { value: { requestPort: async () => port, addEventListener() {} } });
})();
"""


class Board:
    """An ESP32-P4 in the emulator, behind one WebSocket at a time."""

    def __init__(self, folder):
        self.flash, self.efuse = folder / "flash.bin", folder / "efuse"
        self.proc = self.writer = self.ws = None
        self.dtr = self.rts = False
        self.modes = []
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]

    async def stop(self):
        if self.writer:
            self.writer.close()
            self.writer = None
        if self.proc and self.proc.returncode is None:
            self.proc.send_signal(signal.SIGTERM)   # lets it save the flash
            await self.proc.wait()

    async def start(self, download):
        await self.stop()
        self.modes.append("download" if download else "run")
        self.proc = await asyncio.create_subprocess_exec(
            os.environ["ESP_EMU"], "--chip", "esp32p4", "--firmware", self.flash, "--efuse", self.efuse, "--psram-size", "32M",
            "--uart-tcp", f"127.0.0.1:{self.port}", "--save-state", "--net", "user,net=10.0.2.0/24", *(["--strap-mode", "0x02"] if download else []),
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        for _ in range(200):
            try:
                reader, self.writer = await asyncio.open_connection("127.0.0.1", self.port)
                break
            except OSError:
                await asyncio.sleep(0.05)
        else:
            raise RuntimeError("the emulator does not listen")
        asyncio.create_task(self.pump(reader))

    async def pump(self, reader):
        while data := await reader.read(65536):
            if self.ws is not None and not self.ws.closed:
                await self.ws.send_bytes(data)

    async def serial(self, request):
        ws = self.ws = web.WebSocketResponse(max_msg_size=0)
        await ws.prepare(request)
        async for m in ws:
            if m.type == web.WSMsgType.BINARY:
                if self.writer:
                    self.writer.write(m.data)
            elif m.type == web.WSMsgType.TEXT:
                s = json.loads(m.data)
                self.dtr = s.get("dataTerminalReady", self.dtr)
                rts = s.get("requestToSend", self.rts)
                if self.rts and not rts:
                    await self.start(download=self.dtr)
                elif rts and not self.rts:
                    await self.stop()
                self.rts = rts
                await ws.send_str("ok")
        return ws


async def shot(page, name):
    if SHOTS:
        SHOTS.mkdir(parents=True, exist_ok=True)
        await page.screenshot(path=SHOTS / f"{name}.png", full_page=True)


async def main(tmp):
    # The page's program for v3 chips is replaced by the one with a model of the C6
    fake = (ROOT / "build/flasher-fake.bin").read_bytes()
    manifest = json.loads((ROOT / "site/manifest.json").read_text())
    manifest["p4"][0].update(size=len(fake), sha256=hashlib.sha256(fake).hexdigest())
    target = manifest["c6Version"]

    board = Board(tmp)
    make = await asyncio.create_subprocess_exec(sys.executable, os.environ["MAKE_EFUSE"], "--chip", "esp32p4", "--chip-rev", "3.2", "-o", board.efuse)
    assert await make.wait() == 0
    # "The user's program": any bytes that differ everywhere; the last sector picks the C6's behaviour
    original = bytearray((ROOT / "build/flasher-v3.bin").read_bytes().ljust(FLASH, b"\xff"))
    for i in range(0x350000, 0x3F0000, 7):
        original[i] = i * 31 & 0xFF
    original[0x3FF000] = 0
    board.flash.write_bytes(original)

    app = web.Application()
    app.router.add_get("/serial", board.serial)
    app.router.add_get("/", lambda r: web.FileResponse(ROOT / "site/index.html"))
    app.router.add_get("/manifest.json", lambda r: web.json_response(manifest))
    app.router.add_get("/firmware/flasher-v3.bin", lambda r: web.Response(body=fake))
    app.router.add_static("/", ROOT / "site")
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    url = f"http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}/"

    async with async_playwright() as p:
        browser = await p.chromium.launch()
        page = await browser.new_page(viewport={"width": 1100, "height": 900})
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        await page.add_init_script(FAKE_SERIAL)
        try:
            await page.goto(url)
            await expect(page.locator(".target").first).to_have_text(target)
            await expect(page.locator("#version")).to_have_text(manifest["version"])
            await shot(page, "1-start")
            await page.click("#connect")
            await expect(page.locator("#connect-outcome")).to_contain_text("ESP32-P4 revision v3.2 with 4MB", timeout=60000)
            print("ok   connect")
            await expect(page.locator("#update")).to_be_disabled()

            # both ways past the backup: skipping it, then (connected afresh) saving it
            await page.check("#agree")
            await expect(page.locator("#update")).to_be_disabled()
            await page.click("#skip-backup")
            await expect(page.locator("#backup-outcome")).to_contain_text("Skipped")
            await expect(page.locator("#update")).to_be_enabled()
            await page.click("#connect")
            await expect(page.locator("#connect-outcome")).to_have_class("alert alert-success", timeout=60000)
            await expect(page.locator("#update")).to_be_disabled()
            print("ok   the backup can be skipped")

            async with page.expect_download(timeout=240000) as download:
                await page.click("#backup")
            saved = pathlib.Path(await (await download.value).path()).read_bytes()
            assert saved == bytes(original), "the backup differs from the flash"
            print("ok   backup is identical to the flash")

            await page.click("#update")
            await expect(page.locator("#update-work .caption")).to_contain_text("Updating the WiFi chip", timeout=240000)
            await expect(page.locator("#update-work .percent")).to_have_text(re.compile(r"[1-9]\d*%"))
            assert await page.locator(".progress:visible").count() == 1
            await shot(page, "2-updating")
            await expect(page.locator("#update-outcome")).to_have_class("alert alert-success", timeout=120000)
            await expect(page.locator("#update-outcome")).to_contain_text(f"confirmed version {target}")
            await expect(page.locator("#update-outcome")).to_contain_text("You can restore your program back now.")
            await shot(page, "3-updated")
            print("ok   update is confirmed")

            # the update can be repeated (the model of the C6 forgets its update when the emulator starts again)
            await page.click("#update")
            await expect(page.locator("#update-outcome")).to_have_text("", timeout=5000)
            await expect(page.locator("#update-outcome")).to_have_class("alert alert-success", timeout=240000)
            print("ok   repeat:", (await page.locator("#update-outcome").inner_text()).splitlines()[0])

            await page.click("#skip-restore")
            await expect(page.locator("#restore-outcome")).to_contain_text("Skipped")
            print("ok   the restore can be skipped")
            await page.click("#restore")
            await expect(page.locator("#restore-outcome")).to_have_class("alert alert-success", timeout=240000)
            assert board.modes[-1] == "run"
            await board.stop()
            assert board.flash.read_bytes() == bytes(original), "the flash differs from the backup"
            print("ok   restore: the flash is as it was")

            # a C6 that is up to date: nothing happens until "Flash anyway" is ticked
            original[0x3FF000] = 2
            board.flash.write_bytes(original)
            await expect(page.locator("#force-box")).to_be_hidden()
            await page.click("#update")
            await expect(page.locator("#update-outcome")).to_contain_text(f"already has version {target}", timeout=240000)
            await shot(page, "6-current")
            await page.check("#force")
            await page.click("#update")
            await expect(page.locator("#update-outcome")).to_contain_text(f"Flashed again. The WiFi chip confirmed version {target}", timeout=240000)
            await expect(page.locator("#force-box")).to_be_hidden()
            await page.click("#update")
            await expect(page.locator("#update-outcome")).to_contain_text("already has version", timeout=240000)
            print("ok   flash anyway, for one run only")

            # a C6 that refuses the image
            await board.stop()   # it saves its flash when it ends
            original[0x3FF000] = 5
            board.flash.write_bytes(original)
            await page.click("#update")
            await expect(page.locator("#update-outcome")).to_have_class("alert alert-danger", timeout=240000)
            await expect(page.locator("#update-outcome")).to_contain_text("refused the new firmware")
            await shot(page, "4-refused")
            print("ok   a refused image is explained")

            await page.set_viewport_size({"width": 390, "height": 844})
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "scrolls sideways on a phone"
            await shot(page, "5-narrow")
            assert not errors, errors
            print("ok   no errors in the console")
        except BaseException:
            await shot(page, "failure")
            print((await page.locator("#log").inner_text())[-3000:], errors, board.modes)
            raise
        finally:
            await browser.close()
            await board.stop()
            await runner.cleanup()


with tempfile.TemporaryDirectory() as folder:
    asyncio.run(main(pathlib.Path(folder)))
