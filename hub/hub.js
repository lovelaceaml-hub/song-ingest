'use strict';

/* =================================================================
   hub/hub.js - signal-hub: the one Signal reader on the cloud VM.

   signal-cli runs as a daemon on a UNIX socket with
   --receive-mode=manual (deploy/systemd/signal-cli.service). This
   long-running process:

     1. connects to the socket and calls subscribeReceive;
     2. for each envelope: decides its routes (lib/router.js). Envelopes
        with no content, or from chats nobody configured, are dropped at
        once: never written, never logged with content;
     3. writes each kept envelope to the write-ahead journal FIRST
        (lib/journal.js), then routes it:
          worship group          -> journal/songs/          (song-ingest.path)
          church-announcements   -> its inbox dir            (church-announcements.path)
          My Memo group, and "memo ..." Notes-to-Self
                                 -> Supabase signal_hub.inbox (the Mac companion)
     4. polls signal_hub.outbox every few seconds and sends My Memo
        replies through the same daemon;
     5. publishes Apple Notes / Calendar jobs that church-announcements
        wrote to hub.mirrorQueueDir into signal_hub.mirror_jobs (the Mac's
        signal-mirror agent performs them);
     6. writes <dataDir>/hub-status.json for deploy/heartbeat.sh.

   Supabase modes (hub.supabase.mode):
     off     nothing is published (My Memo envelopes are counted, not sent)
     shadow  inbox rows go to consumer "<consumer>-shadow"; no outbox sends,
             no mirror jobs (the shadow nights)
     live    the real thing (after cutover)

   On an authorization failure from signal-cli (device unlinked) the hub
   writes RELINK_NEEDED, sends one ntfy push, and stops reconnecting until
   a person removes the file after re-linking (deploy/RUNBOOK.md).

   Config: the song-ingest config.json plus the VM overlay
   (SONG_INGEST_CONFIG_OVERLAY), section "hub". Secrets arrive through
   systemd LoadCredential (CREDENTIALS_DIRECTORY): supabase_vm_password,
   ntfy_url.
   ================================================================= */

const fs = require('fs');
const path = require('path');

const configLib = require('../lib/config.js');
const { notify } = require('../lib/notify.js');
const { RpcClient, AUTH_RE } = require('./lib/rpc.js');
const router = require('./lib/router.js');
const { Journal, writeFileDurable } = require('./lib/journal.js');
const sb = require('./lib/supabase.js');

const REPO_DIR = path.join(__dirname, '..');

class Hub {
  /**
   * deps: { cfg, log, rpcFactory, db, notify, now, dataDir }
   *   rpcFactory() -> RpcClient-like (connect, call, close, EventEmitter)
   *   db           -> { query } or null
   */
  constructor(deps) {
    this.cfg = deps.cfg;
    this.h = this.cfg.hub || {};
    this.log = deps.log || (m => console.log(m));
    this.notify = deps.notify || notify;
    this.now = deps.now || Date.now;
    this.dataDir = deps.dataDir || this.h.dataDir || '/var/lib/signal-hub';
    this.rpcFactory = deps.rpcFactory || (() => new RpcClient({ socketPath: this.h.socketPath || '/run/signal-hub/signal.sock' }));
    this.db = deps.db || null;
    this.routing = router.buildRouting(this.cfg);
    this.journal = new Journal(this.h.journalDir || path.join(this.dataDir, 'journal'), { now: this.now });
    this.mode = (this.h.supabase && this.h.supabase.mode) || 'off';
    this.relinkFile = this.h.relinkFile || path.join(this.dataDir, 'RELINK_NEEDED');
    this.statusFile = path.join(this.dataDir, 'hub-status.json');
    this.mirrorQueueDir = this.h.mirrorQueueDir || null;
    this.myMemoGroupId = this.h.myMemoGroupId || this._teeGroup('my-memo');
    this.outboxEnabled = this.mode === 'live' && !(this.h.outbox && this.h.outbox.enabled === false);

    this.rpc = null;
    this.connected = false;
    this.stopping = false;
    this.backoffMs = 1000;
    this.queue = Promise.resolve();
    this.timers = [];
    this.outboxBusy = false;
    this.status = {
      pid: process.pid, startedAt: new Date(this.now()).toISOString(), mode: this.mode,
      connected: false, connectedSince: null, lastNotificationAt: null, lastEnvelopeAt: null,
      routed: {}, dropped: 0, parked: 0, incoming: 0, outboxSent: 0, outboxErrors: 0, mirrorPublished: 0
    };
  }

