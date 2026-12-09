'use strict';

/* =================================================================
   lvzion.test.js — tests for the LV Zion dual-write (Section 9).

   Plain node script, no test framework, same shape as tee.test.js.
   Exercises the REAL run() path with injected fixtures, a stub
   Firestore client and an injected fetch, plus direct unit calls to
   the outbox and parity helpers. Exits non-zero on failure.

   The assertions that matter most are the ones about what happens
   when LV Zion is BROKEN. This daemon is the sole reader of the
   worship Signal group and carries the tee that feeds
   ~/tools/church-announcements; a second write target that can take
   either of those down would be worse than no second write target.

   Run:  node test/lvzion.test.js   (from the song-ingest dir)
   ================================================================= */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const ingest = require('../ingest.js');
const lvzion = require('../lvzion.js');

const ACCOUNT = '+15550100001';
const ANN_GROUP = 'FAKEannouncementsGROUPidAAAAAAAAAAAAAAAAAAA=';

const FIX = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

/* ---------- scratch workspace ---------- */
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'lvzion-test-'));
const TEE_DIR = path.join(SCRATCH, 'church-announcements-inbox');
const OUTBOX = path.join(SCRATCH, 'outbox');

// Fixture config (test/helpers.js): never the real config.json.
const baseCfg = require('./helpers.js').baseConfig();

/** A config with the tee redirected to scratch and LV Zion pointed nowhere real. */
function writeConfig(name, lvOverrides) {
  const cfg = Object.assign({}, baseCfg, {
    tees: [{ name: 'church-announcements', dir: TEE_DIR, groupIds: [ANN_GROUP], noteToSelf: true }]
  });
  if (lvOverrides === null) {
    delete cfg.lvZion;
  } else {
    cfg.lvZion = Object.assign({}, baseCfg.lvZion, {
      url: 'https://example.invalid/api/internal/song-ingest',
      outboxDir: OUTBOX,
      timeoutMs: 2000
    }, lvOverrides || {});
  }
  const file = path.join(SCRATCH, name);
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  return file;
}

const CFG_OK = writeConfig('config-ok.json', {});
const CFG_NO_LV = writeConfig('config-nolv.json', null);

function makeStubClient() {
  const calls = { get: [], patch: [] };
  return {
    calls: calls,
    getDoc: async (c, id) => { calls.get.push([c, id]); return null; },
    patchDoc: async (c, id, fields) => { calls.patch.push([c, id, fields]); }
  };
}

/** A fetch stand-in that answers however the test needs, and records calls. */
function makeFetch(responder) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: url, init: init, body: JSON.parse(init.body) });
    return responder(calls.length, calls[calls.length - 1]);
  };
  impl.calls = calls;
  return impl;
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status: status, json: async () => body };
}

function okBody(overrides) {
  return Object.assign({
    ok: true, schemaVersion: 1030, setlistId: 'x', created: true, status: 'sung',
    songs: [], historyAdded: [], historyRows: 0, stats: []
  }, overrides || {});
}

function teedFiles() {
  if (!fs.existsSync(TEE_DIR)) return [];
  return fs.readdirSync(TEE_DIR).filter(f => f.endsWith('.json'));
}

function outboxFiles(dir) {
  const d = dir || OUTBOX;
  try { return fs.readdirSync(d).filter(f => f.endsWith('.json')); }
  catch (_e) { return []; }
}

function freshState(name) {
  const file = path.join(SCRATCH, name);
  fs.writeFileSync(file, JSON.stringify({ processedIds: {}, lastReceiveAt: 0 }));
  return file;
}

function clearOutbox() {
  fs.rmSync(OUTBOX, { recursive: true, force: true });
  fs.rmSync(path.join(SCRATCH, 'LV_ZION_STUCK'), { force: true });
}

const TOKEN = 'test-token-0123456789-0123456789-0123456789';

/**
 * `run()` deliberately DELETES the token from process.env once it has been
 * read, so signal-cli and the Python OCR subprocess never inherit it. Each
 * test therefore has to put it back, which is itself the assertion below.
 */
function runIngest(opts) {
  process.env.LV_ZION_SONG_INGEST_TOKEN = TOKEN;
  return ingest.run(Object.assign({ dataDir: SCRATCH }, opts));
}

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); console.log('  ok  - ' + msg); passed++; }

