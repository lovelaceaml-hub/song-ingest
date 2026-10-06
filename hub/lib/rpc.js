'use strict';

/* =================================================================
   hub/lib/rpc.js - JSON-RPC 2.0 client for signal-cli's daemon on a
   UNIX socket (`signal-cli daemon --socket <path>`).

   Wire format: one JSON object per line, both directions. Requests carry
   an id and get one response; notifications ("receive") carry no id.
   With --receive-mode=manual, signal-cli only pushes "receive"
   notifications after `subscribeReceive`; their params are
   { subscription, result: { envelope, account } } (older builds put
   { envelope, account } directly in params; both are accepted by the hub).
   ================================================================= */

const net = require('net');
const { EventEmitter } = require('events');

// Errors that mean the linked device is gone: re-link by QR, do not retry.
const AUTH_RE = /not registered|unregistered|authorization failed|\b401\b|invalid session|not linked|deviceNotFound|AuthorizationFailedException/i;

class RpcClient extends EventEmitter {
  /**
   * opts: { socketPath, connect (test seam: () => net.Socket), defaultTimeoutMs }
   */
  constructor(opts) {
    super();
    this.socketPath = opts.socketPath;
    this.connectImpl = opts.connect || (() => net.createConnection(this.socketPath));
    this.defaultTimeoutMs = opts.defaultTimeoutMs || 60000;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.sock = null;
    this.closed = true;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const sock = this.connectImpl();
      this.sock = sock;
      sock.setEncoding('utf8');
      sock.on('connect', () => {
        this.closed = false;
        if (!settled) { settled = true; resolve(); }
      });
      sock.on('data', chunk => this._onData(chunk));
      sock.on('error', err => {
        if (!settled) { settled = true; reject(err); return; }
        this.emit('error', err);
      });
      sock.on('close', () => {
        this.closed = true;
        const err = new Error('signal-cli socket closed');
        err.code = 'ECLOSED';
        this.pending.forEach(p => { clearTimeout(p.timer); p.reject(err); });
        this.pending.clear();
        if (settled) this.emit('close');
        else { settled = true; reject(err); }
      });
    });
  }

  _onData(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (_e) { this.emit('garbage', line.length); continue; }
      if (msg && msg.id != null && this.pending.has(msg.id) && !msg.method) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) {
          const err = new Error('signal-cli ' + p.method + ': ' + (msg.error.message || 'error ' + msg.error.code));
          err.rpcError = msg.error;
          err.authFailure = AUTH_RE.test(String(msg.error.message || '')) ||
            AUTH_RE.test(JSON.stringify(msg.error.data || ''));
          p.reject(err);
        } else {
          p.resolve(msg.result);
        }
      } else if (msg && msg.method) {
        this.emit('notification', msg);
      }
    }
  }

  call(method, params, timeoutMs) {
    if (this.closed || !this.sock) return Promise.reject(Object.assign(new Error('not connected'), { code: 'ENOTCONN' }));
    const id = this.nextId++;
    const req = { jsonrpc: '2.0', id: id, method: method };
    if (params !== undefined) req.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error('signal-cli ' + method + ' timed out'), { code: 'ETIMEDOUT' }));
      }, timeoutMs || this.defaultTimeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.sock.write(JSON.stringify(req) + '\n');
    });
  }

  close() {
    try { if (this.sock) this.sock.end(); } catch (_e) { /* ignore */ }
  }
}

module.exports = { RpcClient, AUTH_RE };
