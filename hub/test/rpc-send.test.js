'use strict';

/* rpc-send.test.js - the one-shot sender church-announcements spawns.
   Runs the real script as a child process against a fake daemon.
   Run:  node hub/test/rpc-send.test.js */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');
const { validate } = require('../rpc-send.js');
const { startFakeDaemon } = require('./fakes.js');

const SCRIPT = path.join(__dirname, '..', 'rpc-send.js');
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); console.log('  ok  - ' + msg); passed++; }

function run(args, input) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [SCRIPT].concat(args), { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('close', code => resolve({ code, out, err }));
    p.stdin.end(input);
  });
}

async function main() {
  ok(validate({ method: 'send', params: { groupId: 'g', message: 'm' } }) === null, 'validate: group send is fine');
  ok(/not allowed/.test(validate({ method: 'updateProfile', params: {} })), 'validate: other methods are refused');
  ok(/needs groupId/.test(validate({ method: 'send', params: { message: 'm' } })), 'validate: a send needs a destination');
  ok(/needs emoji/.test(validate({ method: 'sendReaction', params: { groupId: 'g' } })), 'validate: a reaction needs its target');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-send-'));
  const sock = path.join(root, 's.sock');
  const daemon = await startFakeDaemon(sock, {
    send: req => (req.params.message === 'locked out' ? { error: { code: -1, message: 'User is not registered.' } }
      : { result: { timestamp: 42, results: [] } })
  });

  const okRun = await run(['--socket', sock], JSON.stringify({ method: 'send', params: { groupId: 'g', message: 'hi "there"' } }));
  ok(okRun.code === 0 && JSON.parse(okRun.out).timestamp === 42, 'send: exit 0 and the daemon result on stdout');
  const sent = daemon.state.requests.find(r => r.method === 'send');
  ok(sent.params.message === 'hi "there"' && sent.params.groupId === 'g', 'send: params reach the daemon unchanged');

  const authRun = await run(['--socket', sock], JSON.stringify({ method: 'send', params: { noteToSelf: true, message: 'locked out' } }));
  ok(authRun.code === 2 && /^AUTH: /.test(authRun.err), 'send: an unlinked device exits 2 with an AUTH: prefix');

  const badRun = await run(['--socket', sock], 'not json');
  ok(badRun.code === 4, 'input: non-JSON stdin exits 4');

  const noDaemon = await run(['--socket', path.join(root, 'gone.sock')], JSON.stringify({ method: 'send', params: { groupId: 'g', message: 'm' } }));
  ok(noDaemon.code === 3 && /cannot reach/.test(noDaemon.err), 'socket: a missing daemon exits 3');

  await daemon.close();
  fs.rmSync(root, { recursive: true, force: true });
  console.log('\nAll ' + passed + ' assertions passed.');
}

main().then(() => process.exit(0)).catch(e => { console.error('TEST FAILURE: ' + e.stack); process.exit(1); });
