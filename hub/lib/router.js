'use strict';

/* =================================================================
   hub/lib/router.js - decide where one signal-cli envelope goes.

   Pure functions, no I/O. The chat lists are NOT duplicated here: they
   come from the same config the Mac uses (song-ingest config.json):
     groupId               the worship group     -> "songs" (song-ingest)
     tees[name].groupIds   each consumer's chats -> that consumer
     tees[name].noteToSelf Note-to-Self goes to that consumer too
   and where each consumer lives on the VM comes from the overlay's
   hub.routes[name]:
     { kind: "dir", dir }                    a local inbox (church-announcements)
     { kind: "supabase", consumer, noteToSelfPattern, noteToSelfPatternFlags }
                                             signal_hub.inbox (my-memo); a Note-to-Self
                                             only goes when its text matches the pattern
   A tee with no hub.routes entry is not routed on the VM.

   Envelopes with no content (receipts, typing, reactions) and envelopes
   from any chat not listed are dropped by the caller without being
   written anywhere or logged with content.

   The file base name `<timestamp>-<source>` is exactly the Mac tee's
   naming, so the shadow diff can compare the two sets name by name.
   ================================================================= */

const { extractRoutingInfo } = require('../../ingest.js');

/** Build the routing table from the merged song-ingest config. */
function buildRouting(cfg) {
  const hub = cfg.hub || {};
  const routesCfg = hub.routes || {};
  const routes = [];
  (cfg.tees || []).forEach(tee => {
    if (!tee || !tee.name) return;
    const r = routesCfg[tee.name];
    if (!r) return;
    const route = {
      name: tee.name,
      kind: r.kind,
      groupIds: Array.isArray(tee.groupIds) ? tee.groupIds.slice() : [],
      noteToSelf: !!tee.noteToSelf
    };
    if (r.kind === 'dir') route.dir = r.dir;
    else if (r.kind === 'supabase') {
      route.consumer = r.consumer || tee.name;
      route.pattern = r.noteToSelfPattern ? new RegExp(r.noteToSelfPattern, r.noteToSelfPatternFlags || '') : null;
    } else {
      throw new Error('hub.routes.' + tee.name + ': unknown kind "' + r.kind + '"');
    }
    routes.push(route);
  });
  return {
    account: cfg.signalAccount,
    songGroupId: cfg.groupId,
    songsEnabled: hub.songs !== false,
    routes: routes
  };
}

/** The message object inside either envelope shape. */
function messageOf(env) {
  const e = (env && env.envelope) || env || {};
  return e.dataMessage || (e.syncMessage && e.syncMessage.sentMessage) || {};
}

function timestampOf(env) {
  const e = (env && env.envelope) || env || {};
  return e.timestamp || (e.dataMessage && e.dataMessage.timestamp) ||
    (e.syncMessage && e.syncMessage.sentMessage && e.syncMessage.sentMessage.timestamp) || null;
}

/** Same base name the Mac tee uses: "<ts>-<source>" with unsafe chars replaced. */
function baseName(env) {
  const e = (env && env.envelope) || env || {};
  const ts = timestampOf(env) || Date.now();
  const sourceish = e.sourceNumber || e.sourceName || e.source || 'unknown';
  return (String(ts) + '-' + String(sourceish)).replace(/[^\w.+-]/g, '_');
}

/** Stable message key: source + timestamp, as song-ingest's messageId(). */
function msgKey(env) {
  const e = (env && env.envelope) || env || {};
  const src = e.sourceNumber || e.sourceUuid || e.sourceName || 'unknown';
  return String(src) + '-' + String(timestampOf(env) || 0);
}

/**
 * decide(env, routing) -> { hasContent, base, msgKey, ts, songs, targets:[route], labels:[...] }
 * `targets` is empty when nothing on the VM wants this envelope.
 */
function decide(env, routing) {
  const info = extractRoutingInfo(env, routing.account);
  const out = { hasContent: info.hasContent, base: null, msgKey: null, ts: null, songs: false, targets: [], labels: [] };
  if (!info.hasContent) return out;

  if (routing.songsEnabled && info.groupId && routing.songGroupId && info.groupId === routing.songGroupId) {
    out.songs = true;
    out.labels.push('songs');
  }
  const body = String(messageOf(env).message || messageOf(env).body || '');
  routing.routes.forEach(r => {
    const groupMatch = !!info.groupId && r.groupIds.indexOf(info.groupId) !== -1;
    let noteMatch = r.noteToSelf && info.isNoteToSelf;
    if (noteMatch && r.pattern) noteMatch = r.pattern.test(body);
    if (groupMatch || noteMatch) {
      out.targets.push(r);
      out.labels.push(r.name + (noteMatch && !groupMatch ? ':note-to-self' : ''));
    }
  });
  if (out.songs || out.targets.length) {
    out.base = baseName(env);
    out.msgKey = msgKey(env);
    out.ts = timestampOf(env);
  }
  return out;
}

module.exports = { buildRouting, decide, baseName, msgKey, timestampOf };
