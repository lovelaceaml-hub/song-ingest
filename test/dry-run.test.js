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
  const batchData = path.join(SCRATCH, 'batch');
  const first = FIX('worship-group.json');
  const second = FIX('worship-group.json');
  const sentMessage = second.envelope.dataMessage;
  // Sync messages may carry only the inner timestamp.
  sentMessage.timestamp = first.envelope.timestamp + 1;
  delete second.envelope.timestamp;
  delete second.envelope.dataMessage;
  second.envelope.syncMessage = { sentMessage };
  let captured;
  let writeCount = 0;
  const batch = await ingest.run({
    configFile: cfgFile, overlayFile: null, dataDir: batchData, envelopes: [first, second],
    client: {
      getDoc: async () => {
        captured ??= fs.readdirSync(path.join(batchData, 'spool'));
        return null;
      },
      patchDoc: async collection => { if (collection === 'setlists') writeCount++; }
    }
  });
  ok(captured.length === 2, 'all fresh worship messages are spooled before the first remote read');
  ok(batch.processed === 2 && writeCount === 2, 'a synced post in the worship group reaches the setlist');
  const batchState = JSON.parse(fs.readFileSync(path.join(batchData, 'state.json'), 'utf8'));
  ok(Object.keys(batchState.processedIds).some(id => id.endsWith('-' + sentMessage.timestamp)),
    'synced worship posts use the inner timestamp for deduplication');

  const partialData = path.join(SCRATCH, 'partial');
  const partialTee = path.join(partialData, 'announcements');
  const partialConfig = path.join(SCRATCH, 'partial.json');
  fs.writeFileSync(partialConfig, JSON.stringify({
    ...cfg, tees: [{ dir: partialTee, groupIds: [H.ANN_GROUP] }]
  }));
  fs.writeFileSync(stub, [
    '#!/bin/sh', "cat <<'SIGNAL_TEST_INPUT'", JSON.stringify(first),
    JSON.stringify(FIX('announcements-data.json')), '{"incomplete":',
    'SIGNAL_TEST_INPUT', 'exit 2', ''
  ].join('\n'));
  const partial = await ingest.run({
    configFile: partialConfig, overlayFile: null, dataDir: partialData, client
  });
  ok(partial.processed === 1 && partial.error.includes('exit 2'),
    'a failed receive still processes every complete worship envelope already emitted');
  ok(fs.readdirSync(partialTee).length === 1, 'a failed receive still tees complete announcement envelopes');
  const partialState = JSON.parse(fs.readFileSync(path.join(partialData, 'state.json'), 'utf8'));
  ok(partialState.lastReceiveAt === 0, 'a failed receive does not advance the successful-receive timestamp');

  const journal = path.join(SCRATCH, 'journal');
  fs.mkdirSync(journal);
  const journalFile = path.join(journal, 'song.json');
  fs.writeFileSync(journalFile, JSON.stringify(first));
  fs.writeFileSync(journal + '-dry-run', 'blocking file');
  const journalCfg = path.join(SCRATCH, 'journal.json');
  fs.writeFileSync(journalCfg, JSON.stringify({ ...cfg, signalSource: 'journal', journalDir: journal }));
  await ingest.run({ configFile: journalCfg, overlayFile: null, dataDir: path.join(SCRATCH, 'shadow'), client, dryRun: true });
  ok(fs.existsSync(journalFile), 'a failed shadow archive move keeps the original journal file');
  fs.unlinkSync(journal + '-dry-run');
  fs.copyFileSync(journalFile, path.join(journal, 'duplicate.json'));
  await ingest.run({ configFile: journalCfg, overlayFile: null, dataDir: path.join(SCRATCH, 'shadow'), client, dryRun: true });
  ok(fs.readdirSync(journal).length === 0 && fs.readdirSync(journal + '-dry-run').length === 2,
    'shadow journal drains duplicate files without repeating a message');


  console.log('\nAll ' + passed + ' assertions passed.');
}

main().then(() => { fs.rmSync(SCRATCH, { recursive: true, force: true }); process.exit(0); })
  .catch(e => { console.error('\nTEST FAILURE: ' + e.message + '\n' + (e.stack || '')); fs.rmSync(SCRATCH, { recursive: true, force: true }); process.exit(1); });