  _teeGroup(name) {
    const t = (this.cfg.tees || []).find(x => x && x.name === name);
    return t && t.groupIds && t.groupIds[0] ? t.groupIds[0] : null;
  }

  /* ---------------- lifecycle ---------------- */

  async start() {
    this.log('signal-hub starting: mode=' + this.mode + ' routes=' +
      this.routing.routes.map(r => r.name + '(' + r.kind + ')').join(',') + ' songs=' + this.routing.songsEnabled);
    if (this.db && this.outboxEnabled) {
      try {
        const n = await sb.failInterrupted(this.db);
        if (n) this.log('outbox: ' + n + ' row(s) left in sending by a previous run marked error (not resent)');
      } catch (e) { this.log('outbox: could not check interrupted rows: ' + e.message); }
    }
    await this.replayIncoming();
    this.connectLoop();
    // A tick is skipped while the previous one is still running, so a slow
    // Supabase cannot stack retries on top of each other.
    const every = (ms, fn) => {
      let busy = false;
      const t = setInterval(() => {
        if (busy) return;
        busy = true;
        Promise.resolve().then(fn).catch(e => this.log('timer error: ' + e.message)).finally(() => { busy = false; });
      }, ms);
      t.unref && t.unref();
      this.timers.push(t);
    };
    every(30000, () => this.retryParked());
    // Replays go through the same queue as live envelopes, so an envelope
    // still being processed live is never picked up a second time.
    // The queue never stays rejected: a failed replay must not skip the next
    // live envelope.
    every(60000, () => (this.queue = this.queue.then(() => this.replayIncoming())
      .catch(e => this.log('journal: replay error: ' + e.message))));
    every(30000, async () => this.writeStatus());
    every(6 * 3600000, async () => { const n = this.journal.prune(this.h.journalKeepDays || 7); if (n) this.log('journal: pruned ' + n + ' old item(s)'); });
    if (this.outboxEnabled) every((this.h.outbox && this.h.outbox.pollMs) || 5000, () => this.pollOutbox());
    if (this.mirrorQueueDir && this.mode === 'live') every(10000, () => this.publishMirrorQueue());
    this.writeStatus();
  }

  async stop() {
    this.stopping = true;
    this.timers.forEach(t => clearInterval(t));
    if (this.rpc) this.rpc.close();
    await this.queue.catch(() => {});
    this.writeStatus();
  }

  relinkNeeded() {
    return fs.existsSync(this.relinkFile);
  }

  raiseRelink(reason) {
    let fresh = false;
    try {
      fs.writeFileSync(this.relinkFile, new Date(this.now()).toISOString() + ' ' + String(reason).slice(0, 200) + '\n', { flag: 'wx' });
      fresh = true;
    } catch (_e) { /* already raised */ }
    this.log('AUTH FAILURE from signal-cli: RELINK_NEEDED ' + (fresh ? 'written' : 'already present') + '; not reconnecting until it is removed');
    if (fresh) this.notify('Signal hub', 'Signal link lost - relink needed (see RUNBOOK)');
  }

  connectLoop() {
    if (this.stopping) return;
    if (this.relinkNeeded()) {
      if (!this._relinkLogged) { this.log('RELINK_NEEDED present: waiting for it to be removed'); this._relinkLogged = true; }
      const t = setTimeout(() => this.connectLoop(), 60000); t.unref && t.unref();
      return;
    }
    this._relinkLogged = false;
    this.connectOnce().then(() => {
      this.backoffMs = 1000;
    }).catch(e => {
      this.connected = false;
      this.status.connected = false;
      if (e && e.authFailure) { this.raiseRelink(e.message); this.connectLoop(); return; }
      this.log('signal-cli connect failed (' + (e && (e.code || e.message)) + '); retry in ' + Math.round(this.backoffMs / 1000) + 's');
      const t = setTimeout(() => this.connectLoop(), this.backoffMs); t.unref && t.unref();
      this.backoffMs = Math.min(this.backoffMs * 2, 60000);
    });
  }

  async connectOnce() {
    const rpc = this.rpcFactory();
    this.rpc = rpc;
    rpc.on('notification', msg => this.onNotification(msg));
    rpc.on('error', e => this.log('signal-cli socket error: ' + e.message));
    rpc.on('close', () => {
      this.connected = false;
      this.status.connected = false;
      if (this.stopping) return;
      this.log('signal-cli socket closed; reconnecting');
      const t = setTimeout(() => this.connectLoop(), this.backoffMs); t.unref && t.unref();
      this.backoffMs = Math.min(this.backoffMs * 2, 60000);
    });
    await rpc.connect();
    // The journal is ready (replayed in start()), so it is now safe to ask for messages.
    const sub = await rpc.call('subscribeReceive', {}, 30000);
    this.connected = true;
    this.status.connected = true;
    this.status.connectedSince = new Date(this.now()).toISOString();
    this.log('signal-cli connected; subscribeReceive ok (subscription ' + JSON.stringify(sub) + ')');
    this.writeStatus();
  }

