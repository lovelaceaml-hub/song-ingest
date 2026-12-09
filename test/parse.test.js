'use strict';

/* =================================================================
   parse.test.js - parse.js had no tests. These pin down the rules that
   decide which songs get recorded, against a small fixture catalog
   (test/fixtures/worship-lib/song-seed.js: 001 to 041 with 034 missing,
   plus Appx. 2 and Appx. 6).

   Run:  node test/parse.test.js
   ================================================================= */

const assert = require('assert');
const path = require('path');
const parse = require('../parse.js');

global.window = global.window || {};
require(path.join(__dirname, 'fixtures', 'worship-lib', 'song-seed.js'));
const index = parse.buildIndex(global.window.SONG_SEED.songs);
const OPTS = { titleThreshold: 0.85, titleMargin: 0.05, bareNumberMin: 1, bareNumberMax: 483 };

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); console.log('  ok  - ' + msg); passed++; }
const ids = r => r.matches.map(m => m.id).sort();
const P = (text, extra) => parse.parseText(text, index, Object.assign({}, OPTS, extra || {}));

/* ---- normalize / tokens / dice ---- */
ok(parse.normalize('  Today’s the HOLY   Sabbath-Day! ') === "today s the holy sabbath day",
  'normalize: curly apostrophe, case, punctuation and spaces');
ok(parse.tokenDice('a b c', 'a b c') === 1 && parse.tokenDice('a b', 'c d') === 0,
  'tokenDice: identical sets 1, disjoint sets 0');

/* ---- explicit numbers ---- */
ok(JSON.stringify(ids(P('#14'))) === '["014"]', 'explicit: "#14" resolves to 014');
ok(JSON.stringify(ids(P('hymn 7 and song 9'))) === '["007","009"]', 'explicit: "hymn N" and "song N"');
ok(JSON.stringify(ids(P('No. 21'))) === '["021"]', 'explicit: "No. 21"');
ok(JSON.stringify(ids(P('we sang 015 today'))) === '["015"]', 'explicit: zero-padded 3-digit number');
ok(P('#14').matches[0].confidence === 0.98, 'explicit: confidence 0.98');
ok(JSON.stringify(ids(P('Appx 2'))) === '["appx-2"]', 'appendix: "Appx 2" -> appx-2');
ok(!ids(P('Appx 2')).includes('002'), 'appendix: the "2" inside "Appx 2" is not also read as song 002');
ok(JSON.stringify(ids(P('Appx #2'))) === '["appx-2"]', 'appendix: "Appx #2" is not also read as song 002');
const gap = P('#34');
ok(gap.matches.length === 0 && gap.skipped.some(s => /not in catalog/.test(s.reason)),
  'explicit: a number missing from the catalog (034) is skipped with a reason');

/* ---- bare numbers and list context ---- */
const lone = P('15');
ok(lone.matches.length === 0 && /without list context/.test(lone.skipped[0].reason),
  'bare: a lone number with no context is skipped');
ok(JSON.stringify(ids(P('15, 20'))) === '["015","020"]', 'bare: two numbers make list context');
ok(JSON.stringify(ids(P('songs today 15'))) === '["015"]', 'bare: a context word makes list context');
ok(JSON.stringify(ids(P('15', { fromImage: true }))) === '["015"]', 'bare: text from a trusted image is list context');
ok(P('15, 20').matches.every(m => m.confidence === 0.9 && m.method === 'bare-number'), 'bare: confidence 0.9');
ok(P('5, 500').matches.length === 0, 'bare: a number above bareNumberMax is ignored and does not make list context');

/* ---- the low-trust OCR rule ---- */
const low = P('Songs today: 15, 20', { rejectBareNumbers: true });
ok(low.matches.length === 0 && low.skipped.filter(s => /low-trust OCR/.test(s.reason)).length === 2,
  'low trust: every bare number is rejected, with a reason, even in list context');
ok(JSON.stringify(ids(P('#14 and 15', { rejectBareNumbers: true }))) === '["014"]',
  'low trust: explicit "#14" still counts, the bare 15 does not');
ok(JSON.stringify(ids(P('The Feast of Tabernacles', { rejectBareNumbers: true }))) === '["015"]',
  'low trust: titles still count');

/* ---- titles ---- */
const exact = P('Opening: The Day of Atonement');
ok(JSON.stringify(ids(exact)) === '["014"]' && exact.matches[0].method === 'title-exact',
  'title: exact phrase match');
ok(P('Opening: The Day of Atonementary').matches.length === 0,
  'title: a word prefix is not an exact phrase match');
const fuzzy = P('Praise God who is the light');
ok(JSON.stringify(ids(fuzzy)) === '["021"]' && fuzzy.matches[0].method === 'title-fuzzy',
  'title: fuzzy match above threshold with a clear margin');
ok(P('the new').matches.length === 0, 'title: a two-word fragment below threshold matches nothing');

/* ---- dedupe and priority ---- */
const both = P('#14 The Day of Atonement');
ok(both.matches.length === 1 && both.matches[0].method === 'explicit-number',
  'dedupe: the same song by number and title is recorded once, explicit wins');

/* ---- mergeResults ---- */
const merged = parse.mergeResults([P('#14'), P('#14, #15', { rejectBareNumbers: true }), P('15')]);
ok(JSON.stringify(merged.matches.map(m => m.id)) === '["014","015"]' && merged.skipped.length === 1,
  'mergeResults: first result wins per id, skipped lists concatenate');

console.log('\nAll ' + passed + ' assertions passed.');
