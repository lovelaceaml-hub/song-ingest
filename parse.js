'use strict';

/* =================================================================
   parse.js — extract song ids from free text / OCR text, with
   confidence gates. Pure functions, no I/O. The catalog index is
   built from the app's seed at module load.

   Matching philosophy (from the plan): never guess. Every returned
   match carries {id, method, confidence, evidence}. Anything that
   fails a gate is returned in `skipped` with a human reason, so the
   daemon can log why it was dropped.

   Number handling:
     - Explicit numbers (high confidence): "#14", "no. 14",
       "hymn 14" / "song 14", 3-digit "014", "Appx 1" -> "appx-1".
       Must exist in the catalog (gaps respected).
     - Bare 1..483 only in list context: >=2 numbers present, OR a
       context word nearby, OR the text came from an image (fromImage).
       A lone contextless number is skipped and logged.
     - opts.rejectBareNumbers (set for low-trust OCR text, i.e. tesseract):
       every bare number is skipped and logged; explicit numbers and
       titles still count.

   Title handling:
     - normalize (lowercase, NFKC, curly->straight quotes, strip
       punctuation, collapse whitespace).
     - exact normalized match / substring first.
     - else token-Dice similarity >= titleThreshold with a clear
       margin over the 2nd-best (best-second >= 0.05, or second below
       threshold). Ties / below-threshold are skipped.
   ================================================================= */

/* ---------- normalization ---------- */

/** Normalize a string for matching: NFKC, curly quotes -> straight,
    lowercase, strip punctuation, collapse whitespace. */
function normalize(s) {
  return String(s == null ? '' : s)
    .normalize('NFKC')
    .replace(/[‘’ʼ]/g, "'")   // curly single / modifier apostrophe
    .replace(/[“”]/g, '"')          // curly double quotes
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')        // strip punctuation (unicode-aware)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Split a normalized string into word tokens. */
function tokens(normStr) {
  return normStr ? normStr.split(' ').filter(Boolean) : [];
}

/** Sorensen–Dice similarity over the *token sets* of two normalized
    strings. Returns 0..1. Using sets keeps duplicate words from skewing
    the score and is robust to word order. */
function tokenDice(aNorm, bNorm) {
  const a = new Set(tokens(aNorm));
  const b = new Set(tokens(bNorm));
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  a.forEach(t => { if (b.has(t)) inter++; });
  return (2 * inter) / (a.size + b.size);
}

/* ---------- catalog index ---------- */

/**
 * Build a lookup index from the seed song array.
 * @param {Array<{id,number,category,title,durationSec}>} songs
 */
function buildIndex(songs) {
  const byId = new Map();          // canonical id -> song
  const byNumber = new Map();      // integer number -> id (numeric songs only)
  const byNormTitle = new Map();   // normalized full title -> id (for exact hits)
  const titleList = [];            // [{id, norm, tokens}] for fuzzy matching
  const appx = new Map();          // appendix N (int) -> id

  songs.forEach(song => {
    byId.set(song.id, song);
    const norm = normalize(song.title);
    if (!byNormTitle.has(norm)) byNormTitle.set(norm, song.id);
    titleList.push({ id: song.id, norm: norm });

    if (/^\d+$/.test(song.id)) {
      byNumber.set(parseInt(song.id, 10), song.id);
    } else {
      const m = /^appx-(\d+)$/.exec(song.id);
      if (m) appx.set(parseInt(m[1], 10), song.id);
    }
  });

  return { byId, byNumber, byNormTitle, titleList, appx, songs };
}

/* ---------- number extraction ---------- */

// Context words that make a bare number plausibly a song reference.
const CONTEXT_WORDS = /\b(song|songs|hymn|hymns|sang|sung|sing|praise|service|sabbath|worship|no|number|new\s+song)\b/i;

/** Map a catalog integer number to its id, respecting gaps. null if absent. */
function idForNumber(index, n) {
  return index.byNumber.has(n) ? index.byNumber.get(n) : null;
}

/**
 * Find explicit song-number references. Returns array of
 * {id|null, num, method, evidence, kind:'explicit'}.
 * kind is always 'explicit' here (high confidence when id resolves).
 */
function findExplicitNumbers(text, index) {
  const out = [];
  const seen = new Set();
  const spans = []; // [start,end) ranges consumed by explicit patterns

  function push(id, num, evidence, start, end) {
    spans.push([start, end]);
    const key = 'n:' + num;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id: id, num: num, method: 'explicit-number', evidence: evidence });
  }

  // Appendix: "Appx 1", "Appx. 1", "appendix 2"
  let re = /\b(?:appx\.?|appendix)\s*#?\s*(\d{1,2})\b/gi;
  let m;
  while ((m = re.exec(text))) {
    const n = parseInt(m[1], 10);
    const id = index.appx.has(n) ? index.appx.get(n) : null;
    push(id, 'appx-' + n, m[0].trim(), m.index, m.index + m[0].length);
  }

  // "#14", "no. 14", "no 14", "number 14", "hymn 14", "song 14"
  re = /(?:#|\b(?:no\.?|number|hymn|song)\s*)\s*(\d{1,3})\b/gi;
  // "Appx #2" was already read as appendix 2 above; do not read it as song 2 too.
  const inSpan = (a, b) => spans.some(([s0, e0]) => a < e0 && b > s0);
  while ((m = re.exec(text))) {
    if (inSpan(m.index, m.index + m[0].length)) continue;
    const n = parseInt(m[1], 10);
    const id = idForNumber(index, n);
    push(id, n, m[0].trim(), m.index, m.index + m[0].length);
  }

  // 3-digit zero-padded standalone, e.g. "014", "128"
  re = /\b(\d{3})\b/g;
  while ((m = re.exec(text))) {
    const n = parseInt(m[1], 10);
    const id = idForNumber(index, n);
    // Only count 3-digit tokens that actually resolve; a random "007"
    // that isn't in the catalog just falls through to bare handling.
    if (id) push(id, n, m[0].trim(), m.index, m.index + m[0].length);
  }

  return { matches: out, spans: spans };
}

