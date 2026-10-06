'use strict';

/* =================================================================
   lib/ocr.js - pluggable OCR for song-list and announcement images.

   SHARED FILE: church-announcements carries a byte-identical copy as
   ocr-backend.js. Change both together (deploy/shadow-diff.sh compares
   their sha256). It is self-contained on purpose: no require() of
   anything outside Node's standard library.

   Backends, tried in the configured order until one succeeds:
     apple-vision  the existing ocr.py (pyobjc) subprocess. Mac only.
     gcv           Google Cloud Vision DOCUMENT_TEXT_DETECTION over REST.
                   Auth: the VM service account's access token from the
                   metadata server (no key file). A monthly counter shared
                   by every program on the host stops calls at the cap
                   (default 900; the free tier is 1,000 units a month).
     tesseract     local tesseract 5. LOW TRUST: digit misreads on phone
                   photos are common, so callers must not accept bare
                   numbers from its text (see result.lowTrust).

   Config (all optional):
     cfg.ocr = {
       backends: ["gcv", "tesseract"],
       appleVisionCmd: ["~/tools/song-ingest/venv/bin/python3", "~/tools/song-ingest/ocr.py"],
       gcv: { monthlyCap: 900, counterFile: "/var/lib/signal-hub/ocr/gcv-usage.json",
              timeoutMs: 20000, maxBytes: 15000000 },
       tesseract: { bin: "tesseract", lang: "eng", timeoutMs: 60000 }
     }
   Without cfg.ocr: cfg.ocrCmd (the old setting) means ["apple-vision"],
   which keeps the Mac exactly as it was. With neither: ["tesseract"].

   Every call logs one line: "OCR ok engine=<e> chars=<n> ms=<t>" or
   "OCR fail engine=<e>: <reason>", so silent failures are visible.
   Never throws.
   ================================================================= */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_CAP = 900;
const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const VISION_URL = 'https://vision.googleapis.com/v1/images:annotate';

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** The backend order this config asks for. */
function resolveBackends(cfg) {
  const o = (cfg && cfg.ocr) || null;
  if (o && Array.isArray(o.backends) && o.backends.length) return o.backends.slice();
  if (cfg && Array.isArray(cfg.ocrCmd) && cfg.ocrCmd.length) return ['apple-vision'];
  return ['tesseract'];
}

/** Month key in Pacific time, matching the billing month closely enough. */
function monthKey(nowMs) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' });
  const parts = {};
  f.formatToParts(new Date(nowMs)).forEach(p => { parts[p.type] = p.value; });
  return parts.year + '-' + parts.month;
}

/* ---------- the shared monthly counter ---------- */

function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (_e) { /* ignore */ }
}

/** Run fn while holding <file>.lock (O_EXCL). Stale locks over 30 s are broken. */
function withLock(file, fn) {
  const lock = file + '.lock';
  const deadline = Date.now() + 3000;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, 'wx');
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30000) { fs.unlinkSync(lock); continue; }
      } catch (_e) { continue; }
      if (Date.now() > deadline) throw new Error('OCR counter lock busy');
      sleepMs(50);
    }
  }
  try { return fn(); } finally {
    try { fs.closeSync(fd); } catch (_e) { /* ignore */ }
    try { fs.unlinkSync(lock); } catch (_e) { /* ignore */ }
  }
}

/**
 * Reserve one Cloud Vision unit. Returns { ok, count, cap, firstStop }.
 * The unit is reserved BEFORE the request because Google bills the
 * request whether or not it finds text.
 */
function reserveUnit(gcvCfg, nowMs) {
  const file = gcvCfg.counterFile;
  const cap = gcvCfg.monthlyCap != null ? gcvCfg.monthlyCap : DEFAULT_CAP;
  if (!file) return { ok: false, count: 0, cap: cap, reason: 'no counterFile configured' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withLock(file, () => {
    const month = monthKey(nowMs);
    let st = { month: month, count: 0, stopNotified: false };
    try {
      const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (prev && prev.month === month) st = prev;
    } catch (_e) { /* first use this month */ }
    if (st.count >= cap) {
      const firstStop = !st.stopNotified;
      if (firstStop) {
        st.stopNotified = true;
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(st));
        fs.renameSync(tmp, file);
      }
      return { ok: false, count: st.count, cap: cap, firstStop: firstStop, reason: 'monthly cap reached' };
    }
    st.count += 1;
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st));
    fs.renameSync(tmp, file);
    return { ok: true, count: st.count, cap: cap };
  });
}

/* ---------- backends ---------- */

function runAppleVision(cfg, imagePath, deps) {
  const cmd = (cfg.ocr && cfg.ocr.appleVisionCmd) || cfg.ocrCmd;
  if (!Array.isArray(cmd) || !cmd.length) return { ok: false, reason: 'no appleVisionCmd/ocrCmd configured' };
  const bin = expandHome(cmd[0]);
  const args = cmd.slice(1).map(expandHome).concat([imagePath]);
  const res = (deps.spawn || spawnSync)(bin, args, { encoding: 'utf8', timeout: 60000 }) || {};
  if (res.error) return { ok: false, reason: 'spawn failed: ' + res.error.message };
  if (res.status !== 0) {
    return { ok: false, reason: 'exit ' + res.status + (res.signal ? ' signal ' + res.signal : '') +
      ': ' + String(res.stderr || '').trim().slice(0, 200) };
  }
  return { ok: true, text: res.stdout || '' };
}

