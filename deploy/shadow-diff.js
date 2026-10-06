#!/usr/bin/env node
'use strict';

/* =================================================================
   deploy/shadow-diff.js - the shadow-night comparison (3 nights).

   The VM and the Mac are both linked devices with their own copy of
   every message, so for a few nights both process the same traffic:
   the Mac live, the VM with --dry-run. This tool compares them.

     vm-digest  [--date YYYY-MM-DD] [--publish]
         On the VM (signal-hub-shadow-digest.timer, 23:45 Pacific).
         Reads journal/routed-<date>.log, the song-ingest record file and
         hub-status.json. --publish stores the digest as one row in
         Supabase signal_hub.inbox (consumer "shadow-digest",
         msg_key "vm-<date>"), where the lead reads it with the Supabase MCP.
     mac-digest --ingest-log FILE[,FILE] [--record FILE] [--date YYYY-MM-DD]
         Anywhere, on a copy of the Mac's ~/tools/song-ingest/ingest.log
         (and .1) and, if the Mac runs the recordFile build, its
         shadow-record.jsonl (Apple Vision text).
     compare MAC.json VM.json
         Prints the report; exit 0 when nothing needs a look, 1 otherwise.

   Privacy: message ids and file base names contain phone numbers, so
   digests carry only a 16-hex sha256 of each. Message text never appears;
   OCR text of worship song-list images does (that is what is compared).
   ================================================================= */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA = process.env.SIGNAL_HUB_DATA || '/var/lib/signal-hub';
const TZ = 'America/Los_Angeles';

function h(s) { return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16); }

function dayOf(ms) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  const p = {};
  f.formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
  return p.year + '-' + p.month + '-' + p.day;
}

function arg(argv, name, dflt) {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : dflt;
}

function readLines(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch (_e) { return []; }
}

function emptyDigest(side, date) {
  return { v: 1, side: side, date: date, routes: {}, parses: {}, ocr: {}, notes: [] };
}

function addRoute(d, route, base) {
  (d.routes[route] = d.routes[route] || []).push(h(base));
}

/** Fold song-ingest record lines (JSON, with `at`) for one Pacific day into a digest. */
function foldRecords(d, lines, date) {
  lines.forEach(l => {
    let r;
    try { r = JSON.parse(l); } catch (_e) { return; }
    if (!r || !r.at || dayOf(Date.parse(r.at)) !== date) return;
    if (r.kind === 'parse') d.parses[h(r.msgId)] = { songs: r.songs || [], serviceId: r.serviceId || null };
    if (r.kind === 'ocr') d.ocr[h(r.msgId) + ':' + r.file] = { engine: r.engine, chars: r.chars, text: r.text || '' };
  });
}

/* ---------------- VM side ---------------- */

function vmDigest(date) {
  const d = emptyDigest('vm', date);
  readLines(path.join(DATA, 'journal', 'routed-' + date + '.log')).forEach(l => {
    const sp = l.indexOf(' ');
    if (sp > 0) addRoute(d, l.slice(0, sp), l.slice(sp + 1));
  });
  const rec = path.join(DATA, 'song-ingest', 'shadow-record.jsonl');
  foldRecords(d, readLines(rec + '.1').concat(readLines(rec)), date);
  try {
    const st = JSON.parse(fs.readFileSync(path.join(DATA, 'hub-status.json'), 'utf8'));
    d.hub = { mode: st.mode, connected: st.connected, rssMb: st.rssMb, parked: st.parked, dropped: st.dropped };
  } catch (_e) { d.notes.push('no hub-status.json'); }
  try {
    const mi = fs.readFileSync('/proc/meminfo', 'utf8');
    const kb = k => Number((new RegExp('^' + k + ':\\s+(\\d+)', 'm').exec(mi) || [])[1] || 0);
    d.memory = { usedPct: Math.round(100 - kb('MemAvailable') * 100 / kb('MemTotal')), swapUsedMb: Math.round((kb('SwapTotal') - kb('SwapFree')) / 1024) };
  } catch (_e) { /* not linux */ }
  try { d.gcv = JSON.parse(fs.readFileSync(path.join(DATA, 'ocr', 'gcv-usage.json'), 'utf8')); } catch (_e) { /* none yet */ }
  return d;
}

