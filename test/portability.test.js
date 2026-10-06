'use strict';

/* =================================================================
   portability.test.js - the pieces that let song-ingest run on the
   cloud VM as well as the Mac: config overlay, notify(), the OCR
   backends (Cloud Vision cap, tesseract low-trust rule, fallbacks),
   the journal signal source and processedIds pruning.

   No network, no real OCR engine, no signal-cli: every external call
   goes through an injected fake.

   Run:  node test/portability.test.js
   ================================================================= */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ingest = require('../ingest.js');
const configLib = require('../lib/config.js');
const ocrLib = require('../lib/ocr.js');
const notifyLib = require('../lib/notify.js');
const H = require('./helpers.js');

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'portability-test-'));
const FIX = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); console.log('  ok  - ' + msg); passed++; }

function writeJson(name, obj) {
  const f = path.join(SCRATCH, name);
  fs.writeFileSync(f, JSON.stringify(obj, null, 2));
  return f;
}

function makeStubClient() {
  const calls = { get: [], patch: [] };
  return {
    calls: calls,
    getDoc: async (c, id) => { calls.get.push([c, id]); return null; },
    patchDoc: async (c, id, fields) => { calls.patch.push([c, id, fields]); }
  };
}

function jsonRes(status, body) {
  return { ok: status >= 200 && status < 300, status: status, json: async () => body };
}

/** A worship envelope with one image attachment stored at imgPath. */
function imageEnvelope(ts, body, imgPath) {
  const env = JSON.parse(JSON.stringify(FIX('worship-group.json')));
  env.envelope.timestamp = ts;
  env.envelope.dataMessage.timestamp = ts;
  env.envelope.dataMessage.message = body;
  env.envelope.dataMessage.attachments = [{ contentType: 'image/jpeg', id: 'att-' + ts, storedFilename: imgPath }];
  return env;
}