function runTesseract(cfg, imagePath, deps) {
  const t = (cfg.ocr && cfg.ocr.tesseract) || {};
  const args = [imagePath, 'stdout', '-l', t.lang || 'eng'];
  const res = (deps.spawn || spawnSync)(t.bin || 'tesseract', args,
    { encoding: 'utf8', timeout: t.timeoutMs || 60000 }) || {};
  if (res.error) return { ok: false, reason: 'spawn failed: ' + res.error.message };
  if (res.status !== 0) {
    return { ok: false, reason: 'exit ' + res.status + ': ' + String(res.stderr || '').trim().slice(0, 200) };
  }
  return { ok: true, text: res.stdout || '' };
}

async function fetchWithTimeout(fetchImpl, url, init, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try { return await fetchImpl(url, Object.assign({}, init, { signal: ac.signal })); }
  finally { clearTimeout(timer); }
}

async function runGcv(cfg, imagePath, deps, log) {
  const g = (cfg.ocr && cfg.ocr.gcv) || {};
  const fetchImpl = deps.fetch || globalThis.fetch;
  const timeoutMs = g.timeoutMs || 20000;
  let bytes;
  try { bytes = fs.readFileSync(imagePath); } catch (e) { return { ok: false, reason: 'read failed: ' + e.message }; }
  if (bytes.length > (g.maxBytes || 15000000)) return { ok: false, reason: 'image too large (' + bytes.length + ' bytes)' };

  let unit;
  try { unit = reserveUnit(g, deps.now ? deps.now() : Date.now()); }
  catch (e) { return { ok: false, reason: 'counter: ' + e.message }; }
  if (!unit.ok) {
    if (unit.firstStop) {
      log('OCR gcv STOP: monthly cap of ' + unit.cap + ' reached; using fallbacks until next month');
      if (deps.notify) deps.notify('OCR quota stop', 'Cloud Vision reached ' + unit.cap + ' images this month; using tesseract until the 1st');
    }
    return { ok: false, reason: unit.reason, quota: true };
  }

  let token;
  try {
    const tr = await fetchWithTimeout(fetchImpl, g.tokenUrl || METADATA_TOKEN_URL,
      { headers: { 'Metadata-Flavor': 'Google' } }, 5000);
    if (!tr.ok) return { ok: false, reason: 'metadata token HTTP ' + tr.status };
    token = (await tr.json()).access_token;
    if (!token) return { ok: false, reason: 'metadata token missing' };
  } catch (e) {
    return { ok: false, reason: 'metadata token: ' + e.message };
  }

  try {
    const body = JSON.stringify({ requests: [{
      image: { content: bytes.toString('base64') },
      features: [{ type: 'DOCUMENT_TEXT_DETECTION' }]
    }] });
    const res = await fetchWithTimeout(fetchImpl, g.url || VISION_URL, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body
    }, timeoutMs);
    if (!res.ok) return { ok: false, reason: 'vision HTTP ' + res.status };
    const json = await res.json();
    const r = (json && json.responses && json.responses[0]) || {};
    if (r.error) return { ok: false, reason: 'vision error ' + (r.error.code || '') + ' ' + String(r.error.message || '').slice(0, 120) };
    const text = (r.fullTextAnnotation && r.fullTextAnnotation.text) ||
      (r.textAnnotations && r.textAnnotations[0] && r.textAnnotations[0].description) || '';
    return { ok: true, text: text, unitsThisMonth: unit.count };
  } catch (e) {
    return { ok: false, reason: 'vision request: ' + e.message };
  }
}

/**
 * ocrImage(cfg, imagePath, log, deps) -> Promise<{ text, engine, ok, lowTrust, tried }>
 * deps (tests): { spawn, fetch, now, notify }
 */
async function ocrImage(cfg, imagePath, log, deps) {
  cfg = cfg || {};
  deps = deps || {};
  log = log || function () {};
  const name = path.basename(imagePath);
  const tried = [];
  for (const engine of resolveBackends(cfg)) {
    const started = Date.now();
    let r;
    try {
      if (engine === 'apple-vision') r = runAppleVision(cfg, imagePath, deps);
      else if (engine === 'gcv') r = await runGcv(cfg, imagePath, deps, log);
      else if (engine === 'tesseract') r = runTesseract(cfg, imagePath, deps);
      else r = { ok: false, reason: 'unknown OCR backend "' + engine + '"' };
    } catch (e) {
      r = { ok: false, reason: 'threw: ' + e.message };
    }
    const ms = Date.now() - started;
    tried.push(engine);
    if (r.ok) {
      const text = String(r.text || '');
      log('OCR ok engine=' + engine + ' chars=' + text.trim().length + ' ms=' + ms + ' file=' + name +
        (r.unitsThisMonth ? ' gcvUnitsThisMonth=' + r.unitsThisMonth : ''));
      return { text: text, engine: engine, ok: true, lowTrust: engine === 'tesseract', tried: tried };
    }
    log('OCR fail engine=' + engine + ' ms=' + ms + ' file=' + name + ': ' + r.reason);
  }
  return { text: '', engine: null, ok: false, lowTrust: false, tried: tried };
}

module.exports = { ocrImage, resolveBackends, reserveUnit, monthKey };
