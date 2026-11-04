'use strict';

/* =================================================================
   dry-run.test.js - `node ingest.js --dry-run` must not lose anything:
   it never calls signal-cli receive (which would consume the batch) and
   never deletes a crash-recovery spool file.

   Run:  node test/dry-run.test.js
   ================================================================= */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const ingest = require('../ingest.js');
const H = require('./helpers.js');

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'dry-run-test-'));
const FIX = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); console.log('  ok  - ' + msg); passed++; }

async function main() {
  const marker = path.join(SCRATCH, 'receive-called');
  const stub = path.join(SCRATCH, 'signal-cli');
  fs.writeFileSync(stub, '#!/bin/sh\ntouch "' + marker + '"\n');
  fs.chmodSync(stub, 0o755);
  const cfg = Object.assign(H.baseConfig(), { signalCliBin: stub, tees: [] });
  cfg.lvZion = Object.assign({}, cfg.lvZion, { enabled: false });
  const cfgFile = path.join(SCRATCH, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));

  const data = path.join(SCRATCH, 'data');
  const spool = path.join(data, 'spool');
  fs.mkdirSync(spool, { recursive: true });
  const spooled = path.join(spool, '0001-left-over.json');
  fs.writeFileSync(spooled, JSON.stringify(FIX('worship-group.json')));

  const patches = [];
  const client = { getDoc: async () => null, patchDoc: async (...a) => { patches.push(a); } };
  const res = await ingest.run({ configFile: cfgFile, overlayFile: null, dataDir: data, client, dryRun: true });

  ok(res.configured === true, 'dry-run completes');
  const logText = fs.readFileSync(path.join(data, 'ingest.log'), 'utf8');
  ok(!/ERROR/.test(logText), 'the left-over spool file was processed without errors');
  ok(!fs.existsSync(marker), 'dry-run does not call signal-cli receive');
  ok(fs.existsSync(spooled), 'dry-run keeps the left-over spool file');
  ok(patches.length === 0, 'dry-run writes nothing to Firestore');
  console.log('\nAll ' + passed + ' assertions passed.');
}

main().then(() => { fs.rmSync(SCRATCH, { recursive: true, force: true }); process.exit(0); })
  .catch(e => { console.error('\nTEST FAILURE: ' + e.message + '\n' + (e.stack || '')); fs.rmSync(SCRATCH, { recursive: true, force: true }); process.exit(1); });
