// Node 22.12+ and @napi-rs/canvas@0.1.100. See ci.yml for an isolated install.
// This exercises production JS with a small DOM and storage adapter. Real camera,
// browser persistence and the iOS share sheet still need device-level testing.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { resolveObjectURL } = require('node:buffer');
const { setTimeout: delay } = require('node:timers/promises');
const { createCanvas, ImageData, loadImage } = require('@napi-rs/canvas');

const markup = ['../index.html', 'selftest.html']
  .map(file => readFileSync(join(__dirname, file), 'utf8')).join('\n');
const nodes = new Map();
let download;
let downloads = 0;
class Element extends EventTarget {
  constructor(id) {
    super();
    this.id = id;
    this.style = {};
    const classes = new Set();
    this.classList = {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    };
  }
  set textContent(value) {
    this.innerHTML = '';
    this.text = value;
  }
  get textContent() { return this.text; }
  click() {
    if (this.disabled) return;
    if (this.download) {
      downloads++;
      download = resolveObjectURL(this.href);
    }
    this.dispatchEvent(new Event('click'));
  }
  appendChild(child) {
    if (this.id === 'results') console.log(child.innerHTML.replace(/<\/?[a-z][^>]*>/gi, ' '));
  }
  querySelectorAll() { return []; }
  querySelector() { return new Element(); }
  setAttribute() {}
  append() {}
  remove() {}
}
function el(id) {
  assert.ok(markup.includes('id="' + id + '"'), 'Missing element #' + id);
  if (!nodes.has(id)) nodes.set(id, new Element(id));
  return nodes.get(id);
}
globalThis.window = {};
globalThis.ImageData = ImageData;
globalThis.document = {
  body: new Element(),
  getElementById: el,
  createElement: type => type === 'canvas' ? createCanvas(1, 1) : new Element(),
  createTextNode: text => text,
};
Object.defineProperty(globalThis, 'navigator', { value: {} });

// Model async completion of reads/writes for a new, empty scan session.
function request(result) {
  const req = { result };
  setImmediate(() => req.onsuccess());
  return req;
}
const saved = new Map();
const database = {
  transaction() {
    const tx = {
      objectStore: () => ({
        getAll: () => request([...saved.values()]),
        put: page => saved.set(page.id, page),
      }),
    };
    setImmediate(() => tx.oncomplete?.());
    return tx;
  },
};
globalThis.indexedDB = { open: () => request(database) };

async function until(check, label) {
  const deadline = Date.now() + 60000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Timeout waiting for ' + label);
    await delay(10);
  }
}

function assertBlocked() {
  assert.equal(el('btn-share-ios').disabled, true, 'Share allowed before PDF ready');
  assert.equal(el('btn-download-pdf').disabled, true, 'Download allowed before PDF ready');
  const before = downloads;
  el('btn-download-pdf').click();
  el('btn-share-ios').click();
  assert.equal(downloads, before);
}

async function readDownload(pagesExpected, imagesExpected) {
  await until(() => el('pdf-ready-box').innerHTML?.includes('ready-dot'), 'PDF ready');
  download = undefined;
  el('btn-download-pdf').click();
  assert.equal(download?.type, 'application/pdf', 'Missing PDF download');
  const data = Buffer.from(await download.arrayBuffer()).toString('latin1');
  assert.ok(data.startsWith('%PDF-') && data.trimEnd().endsWith('%%EOF'));
  const pages = Number(data.match(/\/Type \/Pages \/Count (\d+)/)?.[1]);
  assert.equal(pages, (data.match(/\/Type \/Page\b/g) || []).length);
  const images = (data.match(/\/Subtype \/Image\b/g) || []).length;
  assert.deepEqual({ pages, images }, { pages: pagesExpected, images: imagesExpected });
  return data;
}

// A missing image replaced with a duplicate could still pass a page count check.
async function checkOrder(data) {
  let next = 0;
  for (const page of saved.values()) {
    if (page.isBlank) continue;
    const bytes = Buffer.from(await page.processedBlob.arrayBuffer()).toString('latin1');
    const pos = data.indexOf(bytes, next);
    assert.ok(pos >= next, 'Scan missing or out of order in PDF');
    next = pos + bytes.length;
  }
}