async function main() {
  /* ---------------- lib/config.js ---------------- */
  const base = writeJson('base.json', { a: 1, nested: { x: 1, y: 2 }, list: [1, 2], tees: [{ name: 't' }] });
  const over = writeJson('over.json', { nested: { y: 3 }, list: [9], tees: [], extra: 'z' });
  const merged = configLib.loadConfig({ configFile: base, overlayFile: over, env: {} });
  ok(merged.a === 1 && merged.nested.x === 1 && merged.nested.y === 3,
    'config: overlay merges nested objects key by key');
  ok(JSON.stringify(merged.list) === '[9]' && merged.tees.length === 0 && merged.extra === 'z',
    'config: overlay arrays replace, new keys are added');
  const viaEnv = configLib.loadConfig({ env: { SONG_INGEST_CONFIG: base, SONG_INGEST_CONFIG_OVERLAY: over } });
  ok(viaEnv.nested.y === 3, 'config: SONG_INGEST_CONFIG and SONG_INGEST_CONFIG_OVERLAY are honored');
  ok(configLib.resolveDataDir({ env: { SONG_INGEST_DATA_DIR: '/x' } }, {}, '/repo') === '/x' &&
     configLib.resolveDataDir({ env: {} }, {}, '/repo') === '/repo',
    'config: data dir from SONG_INGEST_DATA_DIR, else the repo');

  /* ---------------- lib/notify.js ---------------- */
  const calls = [];
  const fakeSpawn = (bin, args, o) => { calls.push({ bin, args, o }); return { status: 0 }; };
  const mac = notifyLib.notify('T', 'hello "q"', { platform: 'darwin', spawn: fakeSpawn });
  ok(mac.ok && mac.via === 'osascript' && calls[0].bin === 'osascript' && /display notification/.test(calls[0].args[1]),
    'notify: darwin uses osascript');
  calls.length = 0;
  const none = notifyLib.notify('T', 'm', { platform: 'linux', spawn: fakeSpawn, env: {}, secretFile: '/nonexistent' });
  ok(!none.ok && none.via === 'none' && calls.length === 0, 'notify: linux without an ntfy URL is a quiet no-op');
  const URL_ = 'https://ntfy.example.invalid/secret-topic';
  const lin = notifyLib.notify('T', 'm', { platform: 'linux', spawn: fakeSpawn, ntfyUrl: URL_ });
  ok(lin.ok && lin.via === 'ntfy' && calls[0].bin === 'curl', 'notify: linux sends through ntfy with curl');
  ok(!calls[0].args.join(' ').includes('secret-topic') && calls[0].o.input.includes('secret-topic'),
    'notify: the ntfy topic goes to curl on stdin, never in argv');
  const credDir = fs.mkdtempSync(path.join(SCRATCH, 'cred-'));
  fs.writeFileSync(path.join(credDir, 'ntfy_url'), URL_ + '\n');
  ok(notifyLib.resolveNtfyUrl({ env: { CREDENTIALS_DIRECTORY: credDir } }) === URL_,
    'notify: reads the topic from the systemd credentials directory');

  /* ---------------- lib/ocr.js ---------------- */
  const img = path.join(SCRATCH, 'img.jpg');
  fs.writeFileSync(img, Buffer.from('fake image bytes'));
  const counter = path.join(SCRATCH, 'ocr', 'gcv-usage.json');
  const gcvCfg = cap => ({ ocr: { backends: ['gcv', 'tesseract'], gcv: { counterFile: counter, monthlyCap: cap } } });
  const logs = [];
  const log = m => logs.push(m);

  ok(JSON.stringify(ocrLib.resolveBackends({ ocrCmd: ['py', 'ocr.py'] })) === '["apple-vision"]' &&
     JSON.stringify(ocrLib.resolveBackends({})) === '["tesseract"]',
    'ocr: old ocrCmd means apple-vision (the Mac is unchanged); nothing configured means tesseract');

  const visionCalls = [];
  const gcvFetch = async (url, init) => {
    if (/metadata/.test(url)) {
      assert.strictEqual(init.headers['Metadata-Flavor'], 'Google');
      return jsonRes(200, { access_token: 'tok' });
    }
    visionCalls.push(JSON.parse(init.body));
    return jsonRes(200, { responses: [{ fullTextAnnotation: { text: '15\n20\n' } }] });
  };
  const r1 = await ocrLib.ocrImage(gcvCfg(2), img, log, { fetch: gcvFetch });
  ok(r1.ok && r1.engine === 'gcv' && r1.text === '15\n20\n' && r1.lowTrust === false,
    'ocr gcv: text from DOCUMENT_TEXT_DETECTION, trusted');
  ok(visionCalls[0].requests[0].features[0].type === 'DOCUMENT_TEXT_DETECTION' &&
     visionCalls[0].requests[0].image.content === Buffer.from('fake image bytes').toString('base64'),
    'ocr gcv: sends the image inline with DOCUMENT_TEXT_DETECTION');
  ok(logs.some(l => /^OCR ok engine=gcv chars=5 /.test(l)), 'ocr: a success line is logged with engine and length');

  await ocrLib.ocrImage(gcvCfg(2), img, log, { fetch: gcvFetch });
  const tessSpawn = (bin, args) => {
    assert.strictEqual(args[1], 'stdout');
    return { status: 0, stdout: '#14\n15\n' };
  };
  const notified = [];
  const r3 = await ocrLib.ocrImage(gcvCfg(2), img, log,
    { fetch: gcvFetch, spawn: tessSpawn, notify: (t, m) => notified.push(m) });
  ok(visionCalls.length === 2, 'ocr gcv cap: the third image of the month makes no Vision call (cap 2)');
  ok(r3.ok && r3.engine === 'tesseract' && r3.lowTrust === true, 'ocr gcv cap: falls back to tesseract, marked low trust');
  ok(notified.length === 1 && logs.some(l => /gcv STOP/.test(l)), 'ocr gcv cap: one alert and one STOP log line');
  await ocrLib.ocrImage(gcvCfg(2), img, log, { fetch: gcvFetch, spawn: tessSpawn, notify: (t, m) => notified.push(m) });
  ok(notified.length === 1, 'ocr gcv cap: the alert is not repeated for later images');
  const st = JSON.parse(fs.readFileSync(counter, 'utf8'));
  ok(st.count === 2 && st.month === ocrLib.monthKey(Date.now()), 'ocr gcv cap: counter file holds this month and the count');
  // Next month resets.
  const nextMonth = Date.now() + 40 * 86400000;
  const r4 = await ocrLib.ocrImage(gcvCfg(2), img, log, { fetch: gcvFetch, now: () => nextMonth });
  ok(r4.engine === 'gcv', 'ocr gcv cap: a new month starts a new count');

  const failFetch = async url => (/metadata/.test(url) ? jsonRes(200, { access_token: 't' }) : jsonRes(503, {}));
  const counter2 = path.join(SCRATCH, 'ocr2', 'c.json');
  const r5 = await ocrLib.ocrImage({ ocr: { backends: ['gcv', 'tesseract'], gcv: { counterFile: counter2 } } },
    img, log, { fetch: failFetch, spawn: tessSpawn });
  ok(r5.engine === 'tesseract' && logs.some(l => /OCR fail engine=gcv .*vision HTTP 503/.test(l)),
    'ocr: a Vision error is logged and falls through to tesseract');
  const r6 = await ocrLib.ocrImage({ ocr: { backends: ['tesseract'] } }, img, log,
    { spawn: () => ({ status: 1, stderr: 'boom' }) });
  ok(r6.ok === false && r6.text === '' && logs.some(l => /OCR fail engine=tesseract .*exit 1: boom/.test(l)),
    'ocr: every backend failing returns empty text and logs why (never throws)');
  const r7 = await ocrLib.ocrImage({ ocrCmd: ['/py', '/ocr.py'] }, img, log,
    { spawn: (bin, args) => ({ status: 0, stdout: bin === '/py' && args[1] === img ? 'apple text' : '' }) });
  ok(r7.engine === 'apple-vision' && r7.text === 'apple text', 'ocr: apple-vision runs the configured ocrCmd with the image');

  /* ---------------- shared copy check ---------------- */
  const caCopy = path.join(__dirname, '..', '..', 'church-announcements', 'ocr-backend.js');
  if (fs.existsSync(caCopy)) {
    ok(fs.readFileSync(caCopy, 'utf8') === fs.readFileSync(path.join(__dirname, '..', 'lib', 'ocr.js'), 'utf8'),
      'ocr: church-announcements/ocr-backend.js is byte-identical (sibling checkout found)');
  }

  /* ---------------- processedIds pruning ---------------- */
  const now = Date.now();
  const stp = { processedIds: { old: now - 200 * 86400000, recent: now - 10 * 86400000, weird: 'x' } };
  ok(ingest.pruneProcessedIds(stp, now, 180) === 1 && !stp.processedIds.old && stp.processedIds.recent && stp.processedIds.weird,
    'state: processedIds older than 180 days are pruned, others kept');

  /* ---------------- journal source ---------------- */
  const JOURNAL = path.join(SCRATCH, 'journal', 'songs');
  fs.mkdirSync(JOURNAL, { recursive: true });
  const DATA = path.join(SCRATCH, 'data');
  const RECORD = path.join(DATA, 'record.jsonl');
  const jcfg = Object.assign(H.baseConfig(), {
    signalSource: 'journal', journalDir: JOURNAL, recordFile: RECORD,
    lvZion: { enabled: false },
    ocr: { backends: ['tesseract'], tesseract: { bin: 'fake-tesseract' } }
  });
  const JCFG = writeJson('journal-config.json', jcfg);

  const tessImg = path.join(SCRATCH, 'tess.jpg');
  fs.writeFileSync(tessImg, 'x');
  // 2026-08-08 is a Saturday.
  const sat = Date.parse('2026-08-08T18:00:00Z');
  fs.writeFileSync(path.join(JOURNAL, '0001-a.json'), JSON.stringify(imageEnvelope(sat, '', tessImg)));
  fs.writeFileSync(path.join(JOURNAL, '0002-b.json'), JSON.stringify(FIX('unrelated-group.json')));
  fs.writeFileSync(path.join(JOURNAL, '0003-c.json'), '{not json');

  const jclient = makeStubClient();
  const tessDeps = { spawn: () => ({ status: 0, stdout: '#14\n15\n20\n' }) };
  const dry = await ingest.run({ configFile: JCFG, overlayFile: null, dataDir: DATA, client: jclient, dryRun: true, ocrDeps: tessDeps });
  ok(dry.processed === 1, 'journal dry-run: the worship envelope was processed');
  ok(fs.readdirSync(JOURNAL).length === 0, 'journal dry-run: the songs dir is left empty (no path-unit loop)');
  ok(fs.readdirSync(JOURNAL + '-dry-run').length === 1 && fs.readdirSync(JOURNAL + '-bad').length === 1,
    'journal dry-run: processed file moved to <dir>-dry-run, bad JSON to <dir>-bad, non-target dropped');
  ok(jclient.calls.patch.length === 0, 'journal dry-run: no Firestore writes');
  const recs = fs.readFileSync(RECORD, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const parseRec = recs.find(r => r.kind === 'parse');
  ok(JSON.stringify(parseRec.songs) === '["014"]' && parseRec.serviceId === '2026-08-08_morning',
    'tesseract rule: only "#14" counts; the bare 15 and 20 from tesseract are rejected');
  ok(recs.some(r => r.kind === 'ocr' && r.engine === 'tesseract' && r.chars > 0),
    'record file: one OCR line with engine and length for the shadow diff');

  // Live journal run: the file is deleted after a successful write.
  fs.writeFileSync(path.join(JOURNAL, '0004-d.json'), JSON.stringify(FIX('worship-group.json')));
  const lclient = makeStubClient();
  const live = await ingest.run({ configFile: JCFG, overlayFile: null, dataDir: DATA, client: lclient, dryRun: false, ocrDeps: tessDeps });
  ok(live.processed === 1 && lclient.calls.patch.length > 0, 'journal live: the message was written to Firestore');
  ok(fs.readdirSync(JOURNAL).length === 0, 'journal live: the journal file is deleted once processed');
  const lstate = JSON.parse(fs.readFileSync(path.join(DATA, 'state.json'), 'utf8'));
  ok(Object.keys(lstate.processedIds).length === 1, 'journal live: the message id is recorded in the data dir state');
  ok(fs.existsSync(path.join(DATA, 'ingest.log')) && !fs.existsSync(path.join(__dirname, '..', 'state.json')),
    'data dir: log and state live in the data dir, not the repo');

  const bad = await ingest.run({ configFile: writeJson('bad.json', Object.assign({}, jcfg, { signalSource: 'pigeon' })),
    overlayFile: null, dataDir: DATA, client: makeStubClient(), dryRun: true });
  ok(bad.error === 'bad signalSource', 'journal: an unknown signalSource is refused with a log line');

  console.log('\nAll ' + passed + ' assertions passed.');
}

main().then(() => {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
  process.exit(0);
}).catch(e => {
  console.error('\nTEST FAILURE: ' + e.message + '\n' + (e.stack || ''));
  fs.rmSync(SCRATCH, { recursive: true, force: true });
  process.exit(1);
});
