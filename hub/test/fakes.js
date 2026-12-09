'use strict';

/* Test doubles for the hub: a signal-cli JSON-RPC daemon on a real UNIX
   socket, and an in-memory stand-in for the signal_hub Postgres schema. */

const net = require('net');

/** A fake `signal-cli daemon --socket` speaking newline-delimited JSON-RPC. */
function startFakeDaemon(socketPath, behavior) {
  behavior = behavior || {};
  const state = { requests: [], clients: [], subscribed: false };
  const server = net.createServer(sock => {
    state.clients.push(sock);
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const req = JSON.parse(line);
        state.requests.push(req);
        const custom = behavior[req.method] ? behavior[req.method](req) : undefined;
        let resp;
        if (custom && custom.error) resp = { jsonrpc: '2.0', id: req.id, error: custom.error };
        else if (custom && custom.noReply) continue;
        else if (custom !== undefined) resp = { jsonrpc: '2.0', id: req.id, result: custom.result };
        else if (req.method === 'subscribeReceive') { state.subscribed = true; resp = { jsonrpc: '2.0', id: req.id, result: 0 }; }
        else resp = { jsonrpc: '2.0', id: req.id, result: { timestamp: 1 } };
        sock.write(JSON.stringify(resp) + '\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise(resolve => server.listen(socketPath, () => resolve({
    server, state,
    /** Push a receive notification the way signal-cli 0.14 does in manual mode. */
    push(envelopePayload, legacyShape) {
      const params = legacyShape ? envelopePayload : { subscription: 0, result: envelopePayload };
      state.clients.forEach(c => c.write(JSON.stringify({ jsonrpc: '2.0', method: 'receive', params }) + '\n'));
    },
    close() { state.clients.forEach(c => c.destroy()); return new Promise(r => server.close(r)); }
  })));
}

/** In-memory signal_hub schema answering the exact SQL in hub/lib/supabase.js. */
function makeFakeDb() {
  const t = { inbox: [], outbox: [], mirror_jobs: [], fail: false, queries: [] };
  let seq = 1;
  t.query = async (sql, params) => {
    t.queries.push(sql);
    if (t.fail) throw new Error('connect ETIMEDOUT (fake)');
    if (/^insert into signal_hub\.inbox/.test(sql)) {
      const [consumer, msgKey, env, ts] = params;
      if (t.inbox.some(r => r.consumer === consumer && r.msg_key === msgKey)) return { rowCount: 0, rows: [] };
      t.inbox.push({ id: seq++, consumer, msg_key: msgKey, envelope: JSON.parse(env), msg_ts: ts });
      return { rowCount: 1, rows: [] };
    }
    if (/^insert into signal_hub\.mirror_jobs/.test(sql)) {
      const [kind, payload, key] = params;
      if (t.mirror_jobs.some(r => r.dedupe_key === key)) return { rowCount: 0, rows: [] };
      t.mirror_jobs.push({ id: seq++, kind, payload: JSON.parse(payload), dedupe_key: key });
      return { rowCount: 1, rows: [] };
    }
    if (/set status = 'sending' where id = \(/.test(sql)) {
      const row = t.outbox.find(r => r.status === 'pending');
      if (!row) return { rowCount: 0, rows: [] };
      row.status = 'sending';
      return { rowCount: 1, rows: [{ id: row.id, target_kind: row.target_kind, body: row.body, dedupe_key: row.dedupe_key }] };
    }
    if (/set status = 'pending' where id/.test(sql)) {
      const row = t.outbox.find(r => r.id === params[0] && r.status === 'sending');
      if (row) row.status = 'pending';
      return { rowCount: Number(Boolean(row)), rows: [] };
    }
    if (/set status = 'sent'/.test(sql)) {
      const row = t.outbox.find(r => r.id === params[0] && r.dedupe_key === params[1]);
      if (!row) return { rowCount: 0, rows: [] };
      row.status = 'sent';
      row.sent_at ||= new Date();
      return { rowCount: 1, rows: [] };
    }
    if (/set status = 'error', error = \$2/.test(sql)) {
      const row = t.outbox.find(r => r.id === params[0]); row.status = 'error'; row.error = params[1];
      return { rowCount: 1, rows: [] };
    }
    if (/where status = 'sending'/.test(sql)) {
      let n = 0;
      t.outbox.forEach(r => { if (r.status === 'sending') { r.status = 'error'; r.error = 'interrupted'; n++; } });
      return { rowCount: n, rows: [] };
    }
    throw new Error('fake db: unexpected SQL ' + sql);
  };
  t.addOutbox = (target_kind, body) => { const r = { id: seq++, target_kind, body, status: 'pending', dedupe_key: 'fixture-' + seq }; t.outbox.push(r); return r; };
  return t;
}

function waitFor(cond, ms) {
  const deadline = Date.now() + (ms || 3000);
  return new Promise((resolve, reject) => {
    const tick = () => {
      let v;
      try { v = cond(); } catch (_e) { v = false; }
      if (v) return resolve(v);
      if (Date.now() > deadline) return reject(new Error('timed out waiting'));
      setTimeout(tick, 20);
    };
    tick();
  });
}

module.exports = { startFakeDaemon, makeFakeDb, waitFor };
