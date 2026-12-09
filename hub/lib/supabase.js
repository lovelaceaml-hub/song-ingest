'use strict';

/* =================================================================
   hub/lib/supabase.js - the VM side of the signal_hub queue
   (Supabase project lv-preaching, schema signal_hub; SQL in
   hub/supabase/). Connects as the login role signal_hub_vm through the
   Supavisor session pooler with TLS verified against Supabase's CA.

   The role can only: insert inbox rows; read and update outbox rows;
   insert and read mirror_jobs. It cannot read My Memo's inbox back.

   Every function takes a `db` with query(sql, params) -> { rows, rowCount }
   (a pg.Pool in production, a fake in tests) and returns plain values.
   ================================================================= */

const fs = require('fs');
const path = require('path');

const MAX_BODY = 4000;

/** Read the role password from the systemd credential (or a path). */
function readPassword(opts) {
  const env = opts.env || process.env;
  const candidates = [];
  if (env.CREDENTIALS_DIRECTORY) candidates.push(path.join(env.CREDENTIALS_DIRECTORY, 'supabase_vm_password'));
  if (opts.passwordFile) candidates.push(opts.passwordFile);
  for (const f of candidates) {
    try {
      const v = fs.readFileSync(f, 'utf8').trim();
      if (v) return v;
    } catch (_e) { /* next */ }
  }
  return null;
}

/**
 * makePool(supabaseCfg) -> pg.Pool, or throws with a clear reason.
 * supabaseCfg: { host, port, database, user, caFile, passwordFile }
 */
function makePool(s, opts) {
  opts = opts || {};
  const password = readPassword({ env: opts.env, passwordFile: s.passwordFile });
  if (!password) throw new Error('no Supabase password (credential supabase_vm_password)');
  if (!s.caFile || !fs.existsSync(s.caFile)) throw new Error('Supabase CA file missing: ' + s.caFile);
  const { Pool } = require('pg');
  const pool = new Pool({
    host: s.host, port: s.port || 5432, database: s.database || 'postgres', user: s.user,
    password: password,
    ssl: { ca: fs.readFileSync(s.caFile, 'utf8'), rejectUnauthorized: true, servername: s.host },
    max: 2, idleTimeoutMillis: 60000, connectionTimeoutMillis: 15000,
    application_name: 'signal-hub'
  });
  // An idle client error must not crash the hub; the next query reconnects.
  pool.on('error', () => {});
  return pool;
}

/** Insert one inbox row; a repeat of the same (consumer, msg_key) is a no-op. Returns true if new. */
async function publishInbox(db, row) {
  const res = await db.query(
    'insert into signal_hub.inbox (consumer, msg_key, envelope, msg_ts) values ($1, $2, $3::jsonb, $4) ' +
    'on conflict do nothing',
    [row.consumer, row.msgKey, JSON.stringify(row.envelope), row.msgTs == null ? null : Number(row.msgTs)]);
  return res.rowCount === 1;
}

/** Insert one mirror job; a repeat dedupe_key is a no-op. */
async function publishMirrorJob(db, job) {
  const res = await db.query(
    'insert into signal_hub.mirror_jobs (kind, payload, dedupe_key) values ($1, $2::jsonb, $3) ' +
    'on conflict do nothing',
    [job.kind, JSON.stringify(job.payload), job.dedupe_key]);
  return res.rowCount === 1;
}

/** Claim the oldest pending outbox row (skip-locked). */
async function claimOutbox(db) {
  const res = await db.query(
    "update signal_hub.outbox set status = 'sending' where id = (" +
    "select id from signal_hub.outbox where status = 'pending' order by id limit 1 for update skip locked" +
    ') returning id, target_kind, body, dedupe_key', []);
  return res.rows && res.rows[0] ? res.rows[0] : null;
}

async function releaseUnsent(db, id) {
  await db.query("update signal_hub.outbox set status = 'pending' where id = $1 and status = 'sending'", [id]);
}

async function markSent(db, id, dedupeKey) {
  const result = await db.query(
    "update signal_hub.outbox set status = 'sent', sent_at = coalesce(sent_at, now()), error = null " +
    "where id = $1 and dedupe_key = $2", [id, dedupeKey]);
  return result.rowCount === 1;
}

async function markError(db, id, message) {
  await db.query("update signal_hub.outbox set status = 'error', error = $2 where id = $1",
    [id, String(message || 'error').slice(0, 300)]);
}

/**
 * A row left in 'sending' by a crash may or may not have gone out. It is
 * marked error, never resent blindly: the My Memo companion re-queues with
 * a new dedupe_key (job id plus attempt) if it still wants the reply.
 */
async function failInterrupted(db) {
  const res = await db.query(
    "update signal_hub.outbox set status = 'error', error = 'interrupted while sending; not resent' " +
    "where status = 'sending'", []);
  return res.rowCount || 0;
}

module.exports = { makePool, readPassword, publishInbox, publishMirrorJob, claimOutbox, releaseUnsent, markSent, markError, failInterrupted, MAX_BODY };
