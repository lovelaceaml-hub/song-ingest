'use strict';

/* shadow-diff.test.js - the shadow-night comparison on synthetic data.
   Run:  node test/shadow-diff.test.js */

const assert = require('assert');
const sd = require('../deploy/shadow-diff.js');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); console.log('  ok  - ' + msg); passed++; }

const DATE = '2026-10-07';
const T = '2026-10-07T18:00:00.000Z';   // 11:00 Pacific on DATE
const W1 = '+15550100003-1791400000000';
const W2 = '+15550100003-1791400000999';

const macLog = [
  T + ' teed to church-announcements: 1791400000001-+15550100002.json',
  T + ' teed to church-announcements: 1791400000002-+15550100001.json',
  T + ' teed to my-memo: 1791400000002-+15550100001.json',
  T + ' teed to my-memo: 1791400000003-+15550100001.json',
  T + ' message ' + W1 + ' -> service 2026-10-07_morning (Third Day/Morning) songs=[014,015] via x',
  T + ' no confident matches for ' + W2 + ' (sender=A)',
  '2026-10-06T18:00:00.000Z teed to church-announcements: yesterday-+1.json',
  'garbage line'
];
const ocrRec = (side, text) => JSON.stringify({ at: T, kind: 'ocr', msgId: W1, file: 'att1', engine: side, chars: text.length, text });

const mac = sd.macDigest(macLog, [ocrRec('apple-vision', '#14\n15 The Feast of Tabernacles')], DATE);
ok(mac.routes['church-announcements'].length === 2 && mac.routes['my-memo'].length === 2,
  'mac-digest: tee lines for the day only, per route');
ok(Object.keys(mac.parses).length === 2 && mac.parses[sd.h(W1)].songs.join() === '014,015',
  'mac-digest: parse results from ingest.log, keyed by a hash of the message id');
ok(!JSON.stringify(mac).includes('15550100'), 'mac-digest: no phone numbers in the digest');

const vm = {
  v: 1, side: 'vm', date: DATE, notes: [],
  routes: {
    'church-announcements': [sd.h('1791400000001-+15550100002'), sd.h('1791400000002-+15550100001')],
    'my-memo': [sd.h('1791400000002-+15550100001')],
    songs: [sd.h('x'), sd.h('y')]
  },
  parses: {},
  ocr: {},
  memory: { usedPct: 61, swapUsedMb: 40 },
  hub: { rssMb: 55, parked: 0 }
};
sd.foldRecords(vm, [
  JSON.stringify({ at: T, kind: 'parse', msgId: W1, songs: ['015', '014'], serviceId: '2026-10-07_morning' }),
  JSON.stringify({ at: T, kind: 'parse', msgId: W2, songs: [], serviceId: null }),
  ocrRec('gcv', '#14 15 The Feast of Tabernacles')
], DATE);

const clean = sd.compare(mac, vm);
ok(clean.issues === 0 && /Clean/.test(clean.text), 'compare: matching days are clean');
ok(/my-memo: Mac 2, VM 1, only on Mac 1 \(expected/.test(clean.text),
  'compare: extra Mac-only Notes-to-Self in my-memo are expected, not an issue');
ok(/song parses: 2 of 2 identical/.test(clean.text) && /numbers identical/.test(clean.text),
  'compare: song parses equal (order ignored), OCR numbers identical');

vm.parses[sd.h(W1)].songs = ['014', '017'];
vm.ocr[sd.h(W1) + ':att1'].text = '#14 17 The Feast of Tabernacles';
vm.routes['church-announcements'].pop();
vm.memory.usedPct = 85;
const dirty = sd.compare(mac, vm);
ok(dirty.issues === 4, 'compare: a song mismatch, an OCR digit misread, a missing route copy and hot memory are 4 issues');
ok(/numbers DIFFER: Mac "14 15" VM "14 17"/.test(dirty.text), 'compare: the digit misread is shown');

console.log('\nAll ' + passed + ' assertions passed.');