async function publish(d) {
  const configLib = require('../lib/config.js');
  const sb = require('../hub/lib/supabase.js');
  const cfg = configLib.loadConfig({ defaultFile: path.join(__dirname, '..', 'config.json') });
  const s = Object.assign({}, (cfg.hub && cfg.hub.supabase) || {});
  if (process.env.SIGNAL_HUB_SUPABASE_HOST) s.host = process.env.SIGNAL_HUB_SUPABASE_HOST;
  const pool = sb.makePool(s);
  try {
    await sb.publishInbox(pool, { consumer: 'shadow-digest', msgKey: 'vm-' + d.date + '-' + Date.now(), msgTs: Date.now(), envelope: d });
  } finally { await pool.end(); }
}

/* ---------------- Mac side ---------------- */

/** Parse the Mac's ingest.log lines (UTC ISO prefix) for one Pacific day. */
function macDigest(logLines, recordLines, date) {
  const d = emptyDigest('mac', date);
  logLines.forEach(line => {
    const sp = line.indexOf(' ');
    if (sp < 0) return;
    const ts = Date.parse(line.slice(0, sp));
    if (isNaN(ts) || dayOf(ts) !== date) return;
    const msg = line.slice(sp + 1);
    let m;
    if ((m = /^teed to ([^:]+): (.+)\.json$/.exec(msg))) addRoute(d, m[1], m[2]);
    else if ((m = /^message (\S+) -> service (\S+) .*songs=\[([^\]]*)\]/.exec(msg))) {
      d.parses[h(m[1])] = { songs: m[3] ? m[3].split(',') : [], serviceId: m[2] };
      addRoute(d, 'songs', m[1]);
    } else if ((m = /^no confident matches for (\S+) /.exec(msg))) {
      d.parses[h(m[1])] = { songs: [], serviceId: null };
      addRoute(d, 'songs', m[1]);
    }
  });
  if (recordLines.length) foldRecords(d, recordLines, date);
  else d.notes.push('no Mac record file: OCR text not compared (parse results still are)');
  // A worship message's base name differs from its msgId, so the songs route is
  // compared through parses, not names.
  delete d.routes.songs;
  return d;
}

/* ---------------- compare ---------------- */

function tokens(s) { return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/).filter(Boolean); }
function dice(a, b) {
  const A = new Set(tokens(a)), B = new Set(tokens(b));
  if (!A.size && !B.size) return 1;
  let i = 0; A.forEach(t => { if (B.has(t)) i++; });
  return (2 * i) / (A.size + B.size || 1);
}
function digits(s) { return (String(s || '').match(/\d+/g) || []).join(' '); }

