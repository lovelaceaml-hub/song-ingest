'use strict';

/* =================================================================
   hub.test.js - signal-hub end to end against a fake signal-cli daemon
   on a real UNIX socket and an in-memory signal_hub schema. Envelopes
   are the song-ingest fixtures (recorded shapes, fake identifiers) plus
   synthetic ones built the same way.

   Run:  node hub/test/hub.test.js
   ================================================================= */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const { Hub } = require('../hub.js');
const { RpcClient } = require('../lib/rpc.js');
const router = require('../lib/router.js');
const H = require('../../test/helpers.js');
const { startFakeDaemon, makeFakeDb, waitFor } = require('./fakes.js');

const FIX = name => JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'test', 'fixtures', name), 'utf8'));
const ORG = 'FAKEorganizerGROUPidAAAAAAAAAAAAAAAAAAAAAAA=';
const MEMO = 'FAKEmymemoGROUPidAAAAAAAAAAAAAAAAAAAAAAAAAA=';

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); console.log('  ok  - ' + msg); passed++; }

function synced(ts, gid, message) {
  return { envelope: { source: H.ACCOUNT, sourceNumber: H.ACCOUNT, timestamp: ts,
    syncMessage: { sentMessage: { timestamp: ts, message: message, groupInfo: gid ? { groupId: gid, type: 'DELIVER' } : undefined,
      destination: gid ? null : H.ACCOUNT } } }, account: H.ACCOUNT };
}

function makeEnv(root, mode, extra) {
  const cfg = Object.assign(H.baseConfig(), {
    tees: [
      { name: 'church-announcements', dir: '/unused/on/vm', groupIds: [H.ANN_GROUP, ORG], noteToSelf: true },
      { name: 'my-memo', dir: '/unused/on/vm', groupIds: [MEMO], noteToSelf: true }
    ],
    hub: Object.assign({
      socketPath: path.join(root, 'signal.sock'),
      dataDir: path.join(root, 'data'),
      journalDir: path.join(root, 'data', 'journal'),
      mirrorQueueDir: path.join(root, 'mirror-queue'),
      routes: {
        'church-announcements': { kind: 'dir', dir: path.join(root, 'ca-inbox') },
        'my-memo': { kind: 'supabase', consumer: 'my-memo',
          noteToSelfPattern: '^\\s*(?:my\\s*)?memo\\b|^\\[My Memo\\]|^\\s*(?:stop|done)\\b', noteToSelfPatternFlags: 'i' }
      },
      supabase: { mode: mode },
      outbox: { pollMs: 50 }
    }, extra || {})
  });
  return cfg;
}

const ls = d => { try { return fs.readdirSync(d).filter(f => !f.startsWith('.')).sort(); } catch (_e) { return []; } };