/* ================================================================= */
async function main() {

  /* ---- configure(): the dual-write is off unless everything is present ---- */
  const noSection = lvzion.configure({}, SCRATCH);
  ok(noSection.enabled === false && /no lvZion section/.test(noSection.disabledReason),
    'configure: no lvZion section -> disabled, with a reason');

  const noToken = lvzion.configure(
    { lvZion: { url: 'https://x.invalid', tokenEnv: 'LV_ZION_TOKEN_ABSENT_FOR_TEST' } },
    SCRATCH);
  ok(noToken.enabled === false && /token/.test(noToken.disabledReason),
    'configure: no token -> disabled, with a reason (never silently on)');

  const turnedOff = lvzion.configure(
    { lvZion: { enabled: false, url: 'https://x.invalid' } }, SCRATCH);
  ok(turnedOff.enabled === false && /enabled is false/.test(turnedOff.disabledReason),
    'configure: enabled:false -> disabled');

  process.env.LV_ZION_SONG_INGEST_TOKEN = TOKEN;
  const live = lvzion.configure(JSON.parse(fs.readFileSync(CFG_OK, 'utf8')), SCRATCH);
  ok(live.enabled === true && live.token.length >= 32 && live.outboxDir === OUTBOX,
    'configure: url + token -> enabled, outbox resolved');

  /* ---- postSetlist(): the four outcomes, and it never throws ---- */
  const okRes = await lvzion.postSetlist(live, { setlistId: 'a' },
    makeFetch(() => jsonResponse(200, okBody({ setlistId: 'a' }))));
  ok(okRes.ok === true && okRes.result.setlistId === 'a', 'postSetlist: 200 -> ok');

  const refused = await lvzion.postSetlist(live, { setlistId: 'a' },
    makeFetch(() => jsonResponse(422, { error: { code: 'invalid_date', message: 'no' } })));
  ok(refused.kind === 'rejected' && refused.code === 'invalid_date',
    'postSetlist: 422 -> rejected (LV Zion read it and refused), carrying the code');

  const down = await lvzion.postSetlist(live, { setlistId: 'a' },
    makeFetch(() => jsonResponse(503, { error: { code: 'song_ingest_unavailable' } })));
  ok(down.kind === 'retry',
    'postSetlist: 503 (migration not applied) -> retry, so the message is kept');

  const limited = await lvzion.postSetlist(live, { setlistId: 'a' },
    makeFetch(() => jsonResponse(429, { error: { code: 'rate_limited' } })));
  ok(limited.kind === 'retry', 'postSetlist: 429 -> retry, not a refusal');

  for (const status of [401, 403, 404]) {
    const held = await lvzion.postSetlist(live, { setlistId: 'a' },
      makeFetch(() => jsonResponse(status, { error: { code: 'unauthorized' } })));
    ok(held.kind === 'held',
      'postSetlist: ' + status + ' -> HELD, never rejected — a rotated token must ' +
      'not bury a real worship service');
  }

  const badRequest = await lvzion.postSetlist(live, { setlistId: 'a' },
    makeFetch(() => jsonResponse(400, { error: { code: 'invalid_json' } })));
  ok(badRequest.kind === 'rejected', 'postSetlist: 400 -> rejected');

  const noFollow = await lvzion.postSetlist(live, { setlistId: 'a' },
    makeFetch((_n, call) => {
      // A redirect across origins strips Authorization; refusing to follow it
      // turns that into a loud retryable error rather than a silent 401.
      if (call.init.redirect !== 'error') throw new Error('redirects must not be followed');
      return jsonResponse(200, okBody());
    }));
  ok(noFollow.ok === true, 'postSetlist: the request sets redirect:error');

  const exploded = await lvzion.postSetlist(live, { setlistId: 'a' },
    makeFetch(() => { throw new Error('getaddrinfo ENOTFOUND'); }));
  ok(exploded.kind === 'retry' && !/Bearer/.test(exploded.error || ''),
    'postSetlist: a throwing fetch is caught and returned as retry');

  const htmlError = await lvzion.postSetlist(live, { setlistId: 'a' },
    makeFetch(() => ({ ok: false, status: 502, json: async () => { throw new Error('not json'); } })));
  ok(htmlError.kind === 'retry' && htmlError.code === 'http_502',
    'postSetlist: a non-JSON gateway error is retry, not a crash');

  const lying = await lvzion.postSetlist(live, { setlistId: 'a' },
    makeFetch(() => jsonResponse(200, { setlistId: 'a' })));
  ok(lying.ok === false, 'postSetlist: a 200 without ok:true is NOT treated as a success');

  /* ---- the token never appears in a log line ---- */
  ok(!/test-token/.test(lvzion.scrub('Authorization: Bearer test-token-abc failed')),
    'scrub: a bearer token is redacted before it can reach the log');

  /* ---- parityReport() ---- */
  const matched = lvzion.parityReport(
    { songs: ['001', '002'], changedStats: ['001', '002'], date: '2026-08-08',
      firestoreCounts: { '001': 3, '002': 1 } },
    { songs: ['001', '002'], historyAdded: ['002', '001'], date: '2026-08-08',
      stats: [{ songKey: '001', timesSung: 3 }, { songKey: '002', timesSung: 1 }] });
  ok(matched.ok === true && /songs:match date:match history:match counters:match/.test(matched.line),
    'parityReport: identical state -> ok, all four claims match');

  const behind = lvzion.parityReport(
    { songs: ['001'], changedStats: ['001'], firestoreCounts: { '001': 11 } },
    { songs: ['001'], historyAdded: ['001'], stats: [{ songKey: '001', timesSung: 1 }] });
  ok(behind.ok === true && /counters:1 behind/.test(behind.line),
    'parityReport: LV Zion behind before the history import -> reported, NOT a failure');

  const ahead = lvzion.parityReport(
    { songs: ['001'], changedStats: ['001'], firestoreCounts: { '001': 1 } },
    { songs: ['001'], historyAdded: ['001'], stats: [{ songKey: '001', timesSung: 4 }] });
  ok(ahead.ok === false && /counters:MISMATCH 1 ahead/.test(ahead.line),
    'parityReport: LV Zion AHEAD is a real mismatch, not "behind"');

  // The case that would otherwise cry wolf on every service Firestore already
  // knew about: LV Zion's tables start empty, so it adds history rows Firestore
  // does not need to add. That is "catching up", not a defect.
  const catchingUp = lvzion.parityReport(
    { songs: ['001', '002'], changedStats: [], firestoreCounts: {} },
    { songs: ['001', '002'], historyAdded: ['001', '002'], stats: [] });
  ok(catchingUp.ok === true && /history:2 catching up/.test(catchingUp.line),
    'parityReport: LV Zion recording MORE history than Firestore -> catching up, not a defect');

  const reallyMissed = lvzion.parityReport(
    { songs: ['001', '002'], changedStats: ['001', '002'], firestoreCounts: {} },
    { songs: ['001', '002'], historyAdded: ['001'], stats: [] });
  ok(reallyMissed.ok === false && /history:MISMATCH lv-zion missed \[002\]/.test(reallyMissed.line),
    'parityReport: a song Firestore recorded and LV Zion did not IS a mismatch');

  const dateDrift = lvzion.parityReport(
    { songs: ['001'], changedStats: ['001'], date: '2026-08-08', firestoreCounts: {} },
    { songs: ['001'], historyAdded: ['001'], date: '2026-08-09', stats: [] });
  ok(dateDrift.ok === false && /date:MISMATCH/.test(dateDrift.line),
    'parityReport: a different service date is a mismatch (it would move lastSung)');

  const songDrift = lvzion.parityReport(
    { songs: ['001', '002'], changedStats: ['001'], firestoreCounts: {} },
    { songs: ['001'], historyAdded: ['001'], stats: [] });
  ok(songDrift.ok === false && /songs:MISMATCH/.test(songDrift.line),
    'parityReport: a differing song list is a mismatch and prints both lists');

  /* ---- run(): the happy path posts once and logs a parity line ---- */
  clearOutbox();
  const good = makeFetch(() => jsonResponse(200, okBody({
    setlistId: '2026-07-05_morning', created: true,
    songs: ['1'], historyAdded: ['1'], historyRows: 1,
    stats: [{ songKey: '1', timesSung: 1, lastSung: '2026-07-05' }]
  })));
  const client1 = makeStubClient();
  const res1 = await runIngest({
    envelopes: [FIX('worship-group.json'), FIX('announcements-data.json')],
    configFile: CFG_OK, stateFile: freshState('state-good.json'),
    client: client1, dryRun: false, lvFetch: good
  });
  ok(res1.processed === 1, 'run(): the worship message still reached the song pipeline');
  ok(good.calls.length === 1, 'run(): exactly one LV Zion post for one worship message');
  const posted = good.calls[0].body;
  ok(posted.setlistId && /^\d{4}-\d{2}-\d{2}_[a-z-]+$/.test(posted.setlistId),
    'run(): the posted setlist id is the serviceIdFor slug LV Zion re-derives');
  ok(Array.isArray(posted.songs) && posted.songs.length > 0 && typeof posted.markedAt === 'number',
    'run(): the payload carries the merged song list and a mark-sung time');
  ok(/^Bearer /.test(good.calls[0].init.headers.Authorization),
    'run(): the post is authenticated with a bearer token');
  ok(outboxFiles().length === 0, 'run(): a delivered service leaves nothing in the outbox');
  ok(teedFiles().length >= 1, 'run(): the church-announcements tee still fired');

  /* ---- run(): LV Zion unreachable -> Signal, Firestore and the tee are UNHARMED ---- */
  clearOutbox();
  const teeBefore = teedFiles().length;
  const dead = makeFetch(() => { throw new Error('connect ECONNREFUSED'); });
  const client2 = makeStubClient();
  const res2 = await runIngest({
    envelopes: [FIX('worship-group.json'), FIX('announcements-data.json'), FIX('note-to-self.json')],
    configFile: CFG_OK, stateFile: freshState('state-dead.json'),
    client: client2, dryRun: false, lvFetch: dead
  });
  ok(res2.processed === 1,
    'run(): LV Zion down -> the worship message STILL processed (Firestore is canonical)');
  ok(client2.calls.patch.length > 0,
    'run(): LV Zion down -> the Firestore write still happened');
  ok(teedFiles().length > teeBefore,
    'run(): LV Zion down -> the church-announcements tee still fired');
  ok(outboxFiles().length === 1,
    'run(): LV Zion down -> exactly one payload was queued for retry');

  /* ---- the outbox drains on the next run ---- */
  const recovered = makeFetch(() => jsonResponse(200, okBody({ setlistId: 'held' })));
  const client3 = makeStubClient();
  await runIngest({
    envelopes: [], configFile: CFG_OK, stateFile: freshState('state-drain.json'),
    client: client3, dryRun: false, lvFetch: recovered
  });
  ok(recovered.calls.length === 1, 'run(): the next run replayed the held payload');
  ok(outboxFiles().length === 0, 'run(): a delivered replay is removed from the outbox');
  ok(!process.env.LV_ZION_SONG_INGEST_TOKEN,
    'run(): the token is deleted from process.env, so signal-cli and the OCR ' +
    'subprocess never inherit it');

  /* ---- the tee runs in a pass of its own, BEFORE any dual-write ---- */
  clearOutbox();
  fs.rmSync(TEE_DIR, { recursive: true, force: true });
  // The worship message comes FIRST and the announcement LAST, so a run that
  // teed inline would only reach the announcement after the dual-write. The
  // stub answers the question directly: was the announcement already on disk
  // when the LV Zion post fired?
  const teedAtPostTime = [];
  const orderingPost = makeFetch(() => {
    teedAtPostTime.push(teedFiles().length);
    return jsonResponse(200, okBody());
  });
  await runIngest({
    envelopes: [FIX('worship-group.json'), FIX('announcements-data.json')],
    configFile: CFG_OK, stateFile: freshState('state-order.json'),
    client: makeStubClient(), dryRun: false, lvFetch: orderingPost
  });
  ok(teedFiles().length === 1 && orderingPost.calls.length === 1,
    'run(): the announcement was teed and the worship message posted');
  ok(teedAtPostTime[0] === 1,
    'run(): the announcement was ALREADY teed when the LV Zion post fired — teeing ' +
    'is its own pass, so nothing waits behind a slow dual-write');

  /* ---- an unwritable outbox must NOT burn the message ---- */
  clearOutbox();
  // A FILE where the outbox directory should be: mkdirSync fails, so enqueue
  // returns null. This is the disk-full / permissions shape.
  fs.writeFileSync(OUTBOX, 'not a directory');
  const stateBurn = freshState('state-burn.json');
  const unreachable = makeFetch(() => { throw new Error('connect ECONNREFUSED'); });
  await runIngest({
    envelopes: [FIX('worship-group.json')], configFile: CFG_OK,
    stateFile: stateBurn, client: makeStubClient(), dryRun: false, lvFetch: unreachable
  });
  const burnState = JSON.parse(fs.readFileSync(stateBurn, 'utf8'));
  ok(Object.keys(burnState.processedIds).length === 0,
    'run(): when the outbox cannot be written the message is NOT marked processed');
  ok(fs.readdirSync(path.join(SCRATCH, 'spool')).length > 0,
    'run(): …and its spool file is left in place, so the next run replays it');
  fs.rmSync(OUTBOX, { force: true });
  // Put it back the way the daemon expects and let the replay clear the spool.
  const recovering = makeFetch(() => jsonResponse(200, okBody()));
  await runIngest({
    envelopes: [], configFile: CFG_OK, stateFile: stateBurn,
    client: makeStubClient(), dryRun: false, lvFetch: recovering
  });
  ok(fs.readdirSync(path.join(SCRATCH, 'spool')).length === 0 &&
     recovering.calls.length === 1,
    'run(): the replay delivered the service and cleared the spool');

  /* ---- a wrong token HOLDS, and raises a sentinel ---- */
  clearOutbox();
  const wrongToken = makeFetch(() => jsonResponse(401, { error: { code: 'unauthorized' } }));
  await runIngest({
    envelopes: [FIX('worship-group.json')], configFile: CFG_OK,
    stateFile: freshState('state-401.json'), client: makeStubClient(),
    dryRun: false, lvFetch: wrongToken
  });
  ok(outboxFiles().length === 1, 'run(): a 401 queues the service like any other failure');
  const stillWrong = makeFetch(() => jsonResponse(401, { error: { code: 'unauthorized' } }));
  await runIngest({
    envelopes: [], configFile: CFG_OK, stateFile: freshState('state-401b.json'),
    client: makeStubClient(), dryRun: false, lvFetch: stillWrong
  });
  ok(outboxFiles().length === 1 && outboxFiles(path.join(OUTBOX, 'rejected')).length === 0,
    'run(): a repeated 401 KEEPS the service — a rotated token must not bury it');
  ok(fs.existsSync(path.join(SCRATCH, 'LV_ZION_STUCK')),
    'run(): a 401 raises the LV_ZION_STUCK sentinel immediately, like RELINK_NEEDED');

  /* ---- and the sentinel clears itself when the queue drains ---- */
  const fixed = makeFetch(() => jsonResponse(200, okBody()));
  await runIngest({
    envelopes: [], configFile: CFG_OK, stateFile: freshState('state-401c.json'),
    client: makeStubClient(), dryRun: false, lvFetch: fixed
  });
  ok(outboxFiles().length === 0 && !fs.existsSync(path.join(SCRATCH, 'LV_ZION_STUCK')),
    'run(): once the outbox empties the sentinel is removed');

  /* ---- a corrupt outbox file is quarantined, not re-read forever ---- */
  clearOutbox();
  fs.mkdirSync(OUTBOX, { recursive: true });
  fs.writeFileSync(path.join(OUTBOX, '1-corrupt.json'), '{ this is not json');
  const afterCorrupt = makeFetch(() => jsonResponse(200, okBody()));
  const corruptDrain = await lvzion.drainOutbox(
    Object.assign({}, live, { outboxDir: OUTBOX }), () => {}, afterCorrupt);
  ok(outboxFiles().length === 0 && outboxFiles(path.join(OUTBOX, 'rejected')).length === 1,
    'drainOutbox: a corrupt file is moved to rejected/ rather than blocking the queue');
  ok(corruptDrain.rejected === 1, 'drainOutbox: the corrupt file is reported, not silent');
  ok(fs.readFileSync(path.join(OUTBOX, 'rejected', '1-corrupt.json'), 'utf8') === '{ this is not json',
    'drainOutbox: quarantine preserves exact bytes for inspection or repair');
  clearOutbox();
  fs.mkdirSync(OUTBOX, { recursive: true });
  fs.writeFileSync(path.join(OUTBOX, 'rejected'), 'blocked directory');
  fs.writeFileSync(path.join(OUTBOX, '1-corrupt.json'), '{ restore me');
  lvzion.enqueue(live, { setlistId: '2026-01-01_morning', messageId: 'healthy' }, 'fixture');
  const blockedDrain = await lvzion.drainOutbox({ ...live, outboxDir: OUTBOX }, () => {}, afterCorrupt);
  ok(blockedDrain.rejected === 0 && blockedDrain.drained === 1 &&
      fs.readFileSync(path.join(OUTBOX, '1-corrupt.json'), 'utf8') === '{ restore me',
    'drainOutbox: failed quarantine keeps the original and later payloads are still delivered');


  /* ---- a permanent refusal is parked where a person can see it ---- */
  clearOutbox();
  const refusing = makeFetch(() => jsonResponse(422, { error: { code: 'setlist_id_mismatch' } }));
  const client4 = makeStubClient();
  await runIngest({
    envelopes: [FIX('worship-group.json')], configFile: CFG_OK,
    stateFile: freshState('state-refuse.json'), client: client4, dryRun: false,
    lvFetch: refusing
  });
  ok(outboxFiles().length === 1, 'run(): a refused payload is queued rather than dropped');
  const rejecting = makeFetch(() => jsonResponse(422, { error: { code: 'setlist_id_mismatch' } }));
  await runIngest({
    envelopes: [], configFile: CFG_OK, stateFile: freshState('state-reject.json'),
    client: makeStubClient(), dryRun: false, lvFetch: rejecting
  });
  ok(outboxFiles().length === 0 && outboxFiles(path.join(OUTBOX, 'rejected')).length === 1,
    'run(): a refusal that repeats moves the payload to rejected/, never deleted');

  /* ---- a down endpoint stops the drain instead of spending the whole run ---- */
  clearOutbox();
  const lvCtx = Object.assign({}, live, { outboxDir: OUTBOX, maxDrainPerRun: 25 });
  for (let i = 0; i < 5; i++) {
    lvzion.enqueue(lvCtx, { setlistId: '2026-01-0' + (i + 1) + '_morning', messageId: 'm' + i }, 'seed');
  }
  ok(outboxFiles().length === 5, 'outbox: five payloads queued for the drain test');
  const stillDown = makeFetch(() => jsonResponse(503, { error: { code: 'song_ingest_unavailable' } }));
  const drain = await lvzion.drainOutbox(lvCtx, () => {}, stillDown);
  ok(stillDown.calls.length === 1,
    'drainOutbox: stops at the FIRST transient failure (1 request, not 5)');
  ok(drain.remaining === 5, 'drainOutbox: nothing is lost when LV Zion is down');
  const attempts = JSON.parse(fs.readFileSync(path.join(OUTBOX, outboxFiles()[0]), 'utf8')).attempts;
  ok(attempts === 2, 'drainOutbox: the attempt count is recorded on the held payload');

  const backUp = makeFetch(() => jsonResponse(200, okBody()));
  const drain2 = await lvzion.drainOutbox(lvCtx, () => {}, backUp);
  ok(drain2.drained === 5 && drain2.remaining === 0,
    'drainOutbox: when LV Zion answers again, everything held is delivered');

  /* ---- --dry-run posts nothing ---- */
  clearOutbox();
  const dryFetch = makeFetch(() => jsonResponse(200, okBody()));
  await runIngest({
    envelopes: [FIX('worship-group.json')], configFile: CFG_OK,
    stateFile: freshState('state-dry.json'), client: makeStubClient(),
    dryRun: true, lvFetch: dryFetch
  });
  ok(dryFetch.calls.length === 0 && outboxFiles().length === 0,
    'run(--dry-run): posts nothing to LV Zion and queues nothing');

  /* ---- backward compatibility: no lvZion section at all ---- */
  const unusedFetch = makeFetch(() => jsonResponse(200, okBody()));
  const resOld = await runIngest({
    envelopes: [FIX('worship-group.json'), FIX('announcements-data.json')],
    configFile: CFG_NO_LV, stateFile: freshState('state-old.json'),
    client: makeStubClient(), dryRun: false, lvFetch: unusedFetch
  });
  ok(resOld.processed === 1 && unusedFetch.calls.length === 0,
    'run() with no lvZion section: behaves exactly as before, posts nothing');

  console.log('\nAll ' + passed + ' assertions passed.');
}

main().then(() => {
  try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (_e) {}
  process.exit(0);
}).catch(e => {
  console.error('\nTEST FAILURE: ' + e.message + '\n' + (e.stack || ''));
  try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch (_e) {}
  process.exit(1);
});