  /* ---------------- receive ---------------- */

  onNotification(msg) {
    if (!msg || msg.method !== 'receive') return;
    this.status.lastNotificationAt = new Date(this.now()).toISOString();
    const p = msg.params || {};
    if (p.error || p.exception) {
      const m = String((p.error && p.error.message) || (p.exception && p.exception.message) || 'receive error');
      this.log('receive error from signal-cli: ' + m.slice(0, 200));
      if (AUTH_RE.test(m)) this.raiseRelink(m);
      return;
    }
    const payload = p.result || p;
    if (!payload || !payload.envelope) return;
    this.queue = this.queue.then(() => this.processEnvelope(payload, null))
      .catch(e => this.log('ERROR routing envelope: ' + e.message));
  }

  /**
   * Route one envelope. `file` is set when replaying from incoming/.
   * Returns the decision (for tests).
   */
  async processEnvelope(env, file) {
    const d = router.decide(env, this.routing);
    if (!d.base) {
      // Not ours, or no content: dropped silently (a replayed file is removed).
      if (d.hasContent) this.status.dropped++;
      if (file) { try { fs.unlinkSync(file); } catch (_e) { /* ignore */ } }
      return d;
    }
    const inFile = file || this.journal.writeIncoming(d.base, env);

    if (d.songs) {
      this.journal.deliverSongs(d.base, env);
      this._routed('songs', d.base);
    }
    for (const r of d.targets) {
      if (r.kind === 'dir') {
        this.journal.deliverToDir(r.dir, d.base, env);
        this._routed(r.name, d.base);
      } else if (r.kind === 'supabase') {
        await this._publishSupabase(r, d, env);
      }
    }
    this.journal.complete(inFile);
    this.status.lastEnvelopeAt = new Date(this.now()).toISOString();
    return d;
  }

  _routed(name, base) {
    this.journal.noteRouted(name, base);
    this.status.routed[name] = (this.status.routed[name] || 0) + 1;
  }

  async _publishSupabase(route, d, env) {
    if (this.mode === 'off') { this._routed(route.name + ':off', d.base); return; }
    const consumer = this.mode === 'shadow' ? route.consumer + '-shadow' : route.consumer;
    const item = { consumer: consumer, msgKey: d.msgKey, msgTs: d.ts, envelope: env, route: route.name, base: d.base };
    if (!this.db) { this.journal.parkSupabase(item); this.status.parked++; return; }
    try {
      await sb.publishInbox(this.db, item);
      this._routed(route.name, d.base);
    } catch (e) {
      this.log('supabase publish failed (' + route.name + '), parked for retry: ' + String(e.message).slice(0, 160));
      this.journal.parkSupabase(item);
      this.status.parked++;
    }
  }