/** Blank out the given [start,end) spans in text (replace with spaces) so a
    later bare-number scan does not re-match digits already consumed by an
    explicit pattern (e.g. the "1" in "Appx 1"). */
function maskSpans(text, spans) {
  if (!spans || !spans.length) return text;
  const arr = text.split('');
  spans.forEach(([s, e]) => { for (let i = s; i < e && i < arr.length; i++) arr[i] = ' '; });
  return arr.join('');
}

/**
 * Find bare 1..483 numbers, gated by list context.
 * Returns {matches:[...], skipped:[...]}. Each match/skip carries num.
 */
function findBareNumbers(text, index, opts) {
  opts = opts || {};
  const min = opts.bareNumberMin != null ? opts.bareNumberMin : 1;
  const max = opts.bareNumberMax != null ? opts.bareNumberMax : 483;
  const fromImage = !!opts.fromImage;
  // `contextText` is the ORIGINAL (unmasked) text, so list-context detection
  // (>=2 numbers / context words) reflects the whole message even when the
  // caller passes a masked `text` for the bare-digit scan itself.
  const contextText = opts.contextText != null ? opts.contextText : text;

  // All 1-3 digit integer tokens in range that resolve to a real song.
  const nums = [];
  const re = /\b(\d{1,3})\b/g;
  let m;
  while ((m = re.exec(text))) {
    const n = parseInt(m[1], 10);
    if (n < min || n > max) continue;
    nums.push({ n: n, evidence: m[0] });
  }

  // Count all in-range numbers in the original text for list-context.
  let totalNums = 0;
  const cre = /\b(\d{1,3})\b/g;
  let cm;
  while ((cm = cre.exec(contextText))) {
    const n = parseInt(cm[1], 10);
    if (n >= min && n <= max) totalNums++;
  }

  const hasContextWord = CONTEXT_WORDS.test(contextText);
  const listContext = fromImage || hasContextWord || totalNums >= 2;

  const matches = [];
  const skipped = [];
  const seen = new Set();
  nums.forEach(item => {
    if (seen.has(item.n)) return;
    seen.add(item.n);
    const id = idForNumber(index, item.n);
    if (!id) {
      skipped.push({ num: item.n, reason: 'number ' + item.n + ' not in catalog' });
      return;
    }
    if (opts.rejectBareNumbers) {
      // Low-trust OCR text (tesseract): a misread digit would be a different
      // real song, recorded silently. Only "#14"-style numbers and titles count.
      skipped.push({ num: item.n, reason: 'bare number ' + item.n + ' from low-trust OCR text rejected' });
      return;
    }
    if (!listContext) {
      skipped.push({ num: item.n, reason: 'bare number ' + item.n + ' without list context (lone, no context word)' });
      return;
    }
    matches.push({
      id: id, num: item.n, method: 'bare-number',
      evidence: item.evidence,
      context: fromImage ? 'image' : (hasContextWord ? 'context-word' : 'multi-number')
    });
  });

  return { matches: matches, skipped: skipped };
}

/* ---------- title extraction ---------- */

/**
 * Try to match catalog titles inside the text. Because we can't reliably
 * segment free text into title spans, we do two passes:
 *   1. exact / substring: any catalog normalized title that appears as a
 *      contiguous substring of the normalized text -> high confidence.
 *   2. fuzzy line/segment: split text on connectors ("and", "&", ",",
 *      newlines) and fuzzy-match each segment against the catalog, keeping
 *      only those clearing the threshold with a clear margin.
 * Returns {matches:[...], skipped:[...]}.
 */