function compare(mac, vm) {
  const out = [];
  let issues = 0;
  out.push('Shadow diff for ' + vm.date + (mac.date !== vm.date ? ' (Mac digest is for ' + mac.date + '!)' : ''));
  const routes = new Set(Object.keys(mac.routes).concat(Object.keys(vm.routes).filter(r => r !== 'songs')));
  routes.forEach(r => {
    const M = new Set(mac.routes[r] || []), V = new Set((vm.routes[r] || []).concat(vm.routes[r + ':off'] || []));
    const onlyMac = [...M].filter(x => !V.has(x)), onlyVm = [...V].filter(x => !M.has(x));
    // The Mac copies EVERY Note-to-Self to My Memo; the VM only "memo ..." ones.
    const expectMore = r === 'my-memo';
    const bad = onlyVm.length > 0 || (!expectMore && onlyMac.length > 0);
    if (bad) issues++;
    out.push((bad ? 'CHECK ' : 'ok    ') + r + ': Mac ' + M.size + ', VM ' + V.size +
      (onlyMac.length ? ', only on Mac ' + onlyMac.length + (expectMore ? ' (expected: non-memo Notes-to-Self)' : '') : '') +
      (onlyVm.length ? ', only on VM ' + onlyVm.length : ''));
  });
  const ids = new Set(Object.keys(mac.parses).concat(Object.keys(vm.parses)));
  let same = 0;
  ids.forEach(id => {
    const a = mac.parses[id], b = vm.parses[id];
    if (!a || !b) { issues++; out.push('CHECK worship message ' + id + ' only on ' + (a ? 'Mac' : 'VM')); return; }
    const sa = a.songs.slice().sort().join(','), sb2 = b.songs.slice().sort().join(',');
    if (sa === sb2 && a.serviceId === b.serviceId) same++;
    else { issues++; out.push('CHECK worship message ' + id + ': Mac [' + sa + '] ' + a.serviceId + ' vs VM [' + sb2 + '] ' + b.serviceId); }
  });
  out.push((ids.size === same ? 'ok    ' : 'CHECK ') + 'song parses: ' + same + ' of ' + ids.size + ' identical');
  Object.keys(vm.ocr).forEach(k => {
    const v = vm.ocr[k], m = mac.ocr[k];
    if (!m) { out.push('info  OCR ' + k + ': VM ' + v.engine + ' ' + v.chars + ' chars, no Mac text to compare'); return; }
    const sim = dice(m.text, v.text);
    const dig = digits(m.text) === digits(v.text);
    if (!dig || sim < 0.8) issues++;
    out.push((dig && sim >= 0.8 ? 'ok    ' : 'CHECK ') + 'OCR ' + k + ': ' + m.engine + ' vs ' + v.engine +
      ' word overlap ' + Math.round(sim * 100) + '%, numbers ' + (dig ? 'identical' : 'DIFFER: Mac "' + digits(m.text) + '" VM "' + digits(v.text) + '"'));
  });
  if (vm.memory) {
    const hot = vm.memory.usedPct >= 80;
    if (hot) issues++;
    out.push((hot ? 'CHECK ' : 'ok    ') + 'VM memory ' + vm.memory.usedPct + '% used, swap ' + vm.memory.swapUsedMb + ' MB' +
      (vm.hub ? ', hub RSS ' + vm.hub.rssMb + ' MB' : ''));
  }
  if (vm.hub && vm.hub.parked) { issues++; out.push('CHECK ' + vm.hub.parked + ' queue row(s) parked (Supabase unreachable?)'); }
  if (vm.gcv) out.push('info  Cloud Vision this month: ' + vm.gcv.count + ' of 900');
  mac.notes.concat(vm.notes).forEach(n => out.push('note  ' + n));
  out.push(issues ? '\n' + issues + ' item(s) need a look.' : '\nClean: nothing needs a look.');
  return { text: out.join('\n'), issues: issues };
}

/* ---------------- CLI ---------------- */

async function main(argv) {
  const cmd = argv[0];
  const date = arg(argv, '--date', dayOf(Date.now()));
  if (cmd === 'vm-digest') {
    const d = vmDigest(date);
    if (argv.includes('--publish')) { await publish(d); console.log('published shadow digest for ' + date); }
    else console.log(JSON.stringify(d, null, 2));
    return 0;
  }
  if (cmd === 'mac-digest') {
    const logs = String(arg(argv, '--ingest-log', '')).split(',').filter(Boolean);
    if (!logs.length) { console.error('mac-digest needs --ingest-log'); return 2; }
    const rec = arg(argv, '--record', null);
    const d = macDigest(logs.reduce((a, f) => a.concat(readLines(f)), []), rec ? readLines(rec + '.1').concat(readLines(rec)) : [], date);
    console.log(JSON.stringify(d, null, 2));
    return 0;
  }
  if (cmd === 'compare') {
    const mac = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
    const vm = JSON.parse(fs.readFileSync(argv[2], 'utf8'));
    const r = compare(mac.envelope && mac.side === undefined ? mac.envelope : mac, vm.envelope && vm.side === undefined ? vm.envelope : vm);
    console.log(r.text);
    return r.issues ? 1 : 0;
  }
  console.error('usage: shadow-diff.js vm-digest [--date D] [--publish] | mac-digest --ingest-log F[,F] [--record F] [--date D] | compare MAC.json VM.json');
  return 2;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error('shadow-diff: ' + e.message); process.exit(2); });
}

module.exports = { macDigest, vmDigest, compare, foldRecords, dayOf, h };