async function batchTest() {
  // Hold the second image so exporting after the first page is deterministic.
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  let decodes = 0;
  globalThis.createImageBitmap = async blob => {
    if (++decodes === 2) await gate;
    return loadImage(Buffer.from(await blob.arrayBuffer()));
  };
  await import('../src/app.js');
  await until(() => el('scan-count').textContent === '0', 'empty scanner');
  const canvas = createCanvas(300, 400);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#444';
  ctx.fillRect(0, 0, 300, 400);
  ctx.fillStyle = 'white';
  ctx.fillRect(30, 30, 240, 340);
  const input = el('input-batch-files');
  input.files = Array.from({ length: 10 }, (_, i) => {
    ctx.fillStyle = 'black';
    ctx.fillRect(45, 40 + i * 30, 200, 8);
    return new Blob([canvas.toBuffer('image/jpeg')], { type: 'image/jpeg' });
  });
  input.dispatchEvent(new Event('change'));
  await until(() => decodes === 2, 'second page');
  assert.equal(el('scan-count').textContent, '1');
  el('btn-go-review').click();
  el('btn-go-export').click();
  assertBlocked();
  resume();
  await until(() => el('queue-pill').classList.contains('hidden'), 'end of import');
  assert.equal(saved.size, 10);
  assert.equal(el('scan-count').textContent, '10');
  const early = await readDownload(10, 10);
  el('btn-download-pdf').click();
  assert.equal(downloads, 1, 'Repeated tap downloaded a second copy');
  await checkOrder(early);
  console.log('PASS: early entry waited for 10 ordered scans and ignored a duplicate tap.');

  el('btn-back-review').click();
  assertBlocked();
  el('btn-go-export').click();
  const complete = await readDownload(10, 10);
  await checkOrder(complete);
  console.log('PASS: completed batch reopened with all 10 ordered scans.');

  // Stop the last read from a native-size build. Start a second A4 build, then
  // finish the superseded read last. Its result must never overwrite the A4 PDF.
  const lastBlob = [...saved.values()].at(-1).processedBlob;
  const originalRead = lastBlob.arrayBuffer.bind(lastBlob);
  let unblock;
  const suspended = new Promise(resolve => { unblock = resolve; });
  let started = false;
  lastBlob.arrayBuffer = async () => {
    const data = await originalRead();
    delete lastBlob.arrayBuffer;
    started = true;
    await suspended;
    return data;
  };
  el('btn-mode-native').click();
  assertBlocked();
  await until(() => started, 'suspended PDF read');
  el('btn-mode-a4').click();
  await until(() => !el('btn-download-pdf').disabled, 'replacement A4 PDF');
  unblock();
  await delay(0);
  const a4 = await readDownload(10, 10);
  assert.equal(a4.match(/\/MediaBox \[0 0 595\.28 841\.89\]/g)?.length, 10);
  console.log('PASS: a slow, superseded layout build cannot replace a newer PDF.');

  el('btn-qual-std').click();
  assertBlocked();
  const compact = await readDownload(10, 10);
  assert.ok(compact !== a4, 'Light mode reused the original PDF');
  el('btn-qual-high').click();
  assertBlocked();
  await checkOrder(await readDownload(10, 10));
  console.log('PASS: light mode recompressed the copy, and high mode restored original JPEGs.');

  // Simulate one more image arriving while the export screen is already open.
  input.files = [input.files[0]];
  input.dispatchEvent(new Event('change'));
  assertBlocked();
  await checkOrder(await readDownload(12, 11));
  assert.match(el('even-page-hint').textContent, /11.*12/);
  el('chk-pad-even').checked = false;
  el('chk-pad-even').dispatchEvent(new Event('change'));
  assertBlocked();
  await readDownload(11, 11);
  console.log('PASS: a late page invalidated the PDF and the duplex setting rebuilt it.');

  // A second tap while sharing must not double-send. If the old share fails
  // after a change, downloading either version as a fallback would be wrong.
  let failShare;
  let calls = 0;
  navigator.canShare = () => true;
  navigator.share = ({ files }) => {
    calls++;
    assert.equal(files[0].type, 'application/pdf');
    return new Promise((_, reject) => { failShare = reject; });
  };
  const before = downloads;
  el('btn-mode-native').click();
  await until(() => !el('btn-share-ios').disabled, 'native size PDF');
  el('btn-share-ios').click();
  assertBlocked();
  assert.equal(calls, 1);
  el('btn-mode-a4').click();
  failShare(new Error('Simulated share failure'));
  await until(() => !el('btn-share-ios').disabled, 'share failure recovery');
  assert.equal(downloads, before, 'Obsolete share triggered a stale download');
  console.log('PASS: no duplicate share and no stale fallback download.');

  // An unreadable import must not silently present a successful partial file.
  const oldDecode = globalThis.createImageBitmap;
  const bad = new Blob(['bad'], { type: 'image/jpeg' });
  const expectedError = new Error('Simulated unreadable scan');
  const logError = console.error;
  try {
    console.error = (...args) => {
      if (!args.includes(expectedError)) logError(...args);
    };
    globalThis.createImageBitmap = async blob => {
      if (blob === bad) throw expectedError;
      return oldDecode(blob);
    };
    input.files = [bad];
    input.dispatchEvent(new Event('change'));
    assertBlocked();
    await until(() => !el('btn-accept-pages').classList.contains('hidden'), 'partial export warning');
    assertBlocked();
  } finally {
    console.error = logError;
    globalThis.createImageBitmap = oldDecode;
  }
  el('btn-accept-pages').click();
  await checkOrder(await readDownload(11, 11));
  console.log('PASS: failed import required acknowledgement and kept all completed scans.');
}

async function run() {
  await import('./selftest.js');
  await until(() => window.__SELFTEST_SUMMARY__, 'self-test summary');
  const { passed, total, allPassed } = window.__SELFTEST_SUMMARY__;
  assert.ok(total >= 8 && allPassed && passed === total, passed + '/' + total + ' self-tests passed');
  console.log('PASS: ' + passed + '/' + total + ' image and PDF self-tests.');
  await batchTest();
}
run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