function findTitles(text, index, opts) {
  opts = opts || {};
  const threshold = opts.titleThreshold != null ? opts.titleThreshold : 0.85;
  const margin = opts.titleMargin != null ? opts.titleMargin : 0.05;

  const matches = [];
  const skipped = [];
  const claimed = new Set(); // ids already matched, avoid dupes

  const normText = normalize(text);

  // Pass 1: exact substring of a full catalog title.
  index.titleList.forEach(entry => {
    if (!entry.norm) return;
    if (claimed.has(entry.id)) return;
    // guard against extremely short titles causing spurious substring hits
    if (tokens(entry.norm).length < 2) return;
    if (normText.includes(entry.norm)) {
      claimed.add(entry.id);
      matches.push({
        id: entry.id, method: 'title-exact', confidence: 0.97,
        evidence: index.byId.get(entry.id).title
      });
    }
  });

  // Pass 2: fuzzy per-segment.
  const segments = splitSegments(text);
  segments.forEach(seg => {
    const segNorm = normalize(seg);
    if (tokens(segNorm).length < 2) return; // too short to trust

    // score against every catalog title
    let best = { id: null, score: -1 };
    let second = { id: null, score: -1 };
    index.titleList.forEach(entry => {
      if (!entry.norm) return;
      const score = tokenDice(segNorm, entry.norm);
      if (score > best.score) {
        second = best;
        best = { id: entry.id, score: score };
      } else if (score > second.score) {
        second = { id: entry.id, score: score };
      }
    });

    if (best.id == null) return;
    if (claimed.has(best.id)) return;

    if (best.score >= threshold) {
      const clearMargin = (best.score - second.score) >= margin || second.score < threshold;
      if (clearMargin) {
        claimed.add(best.id);
        matches.push({
          id: best.id, method: 'title-fuzzy',
          confidence: Number(best.score.toFixed(3)),
          evidence: seg.trim() + ' ~ ' + index.byId.get(best.id).title
        });
      } else {
        skipped.push({
          segment: seg.trim(),
          reason: 'ambiguous title: "' + index.byId.get(best.id).title + '" (' +
            best.score.toFixed(2) + ') vs "' + index.byId.get(second.id).title +
            '" (' + second.score.toFixed(2) + ') — no clear margin'
        });
      }
    }
    // below threshold: not a title reference, stay silent (avoid log noise
    // from ordinary prose segments).
  });

  return { matches: matches, skipped: skipped };
}

/** Split free text into candidate title segments on connectors/newlines. */
function splitSegments(text) {
  return String(text || '')
    .split(/\n|,|;|&|\band\b|\bthen\b/i)
    .map(s => s.trim())
    .filter(Boolean);
}

/* ---------- top-level parse ---------- */

/**
 * Parse a full message text (body + OCR concatenated) into song matches.
 * @param {string} text
 * @param {object} index  from buildIndex()
 * @param {object} opts   { titleThreshold, bareNumberMin, bareNumberMax,
 *                          fromImage, titleMargin, rejectBareNumbers }
 * @returns {{matches:Array, skipped:Array}}
 *   matches: [{id, method, confidence, evidence}] deduped by id.
 *   skipped: [{reason, ...}] for audit logging.
 */
function parseText(text, index, opts) {
  opts = opts || {};
  text = String(text || '');
  const matches = [];
  const skipped = [];
  const byId = new Map();

  function add(match, confidence) {
    const id = match.id;
    if (id == null) return;
    if (byId.has(id)) return; // first (highest-priority) wins
    const rec = {
      id: id,
      method: match.method,
      confidence: confidence != null ? confidence : match.confidence,
      evidence: match.evidence
    };
    byId.set(id, rec);
    matches.push(rec);
  }

  // 1. Explicit numbers (highest confidence).
  const explicit = findExplicitNumbers(text, index);
  explicit.matches.forEach(e => {
    if (e.id) {
      add(e, 0.98);
    } else {
      skipped.push({ num: e.num, reason: 'explicit number "' + e.evidence + '" not in catalog' });
    }
  });

  // 2. Titles (exact then fuzzy).
  const titleRes = findTitles(text, index, opts);
  titleRes.matches.forEach(t => add(t));
  titleRes.skipped.forEach(s => skipped.push(s));

  // 3. Bare numbers with list context — but not digits already consumed by
  //    an explicit pattern (e.g. the "1" inside "Appx 1").
  const bareText = maskSpans(text, explicit.spans);
  const bareRes = findBareNumbers(bareText, index, Object.assign({}, opts, { contextText: text }));
  bareRes.matches.forEach(b => add(b, 0.9));
  bareRes.skipped.forEach(s => skipped.push(s));

  return { matches: matches, skipped: skipped };
}

/**
 * Merge several parseText results in priority order (first wins per id),
 * concatenating the skipped lists. Used when a message's trusted text (body,
 * Apple Vision, Cloud Vision) and its low-trust OCR text are parsed apart.
 */
function mergeResults(results) {
  const matches = [];
  const skipped = [];
  const seen = new Set();
  (results || []).forEach(r => {
    if (!r) return;
    (r.matches || []).forEach(m => {
      if (seen.has(m.id)) return;
      seen.add(m.id);
      matches.push(m);
    });
    (r.skipped || []).forEach(s => skipped.push(s));
  });
  return { matches: matches, skipped: skipped };
}

module.exports = {
  mergeResults,
  normalize, tokens, tokenDice, buildIndex,
  findExplicitNumbers, findBareNumbers, findTitles, splitSegments,
  maskSpans, parseText, CONTEXT_WORDS
};
