'use strict';

/* =================================================================
   lib/notify.js - one urgent-alert call for every host.

   darwin: a macOS notification through osascript (what ingest.js and
           lvzion.js always did).
   linux:  an ntfy push. The topic URL is a secret (anyone holding it can
           read the alerts), so it never comes from config.json. Order:
             1. opts.ntfyUrl                     (tests)
             2. env NTFY_URL
             3. $CREDENTIALS_DIRECTORY/ntfy_url   (systemd LoadCredential=)
             4. /etc/signal-hub/secrets/ntfy_url  (manual runs on the VM)
           The push is sent with curl reading its URL from stdin (-K -), so
           the topic never appears in a process listing.

   Never throws. Alert text is a fixed status line chosen by the caller;
   message content from Signal must never be passed in here.
   ================================================================= */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_SECRET_FILE = '/etc/signal-hub/secrets/ntfy_url';

function readFirstLine(file) {
  try {
    const v = fs.readFileSync(file, 'utf8').split('\n')[0].trim();
    return v || null;
  } catch (_e) { return null; }
}

/** Resolve the ntfy topic URL, or null when none is configured. */
function resolveNtfyUrl(opts) {
  opts = opts || {};
  if (opts.ntfyUrl) return opts.ntfyUrl;
  const env = opts.env || process.env;
  if (env.NTFY_URL && env.NTFY_URL.trim()) return env.NTFY_URL.trim();
  if (env.CREDENTIALS_DIRECTORY) {
    const v = readFirstLine(path.join(env.CREDENTIALS_DIRECTORY, 'ntfy_url'));
    if (v) return v;
  }
  return readFirstLine(opts.secretFile || DEFAULT_SECRET_FILE);
}

/** Quote a value for a curl config file. */
function curlQuote(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ') + '"';
}

/**
 * notify(title, message, opts) -> { ok, via, reason? }
 * opts: { platform, spawn, ntfyUrl, env, secretFile, priority, tags }
 */
function notify(title, message, opts) {
  opts = opts || {};
  const platform = opts.platform || process.platform;
  const spawn = opts.spawn || spawnSync;
  const t = String(title || 'Signal hub').slice(0, 80);
  const m = String(message || '').slice(0, 300);

  try {
    if (platform === 'darwin') {
      const esc = s => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const res = spawn('osascript', ['-e',
        'display notification "' + esc(m) + '" with title "' + esc(t) + '"'],
      { encoding: 'utf8', timeout: 10000 }) || {};
      return { ok: !res.error && res.status === 0, via: 'osascript' };
    }

    const url = resolveNtfyUrl(opts);
    if (!url) return { ok: false, via: 'none', reason: 'no ntfy URL configured' };
    const conf = [
      'url = ' + curlQuote(url),
      'header = ' + curlQuote('Title: ' + t),
      'header = ' + curlQuote('Priority: ' + (opts.priority || 'high')),
      'header = ' + curlQuote('Tags: ' + (opts.tags || 'warning')),
      'data = ' + curlQuote(m)
    ].join('\n') + '\n';
    const res = spawn('curl', ['-fsS', '-m', '15', '-o', '/dev/null', '-K', '-'],
      { input: conf, encoding: 'utf8', timeout: 20000 }) || {};
    return { ok: !res.error && res.status === 0, via: 'ntfy' };
  } catch (e) {
    return { ok: false, via: 'error', reason: e.message };
  }
}

module.exports = { notify, resolveNtfyUrl, curlQuote };