  async replayIncoming() {
    const files = this.journal.listIncoming();
    this.status.incoming = files.length;
    if (!files.length) return;
    this.log('journal: replaying ' + files.length + ' incoming envelope(s)');
    for (const f of files) {
      let env;
      try { env = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {
        this.log('journal: unreadable ' + path.basename(f) + ' moved aside: ' + e.message);
        try { fs.renameSync(f, f + '.bad'); } catch (_e) { /* ignore */ }
        continue;
      }
      try {
        await this.processEnvelope(env, f);
      } catch (e) {
        this.log('journal: replay of ' + path.basename(f) + ' failed, kept: ' + e.message);
        return;
      }
    }
    this.status.incoming = this.journal.listIncoming().length;
  }

  async retryParked() {
    if (!this.db || this.mode === 'off') return;
    const files = this.journal.listParked();
    for (const f of files) {
      let item;
      try { item = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_e) { fs.renameSync(f, f + '.bad'); continue; }
      try {
        await sb.publishInbox(this.db, item);
        fs.unlinkSync(f);
        this._routed(item.route || item.consumer, item.base || item.msgKey);
      } catch (e) {
        this.log('supabase retry failed; ' + files.length + ' parked: ' + String(e.message).slice(0, 120));
        return;
      }
    }
    this.status.parked = this.journal.listParked().length;
  }

  /* ---------------- send ---------------- */

  /** Params for a JSON-RPC send to an outbox target, or null if not allowed. */
  sendParams(targetKind, body) {
    const text = String(body || '');
    if (!text.trim() || text.length > sb.MAX_BODY) return null;
    if (targetKind === 'my_memo_group') {
      if (this.myMemoGroupId) return { groupId: this.myMemoGroupId, message: text };
      return { noteToSelf: true, message: text };
    }
    if (targetKind === 'note_to_self') return { noteToSelf: true, message: text };
    return null;
  }

  async pollOutbox() {
    if (!this.db || !this.outboxEnabled || !this.connected || this.outboxBusy) return;
    this.outboxBusy = true;
    try {
      for (let i = 0; i < 10; i++) {
        const row = await sb.claimOutbox(this.db);
        if (!row) break;
        const params = this.sendParams(row.target_kind, row.body);
        if (!params) {
          await sb.markError(this.db, row.id, 'refused: target_kind or body not allowed');
          this.status.outboxErrors++;
          continue;
        }
        try {
          await this.rpc.call('send', params, 60000);
          await sb.markSent(this.db, row.id);
          this.status.outboxSent++;
          this.log('outbox: sent row ' + row.id + ' (' + row.target_kind + ')');
        } catch (e) {
          this.status.outboxErrors++;
          await sb.markError(this.db, row.id, e.message);
          this.log('outbox: row ' + row.id + ' failed: ' + String(e.message).slice(0, 160));
          if (e.authFailure) { this.raiseRelink(e.message); break; }
        }
      }
    } finally {
      this.outboxBusy = false;
    }
  }

  /* ---------------- mirror jobs ---------------- */

  async publishMirrorQueue() {
    if (!this.db || !this.mirrorQueueDir) return;
    let files;
    try { files = fs.readdirSync(this.mirrorQueueDir).filter(f => f.endsWith('.json')).sort(); } catch (_e) { return; }
    for (const name of files) {
      const f = path.join(this.mirrorQueueDir, name);
      let job;
      try { job = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_e) { fs.renameSync(f, f + '.bad'); continue; }
      if (!job || (job.kind !== 'apple_note' && job.kind !== 'apple_calendar') || !job.dedupe_key) {
        this.log('mirror: ' + name + ' is not a valid job, moved aside');
        fs.renameSync(f, f + '.bad');
        continue;
      }
      try {
        await sb.publishMirrorJob(this.db, job);
        fs.unlinkSync(f);
        this.status.mirrorPublished++;
      } catch (e) {
        this.log('mirror: publish failed, will retry: ' + String(e.message).slice(0, 120));
        return;
      }
    }
  }

  /* ---------------- status ---------------- */

  writeStatus() {
    try {
      this.status.parked = this.journal.listParked().length;
      this.status.rssMb = Math.round(process.memoryUsage().rss / 1048576);
      this.status.writtenAt = new Date(this.now()).toISOString();
      fs.mkdirSync(this.dataDir, { recursive: true });
      writeFileDurable(this.statusFile, JSON.stringify(this.status, null, 2));
    } catch (_e) { /* best effort */ }
  }
}

/* ---------------- CLI ---------------- */

async function main() {
  const cfg = configLib.loadConfig({ defaultFile: path.join(REPO_DIR, 'config.json') });
  const h = cfg.hub || {};
  if (!h.socketPath) throw new Error('config has no hub section (set SONG_INGEST_CONFIG_OVERLAY to the VM overlay)');
  // Host-local settings live in /etc/signal-hub/*.env (set-mode.sh), not in the
  // tracked overlay: the mode (off | shadow | live) and the pooler host.
  h.supabase = Object.assign({}, h.supabase || {});
  if (process.env.SIGNAL_HUB_MODE) h.supabase.mode = process.env.SIGNAL_HUB_MODE;
  if (process.env.SIGNAL_HUB_SUPABASE_HOST) h.supabase.host = process.env.SIGNAL_HUB_SUPABASE_HOST;
  if (['off', 'shadow', 'live'].indexOf(h.supabase.mode || 'off') === -1) throw new Error('bad SIGNAL_HUB_MODE ' + h.supabase.mode);
  const mode = (h.supabase && h.supabase.mode) || 'off';
  let db = null;
  if (mode !== 'off') {
    try { db = sb.makePool(h.supabase); }
    catch (e) { console.log('supabase unavailable (' + e.message + '); rows will be parked and retried'); }
  }
  const hub = new Hub({ cfg: cfg, db: db, dataDir: h.dataDir });
  const shutdown = sig => {
    console.log('signal-hub: ' + sig + ', stopping');
    hub.stop().then(() => { if (db && db.end) return db.end(); }).finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  await hub.start();
}

if (require.main === module) {
  main().catch(e => { console.error('FATAL: ' + e.message); process.exit(1); });
}

module.exports = { Hub };
