// The updater page: esptool-js puts a temporary program on the ESP32-P4 (firmware/), which updates the
// ESP32-C6 and reports in lines "@C6 {json}" (described in firmware/main/main.c).
import { ESPLoader, Transport } from './vendor/esptool.js';

const $ = (s) => document.querySelector(s);
const LOG_BAUD = 115200;
const FAST_BAUD = 460800;
const SILENCE_MS = 60000;   // the longest pause of a healthy run is far below: the C6 clearing its flash
const FORCE_ADDR = 0x1f000, FORCE = 0x46;   // "Flash anyway", see firmware/main/main.c
const BLOCK = 0x100000;     // backups are read in pieces: each is checked, and repeated if damaged

let manifest, port, chip = null, backup = null, backupName = '', busy = false;
let backupSettled = false;   // saved or skipped
let updated = false;         // step 3 is done
let step = 'connect';        // the step whose progress is shown

// ---------- Display ----------

const log = [];
function addLog(text) {
  log.push(text);
  const el = $('#log'), atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
  el.append(text);
  if (atEnd) el.scrollTop = el.scrollHeight;
}
const terminal = { clean() {}, write: addLog, writeLine: (t) => addLog(t + '\n') };

/** Shows the running step's progress; without percent, a bar that only says "busy". */
function progress(caption, percent = null) {
  const el = $(`#${step}-work`);
  if (el.hidden || !el.firstChild) {
    el.innerHTML = '<p class="caption" aria-live="polite"></p><div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100"><div class="progress-bar"></div><span class="percent"></span></div>';
    el.hidden = false;
  }
  const text = el.querySelector('.caption'), box = el.querySelector('.progress'), bar = box.firstChild;
  if (text.textContent !== caption) text.textContent = caption;
  const known = percent !== null;
  box.setAttribute('aria-label', caption);
  if (known) box.setAttribute('aria-valuenow', Math.floor(percent)); else box.removeAttribute('aria-valuenow');
  bar.style.width = known ? `${percent}%` : '100%';
  bar.classList.toggle('progress-bar-striped', !known);
  bar.classList.toggle('progress-bar-animated', !known);
  box.lastChild.textContent = known ? `${Math.floor(percent)}%` : '';
}

function outcome(name, kind, title, ...paragraphs) {
  const el = $(`#${name}-outcome`);
  el.className = `alert alert-${kind}`;
  el.replaceChildren(title, ...paragraphs.map((t) => Object.assign(document.createElement('p'), { textContent: t })));
}

function refresh() {
  const ready = chip && !busy;
  $('#connect').disabled = busy || !manifest || !('serial' in navigator);
  $('#connect').textContent = chip ? 'Connect another board' : 'Connect';
  $('#backup').disabled = !ready;
  $('#skip-backup').disabled = !ready || backupSettled;
  $('#update').disabled = !ready || !backupSettled || !$('#agree').checked;
  $('#agree').disabled = $('#force').disabled = busy;
  $('#restore').disabled = !ready || !backup;
  $('#restore-from-file').disabled = !ready;
  $('#skip-restore').disabled = !ready || !updated;
}

/** Runs one step: buttons off, errors shown under the step. */
async function run(name, work) {
  busy = true;
  step = name;
  outcome(step, 'secondary', '');
  if (step === 'update') outcome('restore', 'secondary', '');
  refresh();
  try {
    await work();
  } catch (e) {
    console.error(e);
    addLog(`\n${e?.stack || e}\n`);
    outcome(step, 'danger', e.title || 'The connection to the board failed.', e.advice
      || 'Close other programs that use the port, then try again. If it keeps failing, hold the board’s BOOT button, tap RESET, release BOOT and connect again.',
      `Details: ${e.message || e}`);
  } finally {
    $(`#${step}-work`).hidden = true;
    busy = false;
    refresh();
  }
}

