'use strict';

/* =================================================================
   tee.test.js — tests for the additive "tee" hook in ingest.js.

   Plain node script, no test framework. Exercises the REAL run() path
   with injected fixtures + a stub Firestore client, plus direct unit
   calls to extractRoutingInfo / teeEnvelope. Exits non-zero on failure.

   Run:  node test/tee.test.js   (from the song-ingest dir)
   ================================================================= */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const ingest = require('../ingest.js');

const ACCOUNT = '+17024201391';
const WORSHIP_GROUP = 'KmzClQX9GiGn3v7rVRccgIkDJBsPH+fDI6j7gRLLJsw=';
const ANN_GROUP = 'QDYLQAzlhtUsJgXE39uAbewm2RPloi07J3yZGlSKiGs=';

const FIX = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

/* ---------- scratch workspace ---------- */
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'tee-test-'));
const TEE_DIR = path.join(SCRATCH, 'church-announcements-inbox');
const STATE_FILE = path.join(SCRATCH, 'state.json');
const CFG_FILE = path.join(SCRATCH, 'config.json');
const CFG_NOTEES = path.join(SCRATCH, 'config-notees.json');

// Build a test config from the REAL config, redirecting the tee dir to
// scratch and giving it a fresh state file. Firestore is never contacted
// because run() is called with a stub `client`.
const baseCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
const testCfg = Object.assign({}, baseCfg, {
  tees: [
    { name: 'church-announcements', dir: TEE_DIR, groupIds: [ANN_GROUP], noteToSelf: true }
  ],
  // The LV Zion dual-write is switched OFF here on purpose. The real config
  // points at production, and resolveToken would find the live Keychain item —
  // so leaving it on would make this test post fixture setlists into the
  // church's database. lvzion.test.js covers the dual-write, with an injected
  // fetch and an unreachable URL.
  lvZion: { enabled: false }
});
fs.writeFileSync(CFG_FILE, JSON.stringify(testCfg, null, 2));

const noTeesCfg = Object.assign({}, baseCfg);
delete noTeesCfg.tees;
fs.writeFileSync(CFG_NOTEES, JSON.stringify(noTeesCfg, null, 2));

/* ---------- helpers ---------- */
function makeStubClient() {
  const calls = { get: [], patch: [] };
  return {
    calls: calls,
    getDoc: async (c, id) => { calls.get.push([c, id]); return null; },
    patchDoc: async (c, id, fields) => { calls.patch.push([c, id, fields]); }
  };
}

function teedFiles() {
  if (!fs.existsSync(TEE_DIR)) return [];
  return fs.readdirSync(TEE_DIR);
}

function teedTimestamps() {
  return teedFiles().filter(f => f.endsWith('.json')).map(f => {
    const env = JSON.parse(fs.readFileSync(path.join(TEE_DIR, f), 'utf8'));
    return (env.envelope || env).timestamp;
  }).sort();
}

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); console.log('  ok  - ' + msg); passed++; }

