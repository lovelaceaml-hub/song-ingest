'use strict';

/* =================================================================
   worship-lib.test.js - loadWorshipLib(): the guard around the files
   song-ingest borrows from worship-duty-app (song-lib.js, song-seed.js).

   Live files good -> used, and a last-good copy is saved.
   Live files missing or broken -> the last-good copy is used, with a
   WARNING log line. Nothing usable at all -> a clear error.

   Run:  node test/worship-lib.test.js
   ================================================================= */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const ingest = require('../ingest.js');

const FIXLIB = path.join(__dirname, 'fixtures', 'worship-lib');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'worship-lib-test-'));
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); console.log('  ok  - ' + msg); passed++; }

try {
  const live = path.join(SCRATCH, 'live');
  const data = path.join(SCRATCH, 'data');
  fs.mkdirSync(live); fs.mkdirSync(data);
  ['song-lib.js', 'song-seed.js'].forEach(f => fs.copyFileSync(path.join(FIXLIB, f), path.join(live, f)));
  const cfg = { appJsPath: path.join(live, 'song-lib.js'), seedJsPath: path.join(live, 'song-seed.js'), minCatalogSongs: 20 };
  const lines = [];
  const log = m => lines.push(m);

  const a = ingest.loadWorshipLib(cfg, data, log);
  ok(a.source === 'live' && a.songs.length > 0 && typeof a.app.applySung === 'function', 'good live files are used');
  ok(fs.existsSync(path.join(data, 'worship-lib-cache', 'song-seed.js')) &&
     fs.existsSync(path.join(data, 'worship-lib-cache', 'song-lib.js')), 'a last-good copy is saved in the data dir');

  const moved = { appJsPath: path.join(SCRATCH, 'gone', 'song-lib.js'), seedJsPath: path.join(SCRATCH, 'gone', 'song-seed.js'), minCatalogSongs: 20 };
  const b = ingest.loadWorshipLib(moved, data, log);
  ok(b.source === 'cache' && b.songs.length === a.songs.length, 'a moved checkout falls back to the last-good copy');
  ok(lines.some(l => l.startsWith('WARNING worship-lib')), 'the fallback is logged as a WARNING');

  const part = a.songs.slice(0, Math.floor(a.songs.length * 0.75));
  fs.writeFileSync(path.join(live, 'song-seed.js'), 'window.SONG_SEED = { songs: ' + JSON.stringify(part) + ' };\n');
  const d = ingest.loadWorshipLib(cfg, data, log);
  ok(d.source === 'cache' && d.songs.length === a.songs.length, 'a catalog that shrank by a quarter is refused and the good copy kept');

  fs.writeFileSync(path.join(live, 'song-seed.js'), 'window.SONG_SEED = { songs: [] };\n');
  const c = ingest.loadWorshipLib(cfg, data, log);
  ok(c.source === 'cache' && c.songs.length === a.songs.length, 'an empty catalog is refused and the last-good copy is used');

  let threw = null;
  try { ingest.loadWorshipLib(moved, path.join(SCRATCH, 'empty-data'), log); } catch (e) { threw = e; }
  ok(threw && /no last-good copy/.test(threw.message), 'no live files and no copy -> a clear error');

  console.log('\nAll ' + passed + ' assertions passed.');
  fs.rmSync(SCRATCH, { recursive: true, force: true });
} catch (e) {
  console.error('\nTEST FAILURE: ' + e.message + '\n' + (e.stack || ''));
  fs.rmSync(SCRATCH, { recursive: true, force: true });
  process.exit(1);
}
