#!/usr/bin/env node
'use strict';

/* =================================================================
   hub/rpc-send.js - one-shot sender through the signal-cli daemon.

   church-announcements (signalTransport "jsonrpc") spawns this instead
   of `signal-cli send`, keeping its synchronous sender API. Sending
   through the daemon removes the data-dir lock contention that the Mac
   setup retries around.

   Input: ONE JSON object on stdin (never argv, so message text never
   shows in a process listing):
     { "method": "send", "params": { "groupId": "...", "message": "...", "attachments": ["/path"] } }
     { "method": "send", "params": { "noteToSelf": true, "message": "..." } }
     { "method": "sendReaction", "params": { "groupId": "...", "targetAuthor": "...",
                                             "targetTimestamp": 123, "emoji": "..." } }
   Socket: --socket <path>, else env SIGNAL_SOCKET, else /run/signal-hub/signal.sock.

   Output: the JSON-RPC result on stdout. Exit codes:
     0 sent   2 signal-cli refused (stderr has its message)
     3 cannot reach the daemon   4 bad input   5 timeout
   A refusal that looks like an unlinked device prints "AUTH:" first.
   ================================================================= */

const { RpcClient, AUTH_RE } = require('./lib/rpc.js');

const ALLOWED = new Set(['send', 'sendReaction', 'listGroups']);

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => { data += c; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

/** Validate a request. Returns an error string, or null when fine. */
function validate(req) {
  if (!req || typeof req !== 'object') return 'request must be a JSON object';
  if (!ALLOWED.has(req.method)) return 'method not allowed: ' + req.method;
  const p = req.params || {};
  if (req.method === 'send') {
    if (typeof p.message !== 'string' || !p.message.length) return 'send needs a message';
    if (!p.groupId && p.noteToSelf !== true && !(Array.isArray(p.recipient) && p.recipient.length)) {
      return 'send needs groupId, recipient or noteToSelf';
    }
  }
  if (req.method === 'sendReaction') {
    if (!p.emoji || !p.targetAuthor || !p.targetTimestamp) return 'sendReaction needs emoji, targetAuthor, targetTimestamp';
  }
  return null;
}

async function sendOnce(req, opts) {
  const rpc = new RpcClient({ socketPath: opts.socketPath, connect: opts.connect });
  try {
    await rpc.connect();
  } catch (e) {
    return { code: 3, err: 'cannot reach signal-cli daemon at ' + opts.socketPath + ': ' + (e.code || e.message) };
  }
  try {
    const result = await rpc.call(req.method, req.params || {}, opts.timeoutMs || 90000);
    return { code: 0, out: JSON.stringify(result == null ? null : result) };
  } catch (e) {
    if (e.code === 'ETIMEDOUT') return { code: 5, err: e.message };
    const auth = e.authFailure || AUTH_RE.test(e.message);
    return { code: 2, err: (auth ? 'AUTH: ' : '') + e.message };
  } finally {
    rpc.close();
  }
}

async function main(argv) {
  const i = argv.indexOf('--socket');
  const socketPath = i !== -1 ? argv[i + 1] : (process.env.SIGNAL_SOCKET || '/run/signal-hub/signal.sock');
  let req;
  try { req = JSON.parse(await readStdin()); } catch (e) { return { code: 4, err: 'stdin is not JSON: ' + e.message }; }
  const bad = validate(req);
  if (bad) return { code: 4, err: bad };
  return sendOnce(req, { socketPath: socketPath });
}

if (require.main === module) {
  main(process.argv.slice(2)).then(r => {
    if (r.out) process.stdout.write(r.out + '\n');
    if (r.err) process.stderr.write(r.err + '\n');
    process.exit(r.code);
  });
}

module.exports = { validate, sendOnce, main };