/* ================================================================= */
async function main() {

  /* ---- Unit: extractRoutingInfo on each envelope shape ---- */
  const rWorship = ingest.extractRoutingInfo(FIX('worship-group.json'), ACCOUNT);
  ok(rWorship.groupId === WORSHIP_GROUP && !rWorship.isNoteToSelf && rWorship.hasContent,
    'extractRoutingInfo: worship dataMessage -> worship groupId, has content');

  const rAnn = ingest.extractRoutingInfo(FIX('announcements-data.json'), ACCOUNT);
  ok(rAnn.groupId === ANN_GROUP && !rAnn.isNoteToSelf && rAnn.hasContent,
    'extractRoutingInfo: announcements dataMessage -> announcements groupId');

  const rSync = ingest.extractRoutingInfo(FIX('announcements-sync.json'), ACCOUNT);
  ok(rSync.groupId === ANN_GROUP && !rSync.isNoteToSelf && rSync.hasContent,
    'extractRoutingInfo: own synced post reads groupId from syncMessage.sentMessage');

  const rNote = ingest.extractRoutingInfo(FIX('note-to-self.json'), ACCOUNT);
  ok(rNote.groupId === null && rNote.isNoteToSelf === true && rNote.hasContent,
    'extractRoutingInfo: Note-to-Self -> isNoteToSelf true, no group');

  const rReceipt = ingest.extractRoutingInfo(FIX('receipt.json'), ACCOUNT);
  ok(rReceipt.hasContent === false && rReceipt.groupId === null,
    'extractRoutingInfo: receipt -> no content, no group');

  const rReaction = ingest.extractRoutingInfo(FIX('reaction.json'), ACCOUNT);
  ok(rReaction.hasContent === false && rReaction.groupId === ANN_GROUP,
    'extractRoutingInfo: reaction-only -> group present but no content');

  /* ---- Integration: full run() through the real pipeline ---- */
  const envelopes = [
    FIX('worship-group.json'),
    FIX('announcements-data.json'),
    FIX('announcements-sync.json'),
    FIX('note-to-self.json'),
    FIX('unrelated-group.json'),
    FIX('receipt.json'),
    FIX('reaction.json')
  ];
  const client = makeStubClient();
  const res = await ingest.run({
    envelopes: envelopes, configFile: CFG_FILE, stateFile: STATE_FILE,
    client: client, dryRun: false
  });

  ok(res.configured === true && res.processed === 1,
    'run(): exactly 1 target-group (worship) message reached the song pipeline');
  ok(client.calls.get.length > 0,
    'run(): worship message drove real Firestore reads (song pipeline executed)');

  const teedTs = teedTimestamps();
  ok(teedTs.length === 3,
    'run(): exactly 3 envelopes were teed');
  ok(JSON.stringify(teedTs) === JSON.stringify([1784100000002, 1784200000003, 1784300000001]),
    'run(): teed set = announcements dataMessage + own sync post + Note-to-Self');
  ok(!teedTs.includes(1783401313605), 'run(): worship-group message was NOT teed');
  ok(!teedTs.includes(1784400000004), 'run(): unrelated group was NOT teed');
  ok(!teedTs.includes(1784500000005), 'run(): receipt was NOT teed');
  ok(!teedTs.includes(1784600000006), 'run(): reaction-only was NOT teed');

  ok(teedFiles().every(f => !f.endsWith('.tmp')),
    'run(): no leftover .tmp files (atomic write convention honored)');
  ok(teedFiles().every(f => /^[\w.+-]+\.json$/.test(f)),
    'run(): teed filenames are sanitized and unique/sortable');

  /* ---- Backward compat: tees absent -> nothing teed, no errors ---- */
  const before = teedFiles().length;
  const client2 = makeStubClient();
  const res2 = await ingest.run({
    envelopes: [FIX('announcements-data.json'), FIX('note-to-self.json')],
    configFile: CFG_NOTEES, stateFile: path.join(SCRATCH, 'state2.json'),
    client: client2, dryRun: false
  });
  ok(res2.configured === true, 'run() with no tees: completed cleanly (configured)');
  ok(teedFiles().length === before,
    'run() with no tees: nothing was teed (tee dir unchanged)');

  /* ---- Robustness: unwritable tee dir logs an error, never throws ---- */
  const blocker = path.join(SCRATCH, 'blocker-file');
  fs.writeFileSync(blocker, 'x'); // a FILE, so mkdirSync under it must fail
  const badTees = [
    { name: 'bad', dir: path.join(blocker, 'inbox'), groupIds: [ANN_GROUP], noteToSelf: false }
  ];
  const logs = [];
  let threw = false;
  try {
    ingest.teeEnvelope(FIX('announcements-data.json'), badTees, ACCOUNT, m => logs.push(m));
  } catch (e) { threw = true; }
  ok(threw === false, 'teeEnvelope: unwritable dir does NOT throw');
  ok(logs.some(l => /tee ERROR/.test(l)), 'teeEnvelope: unwritable dir logs a tee ERROR');

  /* ---- Section 1 chats: each one-member group reaches only its own inbox ---- */
  const ORG = 'fake-church-organizer-group=';
  const FWD = 'fake-church-forwarding-group=';
  const MEMO = 'fake-my-memo-group=';
  const CA_DIR = path.join(SCRATCH, 'chats-ca');
  const MM_DIR = path.join(SCRATCH, 'chats-mm');
  const chatTees = [
    { name: 'church-announcements', dir: CA_DIR, groupIds: [ANN_GROUP, ORG, FWD], noteToSelf: true },
    { name: 'my-memo', dir: MM_DIR, groupIds: [MEMO], noteToSelf: true }
  ];
  const syncedIn = (ts, gid, message) => ({ envelope: { source: ACCOUNT, sourceNumber: ACCOUNT, timestamp: ts,
    syncMessage: { sentMessage: { timestamp: ts, message: message, groupInfo: { groupId: gid, type: 'DELIVER' } } } } });
  const count = d => { try { return fs.readdirSync(d).filter(f => f.endsWith('.json')).length; } catch (_e) { return 0; } };
  ingest.teeEnvelope(syncedIn(1785000000001, MEMO, 'status'), chatTees, ACCOUNT, () => {});
  ok(count(MM_DIR) === 1 && count(CA_DIR) === 0, 'chats: a synced message in My Memo reaches only the my-memo inbox');
  ingest.teeEnvelope(syncedIn(1785000000002, ORG, 'list'), chatTees, ACCOUNT, () => {});
  ok(count(CA_DIR) === 1 && count(MM_DIR) === 1, 'chats: a synced message in Church Organizer reaches only the church-announcements inbox');
  ingest.teeEnvelope(syncedIn(1785000000003, FWD, 'yes 7'), chatTees, ACCOUNT, () => {});
  ok(count(CA_DIR) === 2 && count(MM_DIR) === 1, 'chats: a synced message in Church Forwarding reaches only the church-announcements inbox');
  ingest.teeEnvelope(FIX('note-to-self.json'), chatTees, ACCOUNT, () => {});
  ok(count(CA_DIR) === 3 && count(MM_DIR) === 2, 'chats: Note to Self still reaches both inboxes');

  /* ---- teeEnvelope with empty tees is a no-op ---- */
  let threw2 = false;
  try { ingest.teeEnvelope(FIX('announcements-data.json'), [], ACCOUNT, () => {}); }
  catch (e) { threw2 = true; }
  ok(threw2 === false, 'teeEnvelope: empty tees list is a safe no-op');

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