async function main() {
  /* ---------------- router (pure) ---------------- */
  const routing = router.buildRouting(makeEnv('/r', 'live'));
  const dW = router.decide(FIX('worship-group.json'), routing);
  ok(dW.songs && dW.targets.length === 0 && dW.base === '1783401313605-+15550100003',
    'router: worship post -> songs only, base name matches the Mac tee scheme');
  ok(router.decide(FIX('announcements-data.json'), routing).targets.map(t => t.name).join() === 'church-announcements',
    'router: Official Notice -> church-announcements');
  const dNote = router.decide(FIX('note-to-self.json'), routing);
  ok(dNote.targets.map(t => t.name).join() === 'church-announcements',
    'router: Note-to-Self "yes 1" -> church-announcements only (not the My Memo queue)');
  const withDestinationNumber = FIX('note-to-self.json');
  const sent = withDestinationNumber.envelope.syncMessage.sentMessage;
  sent.destination = 'fixture-uuid';
  sent.destinationNumber = H.ACCOUNT;
  ok(router.decide(withDestinationNumber, routing).targets.length === 1,
    'router: Note-to-Self matches the destination number when a UUID is present too');
  const dMemo = router.decide(synced(1785000000010, null, 'memo buy stamps'), routing);
  ok(dMemo.targets.map(t => t.name).join() === 'church-announcements,my-memo',
    'router: "memo ..." Note-to-Self -> church-announcements and the My Memo queue');
  ok(router.decide(synced(1785000000011, MEMO, 'status'), routing).targets.map(t => t.name).join() === 'my-memo',
    'router: My Memo group -> the My Memo queue only');
  const dUn = router.decide(FIX('unrelated-group.json'), routing);
  ok(dUn.base === null && dUn.targets.length === 0 && !dUn.songs, 'router: an unrelated group is dropped');
  ok(router.decide(FIX('receipt.json'), routing).hasContent === false &&
     router.decide(FIX('reaction.json'), routing).base === null, 'router: receipts and reactions are dropped');

  /* ---------------- live mode end to end ---------------- */
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-test-'));
  const cfg = makeEnv(root, 'live');
  // A leftover from a "crash": an envelope already in incoming/ must be routed on start.
  const jIncoming = path.join(cfg.hub.journalDir, 'incoming');
  fs.mkdirSync(jIncoming, { recursive: true });
  fs.writeFileSync(path.join(jIncoming, 'leftover.json'), JSON.stringify(FIX('announcements-sync.json')));

  const daemon = await startFakeDaemon(cfg.hub.socketPath, {
    send: req => (req.params.message === 'trigger auth' ? { error: { code: -1, message: 'Authorization failed' } } : undefined)
  });
  const db = makeFakeDb();
  const sentAlerts = [];
  const logs = [];
  const hub = new Hub({ cfg, db, dataDir: cfg.hub.dataDir, log: m => logs.push(m), notify: (t, m) => sentAlerts.push(m) });
  await hub.start();
  await waitFor(() => daemon.state.subscribed && hub.connected);
  ok(true, 'hub: connected and called subscribeReceive');
  ok(ls(path.join(root, 'ca-inbox')).includes('1784100000002-+15550100001.json') && ls(jIncoming).length === 0,
    'journal replay: an envelope left in incoming/ by a crash was routed on start');

  daemon.push(FIX('worship-group.json'));
  daemon.push(FIX('announcements-data.json'));
  daemon.push(FIX('unrelated-group.json'));
  daemon.push(FIX('receipt.json'));
  daemon.push(synced(1785000000010, null, 'memo buy stamps'));
  daemon.push(synced(1785000000011, MEMO, 'status'), true); // legacy params shape
  await waitFor(() => db.inbox.length === 2 && ls(path.join(cfg.hub.journalDir, 'songs')).length === 1);
  await hub.queue;

  ok(ls(path.join(cfg.hub.journalDir, 'songs')).join() === '1783401313605-+15550100003.json',
    'route: the worship post reached journal/songs/ for song-ingest');
  ok(ls(path.join(root, 'ca-inbox')).length === 3, 'route: church-announcements inbox got notice + own post + memo note');
  ok(db.inbox.map(r => r.consumer + ':' + r.envelope.envelope.timestamp).join() === 'my-memo:1785000000010,my-memo:1785000000011',
    'route: Supabase inbox got exactly the memo Note-to-Self and the My Memo group message');
  ok(db.inbox[0].msg_key === H.ACCOUNT + '-1785000000010' && db.inbox[0].msg_ts === 1785000000010,
    'route: msg_key is source plus timestamp, msg_ts is the timestamp');
  ok(ls(jIncoming).length === 0, 'journal: nothing left in incoming/ once routed');
  const today = fs.readdirSync(path.join(cfg.hub.journalDir, 'processed'));
  ok(today.length === 1 && ls(path.join(cfg.hub.journalDir, 'processed', today[0])).length === 5,
    'journal: the 5 kept envelopes are in processed/<day>/ (unrelated and receipt were never written)');
  const routedLog = fs.readFileSync(path.join(cfg.hub.journalDir, 'routed-' + today[0] + '.log'), 'utf8');
  ok(/^songs 1783401313605-\+15550100003$/m.test(routedLog) && !/lunch/.test(routedLog),
    'journal: routed log has "<route> <base>" lines and no message content');
  ok(!logs.join('\n').includes('lunch') && !logs.join('\n').includes('buy stamps'),
    'privacy: no message content in the hub log');

  // Replaying the same memo is a no-op in Supabase (unique consumer + msg_key).
  daemon.push(synced(1785000000010, null, 'memo buy stamps'));
  await waitFor(() => hub.status.routed['my-memo'] >= 2 || db.queries.length >= 3);
  await hub.queue;
  ok(db.inbox.length === 2, 'idempotent: a re-delivered memo does not create a second inbox row');

  /* ---- outbox ---- */
  const r1 = db.addOutbox('my_memo_group', '[My Memo] done: 3 tasks');
  const r2 = db.addOutbox('note_to_self', 'hello');
  const r3 = db.addOutbox('some_group', 'nope');
  await waitFor(() => [r1, r2, r3].every(r => r.status !== 'pending' && r.status !== 'sending'));
  const sends = daemon.state.requests.filter(r => r.method === 'send');
  ok(r1.status === 'sent' && sends[0].params.groupId === MEMO && sends[0].params.message === '[My Memo] done: 3 tasks',
    'outbox: a my_memo_group row is sent to the My Memo group and marked sent');
  ok(r2.status === 'sent' && sends[1].params.noteToSelf === true, 'outbox: a note_to_self row is sent as Note to Self');
  ok(r3.status === 'error' && /not allowed/.test(r3.error) && sends.length === 2,
    'outbox: any other target_kind is refused and never sent');

  const query = db.query;
  let failedAck = false;
  db.query = async (sql, params) => {
    if (!failedAck && /set status = 'sent'/.test(sql)) {
      failedAck = true;
      throw new Error('temporary acknowledgement failure');
    }
    return query(sql, params);
  };
  const ackRow = db.addOutbox('note_to_self', 'ack retry');
  await waitFor(() => ackRow.status === 'sent');
  ok(failedAck && daemon.state.requests.filter(r => r.method === 'send' && r.params.message === 'ack retry').length === 1,
    'outbox: a database acknowledgement failure retries the update without sending again');
  db.query = query;

  /* ---- mirror jobs ---- */
  fs.mkdirSync(cfg.hub.mirrorQueueDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.hub.mirrorQueueDir, 'a.json'), JSON.stringify({ kind: 'apple_note', dedupe_key: 'note-1', payload: { title: 't' } }));
  fs.writeFileSync(path.join(cfg.hub.mirrorQueueDir, 'b.json'), JSON.stringify({ kind: 'shell', dedupe_key: 'x', payload: {} }));
  await hub.publishMirrorQueue();
  ok(db.mirror_jobs.length === 1 && db.mirror_jobs[0].kind === 'apple_note' && ls(cfg.hub.mirrorQueueDir).join() === 'b.json.bad',
    'mirror: valid jobs are published and removed; an unknown kind is moved aside, never published');

  /* ---- Supabase down: park and retry ---- */
  db.fail = true;
  daemon.push(synced(1785000000020, MEMO, 'list'));
  await waitFor(() => ls(path.join(cfg.hub.journalDir, 'pending-supabase')).length === 1);
  await hub.queue;
  ok(true, 'supabase down: the row is parked on disk, routing continues');
  db.fail = false;
  await hub.retryParked();
  ok(db.inbox.length === 3 && ls(path.join(cfg.hub.journalDir, 'pending-supabase')).length === 0,
    'supabase back: the parked row is published and removed');

  /* ---- status file ---- */
  hub.writeStatus();
  const st = JSON.parse(fs.readFileSync(path.join(cfg.hub.dataDir, 'hub-status.json'), 'utf8'));
  ok(st.connected === true && st.lastEnvelopeAt && st.routed.songs === 1 && st.mode === 'live',
    'status: hub-status.json carries connection, last envelope time and counts');

  /* ---- auth failure on send ---- */
  const r4 = db.addOutbox('note_to_self', 'trigger auth');
  await waitFor(() => r4.status === 'error');
  await waitFor(() => fs.existsSync(path.join(cfg.hub.dataDir, 'RELINK_NEEDED')));
  ok(sentAlerts.length === 1 && /relink/i.test(sentAlerts[0]), 'auth: RELINK_NEEDED written and exactly one alert sent');
  hub.raiseRelink('again');
  ok(sentAlerts.length === 1, 'auth: a second auth error does not alert again');

  await hub.stop();
  await daemon.close();

  /* ---------------- shadow mode ---------------- */
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-shadow-'));
  const cfg2 = makeEnv(root2, 'shadow');
  const daemon2 = await startFakeDaemon(cfg2.hub.socketPath);
  const db2 = makeFakeDb();
  const hub2 = new Hub({ cfg: cfg2, db: db2, dataDir: cfg2.hub.dataDir, log: () => {}, notify: () => {} });
  await hub2.start();
  await waitFor(() => hub2.connected);
  db2.addOutbox('note_to_self', 'must not send in shadow');
  daemon2.push(synced(1785000000030, MEMO, 'status'));
  await waitFor(() => db2.inbox.length === 1);
  await new Promise(r => setTimeout(r, 200));
  ok(db2.inbox[0].consumer === 'my-memo-shadow', 'shadow: inbox rows go to consumer my-memo-shadow');
  ok(daemon2.state.requests.every(r => r.method !== 'send') && db2.outbox[0].status === 'pending',
    'shadow: the outbox is never polled and nothing is sent');
  await hub2.stop();
  await daemon2.close();

  /* ---------------- RELINK_NEEDED at start ---------------- */
  const root3 = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-relink-'));
  const cfg3 = makeEnv(root3, 'off');
  fs.mkdirSync(cfg3.hub.dataDir, { recursive: true });
  fs.writeFileSync(path.join(cfg3.hub.dataDir, 'RELINK_NEEDED'), 'x');
  const daemon3 = await startFakeDaemon(cfg3.hub.socketPath);
  const hub3 = new Hub({ cfg: cfg3, db: null, dataDir: cfg3.hub.dataDir, log: () => {}, notify: () => {} });
  await hub3.start();
  await new Promise(r => setTimeout(r, 150));
  ok(daemon3.state.requests.length === 0 && !hub3.connected, 'relink: with RELINK_NEEDED present the hub does not connect');
  // off mode: memo envelopes are counted, not published.
  await hub3.processEnvelope(synced(1785000000040, MEMO, 'status'), null);
  ok(hub3.status.routed['my-memo:off'] === 1, 'off mode: a My Memo envelope is counted, nothing published');
  await hub3.stop();
  await daemon3.close();

  /* ---------------- failed subscription ---------------- */
  const retryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-connect-'));
  const retryCfg = makeEnv(retryRoot, 'off');
  let firstSubscription = true;
  const retryDaemon = await startFakeDaemon(retryCfg.hub.socketPath, {
    subscribeReceive: () => {
      if (!firstSubscription) return undefined;
      firstSubscription = false;
      return { error: { code: -1, message: 'try again' } };
    }
  });
  const retryHub = new Hub({ cfg: retryCfg, log: () => {} });
  retryHub.backoffMs = 20;
  try {
    await retryHub.start();
    await waitFor(() => retryHub.connected);
    await waitFor(() => retryDaemon.state.clients[0].destroyed);
    ok(retryDaemon.state.clients.length === 2 && retryHub.reconnectTimer === null,
      'connection: a failed subscription closes its socket and schedules one retry');
  } finally {
    await retryHub.stop();
    await retryDaemon.close();
    fs.rmSync(retryRoot, { recursive: true, force: true });
  }

  /* ---------------- durable outbound acknowledgement ---------------- */
  const sendRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-claim-'));
  const sendCfg = makeEnv(sendRoot, 'live', { outbox: { pollMs: 60000 } });
  const sendDaemon = await startFakeDaemon(sendCfg.hub.socketPath);
  const sendDb = makeFakeDb();
  const sendQuery = sendDb.query;
  const sendHub = new Hub({ cfg: sendCfg, db: sendDb, log: () => {} });
  let restarted, releaseClaim, failAck;
  try {
    await sendHub.start();
    await waitFor(() => sendHub.connected);
    const outbound = sendDb.addOutbox('note_to_self', 'survives shutdown');
    sendDb.query = async (sql, params) => {
      if (/set status = 'sent'/.test(sql)) return new Promise((resolve, reject) => { failAck = reject; });
      return sendQuery(sql, params);
    };
    const sendTask = assert.rejects(sendHub.pollOutbox(), /database unavailable/);
    await waitFor(() => failAck);
    let stopped = false;
    const shutdown = sendHub.stop().then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    ok(!stopped && fs.existsSync(sendHub.outboxReceiptFile),
      'outbox: shutdown waits for acknowledgement with a durable receipt already saved');
    failAck(new Error('database unavailable'));
    await Promise.all([sendTask, shutdown]);

    sendDb.query = sendQuery;
    restarted = new Hub({ cfg: sendCfg, db: sendDb, log: () => {} });
    await restarted.start();
    await waitFor(() => restarted.connected);
    ok(outbound.status === 'sent' && !fs.existsSync(restarted.outboxReceiptFile) &&
      sendDaemon.state.requests.filter(r => r.method === 'send').length === 1,
    'outbox: restart acknowledges a known delivery before recovering ambiguous claims');

    const unsent = sendDb.addOutbox('note_to_self', 'socket changed during claim');
    sendDb.query = async (sql, params) => {
      const result = await sendQuery(sql, params);
      if (/set status = 'sending' where id/.test(sql)) {
        await new Promise(resolve => { releaseClaim = resolve; });
      }
      return result;
    };
    const claim = restarted.pollOutbox();
    await waitFor(() => releaseClaim);
    restarted.rpc.close();
    await waitFor(() => !restarted.connected);
    releaseClaim();
    await claim;
    ok(unsent.status === 'pending' && sendDaemon.state.requests.filter(r => r.method === 'send').length === 1,
      'outbox: a socket that closes during a claim leaves an unsent row pending');
  } finally {
    if (releaseClaim) releaseClaim();
    if (failAck) failAck(new Error('database unavailable'));
    await sendHub.stop();
    if (restarted) await restarted.stop();
    await sendDaemon.close();
    fs.rmSync(sendRoot, { recursive: true, force: true });
  }

  /* ---------------- journal replay isolates a failed route ---------------- */
  const replayRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-replay-'));
  try {
    const replayHub = new Hub({ cfg: makeEnv(replayRoot, 'off'), log: () => {} });
    fs.writeFileSync(path.join(replayRoot, 'ca-inbox'), 'blocked directory');
    replayHub.journal.writeIncoming('01-failing', FIX('announcements-data.json'));
    replayHub.journal.writeIncoming('02-worship', FIX('worship-group.json'));
    await replayHub.replayIncoming();
    ok(replayHub.journal.listIncoming().map(f => path.basename(f)).join() === '01-failing.json' &&
      ls(replayHub.journal.songs).length === 1,
    'journal: a route failure keeps its envelope while later envelopes can proceed');
  } finally {
    fs.rmSync(replayRoot, { recursive: true, force: true });
  }

  /* ---------------- RpcClient basics ---------------- */
  const root4 = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rpc-'));
  const sock4 = path.join(root4, 's.sock');
  const daemon4 = await startFakeDaemon(sock4, { slow: () => ({ noReply: true }) });
  const rpc = new RpcClient({ socketPath: sock4 });
  await rpc.connect();
  let timedOut = false;
  try { await rpc.call('slow', {}, 100); } catch (e) { timedOut = e.code === 'ETIMEDOUT'; }
  ok(timedOut, 'rpc: a call with no answer times out instead of hanging');
  rpc.close();
  await daemon4.close();
  let refused = false;
  try { await new RpcClient({ socketPath: path.join(root4, 'missing.sock') }).connect(); } catch (_e) { refused = true; }
  ok(refused, 'rpc: connecting to a missing socket rejects');

  [root, root2, root3, root4].forEach(r => fs.rmSync(r, { recursive: true, force: true }));
  console.log('\nAll ' + passed + ' assertions passed.');
}

main().then(() => process.exit(0)).catch(e => {
  console.error('\nTEST FAILURE: ' + e.message + '\n' + (e.stack || ''));
  process.exit(1);
});