class StepError extends Error {
  constructor(title, advice, message = title) { super(message); Object.assign(this, { title, advice }); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = async (data) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('');

// ---------- The ESP32-P4's bootloader ----------

/** Opens the port with the P4 in download mode, runs work(loader), closes the port again. */
async function withLoader(work) {
  const transport = new Transport(port);
  const loader = new ESPLoader({ transport, baudrate: FAST_BAUD, romBaudrate: LOG_BAUD, terminal });
  try {
    await loader.main();
    return await work(loader);
  } finally {
    try { await transport.disconnect(); } catch (e) { addLog(`closing the port: ${e}\n`); }
  }
}

async function identify(loader) {
  if (loader.chip.CHIP_NAME !== 'ESP32-P4')
    throw new StepError(`This is an ${loader.chip.CHIP_NAME}, not an ESP32-P4.`, 'Pick the port of the ESP32-P4. A board can have more than one.');
  const security = await loader.getSecurityInfo().catch(() => null);
  if (security && ((security.flags & 1) || (security.flashCryptCnt.toString(2).replaceAll('0', '').length & 1)))
    throw new StepError('This board is locked with secure boot or flash encryption.', 'This page can’t update it.');
  const rev = await loader.chip.getChipRevision(loader);
  const image = manifest.p4.find((i) => rev >= i.minRev && rev <= i.maxRev);
  if (!image)
    throw new StepError(`There is no version of the updater for ESP32-P4 revision ${revText(rev)}.`, 'Nothing was changed.');
  const size = await loader.detectFlashSize();
  if (!size) throw new StepError('The size of the board’s flash can’t be read.', 'Nothing was changed.');
  return { rev, image, mac: await loader.chip.readMac(loader), flash: loader.flashSizeBytes(size), flashText: size };
}

/** The board on the port must still be the one from step 1. */
async function sameBoard(loader) {
  const now = await identify(loader);
  if (now.mac !== chip.mac) throw new StepError('This is a different board from the one you connected.', 'Connect it in step 1 first.');
}

const revText = (rev) => `v${Math.floor(rev / 100)}.${rev % 100}`;

async function write(loader, data, caption) {
  await loader.writeFlash({
    fileArray: [{ data, address: 0 }], flashMode: 'keep', flashFreq: 'keep', flashSize: 'keep', eraseAll: false, compress: true,
    reportProgress: (_, done, total) => progress(caption, 100 * done / total),
  });
}

/** Restarts the P4 into its program (RTS drives its reset line on both kinds of port). */
async function resetBoard() {
  await port.setSignals({ dataTerminalReady: false, requestToSend: true });
  await sleep(150);
  await port.setSignals({ dataTerminalReady: false, requestToSend: false });
}

async function restartBoard() {
  await port.open({ baudRate: LOG_BAUD });
  try { await resetBoard(); } finally { await port.close(); }
}

// ---------- The temporary program's messages ----------

/** Restarts the board and yields the program's reports. The P4's own USB port goes away while the
    chip restarts, so a lost port is opened again. */
async function* reports() {
  let first = true, lastHeard = Date.now(), text = '';
  while (Date.now() - lastHeard < SILENCE_MS) {
    try {
      await port.open({ baudRate: LOG_BAUD, bufferSize: 65536 });
    } catch (e) {
      await sleep(400);
      continue;
    }
    const reader = port.readable.getReader(), decoder = new TextDecoder();
    const watchdog = setInterval(() => { if (Date.now() - lastHeard > SILENCE_MS) reader.cancel().catch(() => {}); }, 1000);
    try {
      if (first) { first = false; await resetBoard(); }
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        lastHeard = Date.now();
        const chunk = decoder.decode(value, { stream: true });
        addLog(chunk.replaceAll('\r', ''));
        const lines = (text + chunk).split('\n');
        text = lines.pop();
        for (const line of lines) {
          const at = line.indexOf('@C6 {');
          if (at < 0) continue;
          let report = null;
          try { report = JSON.parse(line.slice(at + 4)); } catch { /* a line cut by the restart */ }
          if (report) yield report;
        }
      }
    } catch (e) {
      addLog(`\n(port lost: ${e.message || e})\n`);
    } finally {
      clearInterval(watchdog);
      try { reader.releaseLock(); } catch { /* already released */ }
      try { await port.close(); } catch { /* already gone */ }
    }
    await sleep(300);
  }
}

const known = (v) => (v ? `version ${v}` : 'a version too old to report its number');

const FAILURES = {
  link: ['The WiFi chip doesn’t answer.', 'Nothing was changed on it. Check that your board connects the ESP32-C6 as described under “Which boards” below, unplug the board for a few seconds and try again.'],
  begin: ['The WiFi chip didn’t accept the start of the update.', 'It keeps its old firmware. Unplug the board for a few seconds and try again.'],
  write: ['The transfer to the WiFi chip was interrupted.', 'It keeps its old firmware. Unplug the board for a few seconds and try again.'],
  end: ['The WiFi chip refused the new firmware.', 'It keeps its old firmware. If it has version 2.1 to 2.8, this is a known fault that only an update through its serial pins fixes: see the repair steps below.'],
  activate: ['The WiFi chip didn’t switch to the new firmware.', 'It keeps its old firmware. Unplug the board for a few seconds and try again.'],
  restart: ['The new firmware is installed, but the WiFi chip doesn’t answer any more.', 'Unplug the board for a few seconds and run the update again. If the chip still doesn’t answer, it has to be repaired through its serial pins: see the repair steps below.'],
  version: ['The WiFi chip restarted, but doesn’t report the new version.', 'Unplug the board for a few seconds and run the update again.'],
};

/** Offers to install the version that the WiFi chip has already. */
function offerForce(show) {
  $('#force').checked = false;
  $('#force-box').hidden = !show;
}

async function update() {
  const force = $('#force').checked;
  offerForce(false);
  const image = chip.image;
  progress('Downloading the temporary program …');
  const response = await fetch(image.file);
  if (!response.ok) throw new StepError('The temporary program can’t be downloaded.', 'Check your internet connection and try again. Nothing was changed.', `HTTP ${response.status}`);
  const data = new Uint8Array(await response.arrayBuffer());
  if (await sha256(data) !== image.sha256) throw new StepError('The temporary program arrived damaged.', 'Reload the page and try again. Nothing was changed.');
  if (force) data[FORCE_ADDR] = FORCE;

  progress('Loading the temporary program onto the ESP32-P4 …', 0);
  await withLoader(async (loader) => {
    await sameBoard(loader);
    await write(loader, data, 'Loading the temporary program onto the ESP32-P4 …');
  });

  progress('Starting the temporary program …');
  for await (const r of reports()) {
    if (r.event === 'link') progress('The WiFi chip answers.');
    else if (r.event === 'version') progress(`The WiFi chip has ${known(r.c6)}.`);
    else if (r.event === 'progress') progress('Updating the WiFi chip. Keep the board plugged in.', 100 * r.done / r.total);
    else if (r.event === 'restart') progress('Restarting the WiFi chip and asking for its version …');
    else if (r.event === 'result') return showResult(r);
  }
  throw new StepError('The board stopped sending messages.', 'Unplug it for a few seconds, connect it again and repeat the update. It is safe to repeat.', `no message for ${SILENCE_MS / 1000} s`);
}

function showResult(r) {
  updated = r.status !== 'failed';
  offerForce(r.status === 'current');
  const next = backup ? 'You can restore your program back now.' : 'The ESP32-P4 still has the temporary program. Flash your own project next.';
  if (r.status === 'updated') {
    outcome('update', 'success', `${r.from === r.c6 ? 'Flashed again' : 'Updated'}. The WiFi chip confirmed version ${r.c6}.`, next);
  } else if (r.status === 'current' || r.status === 'newer') {
    outcome('update', 'success', r.status === 'current' ? `The WiFi chip already has version ${r.c6}.` : `The WiFi chip has version ${r.c6}, which is newer than this page’s.`, `Nothing was changed on it. ${next}`);
  } else {
    const [title, advice] = FAILURES[r.step] || ['The update failed.', 'Unplug the board for a few seconds and try again.'];
    outcome('update', 'danger', title, advice, `Details: ${r.step}, ${r.error}. The log is below.`);
  }
}

// ---------- Backup and restore ----------

async function saveBackup() {
  const all = new Uint8Array(chip.flash), started = Date.now();
  const caption = (done) => {
    const left = done ? Math.ceil((Date.now() - started) / done * (all.length - done) / 60000) : 0;
    return `Reading the ESP32-P4’s program …${left ? ` About ${left} min left.` : ''}`;
  };
  progress(caption(0), 0);
  let at = 0;
  for (let failures = 0; at < all.length;) {
    try {
      await withLoader(async (loader) => {
        await sameBoard(loader);
        while (at < all.length) {
          const part = await loader.readFlash(at, Math.min(BLOCK, all.length - at),
            (_, done) => progress(caption(at + done), 100 * (at + done) / all.length));
          all.set(part, at);
          at += part.length;
          failures = 0;
        }
      });
    } catch (e) {
      // a damaged piece leaves the chip's loader in the middle of its answer: connect afresh for the next try
      if (e instanceof StepError || ++failures === 4) throw e;
      addLog(`\nreading at ${at} failed, trying again: ${e.message || e}\n`);
      await sleep(500);
    }
  }
  backup = all;
  backupSettled = true;
  backupName = `esp32-p4-backup-${chip.mac.replaceAll(':', '')}.bin`;
  const url = URL.createObjectURL(new Blob([all]));
  Object.assign(document.createElement('a'), { href: url, download: backupName }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  outcome('backup', 'success', `Saved as ${backupName}.`, 'Check that the file is in your downloads. This page also keeps a copy until you close it.');
}

async function restore(data, name) {
  if (data.length > chip.flash) throw new StepError('This file is larger than the board’s flash.', 'Choose the backup of this board. Nothing was changed.');
  if (data[0x2000] !== 0xe9) throw new StepError('This file isn’t a backup of an ESP32-P4.', 'Choose a file saved by this page. Nothing was changed.');
  const caption = 'Restoring the program on the ESP32-P4 …';
  progress(caption, 0);
  await withLoader(async (loader) => {
    await sameBoard(loader);
    await write(loader, data, caption);
  });
  await restartBoard();
  outcome('restore', 'success', `Restored ${name}. The board has restarted with it.`);
}

// ---------- Buttons ----------

$('#connect').addEventListener('click', () => run('connect', async () => {
  try {
    port = await navigator.serial.requestPort();
  } catch (e) {
    if (e.name === 'NotFoundError') return outcome('connect', 'secondary', 'No port chosen.');
    throw e;
  }
  chip = null;
  backup = null;
  backupSettled = updated = false;
  offerForce(false);
  for (const s of ['backup', 'update', 'restore']) outcome(s, 'secondary', '');
  progress('Connecting …');
  chip = await withLoader(identify);
  outcome('connect', 'success', `ESP32-P4 revision ${revText(chip.rev)} with ${chip.flashText} of flash.`);
}));
$('#backup').addEventListener('click', () => run('backup', saveBackup));
$('#skip-backup').addEventListener('click', () => {
  backupSettled = true;
  outcome('backup', 'secondary', 'Skipped. The program on the ESP32-P4 will be lost.');
  refresh();
});
$('#agree').addEventListener('change', refresh);
$('#update').addEventListener('click', () => run('update', update));
$('#restore').addEventListener('click', () => run('restore', () => restore(backup, backupName)));
$('#skip-restore').addEventListener('click', () => outcome('restore', 'secondary', 'Skipped. The ESP32-P4 still has the temporary program. Flash your own project next.'));
$('#restore-from-file').addEventListener('click', () => $('#restore-file').click());
$('#restore-file').addEventListener('change', (e) => {
  const [file] = e.target.files;
  e.target.value = '';
  if (file) run('restore', async () => restore(new Uint8Array(await file.arrayBuffer()), file.name));
});
$('#save-log').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob(log, { type: 'text/plain' }));
  Object.assign(document.createElement('a'), { href: url, download: 'p4-c6-updater-log.txt' }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});
window.addEventListener('beforeunload', (e) => { if (busy) e.preventDefault(); });

$('#unsupported').hidden = 'serial' in navigator;
try {
  manifest = await (await fetch('manifest.json')).json();
  $('#version').textContent = manifest.version;
  for (const el of document.querySelectorAll('.target')) el.textContent = manifest.c6Version;
} catch (e) {
  outcome('connect', 'danger', 'The page is incomplete: the firmware list is missing.', 'Reload the page.');
}
refresh();
