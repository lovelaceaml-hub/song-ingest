#!/usr/bin/env node
'use strict';

/* check-groups.js - after linking, confirm every configured chat is visible
   to the new device. Prints one line per chat NAME with found / MISSING;
   never prints group ids, numbers or message content.
   Run:  sudo -u signalhub node /opt/signal-hub/song-ingest/deploy/bin/check-groups.js */

const path = require('path');
const { RpcClient } = require('../../hub/lib/rpc.js');
const configLib = require('../../lib/config.js');

async function main() {
  const repo = path.join(__dirname, '..', '..');
  const cfg = configLib.loadConfig({
    defaultFile: path.join(repo, 'config.json'),
    overlayFile: process.env.SONG_INGEST_CONFIG_OVERLAY || '/etc/signal-hub/song-ingest.overlay.json'
  });
  const wanted = [{ label: 'worship (' + (cfg.groupName || 'song group') + ')', id: cfg.groupId }];
  (cfg.tees || []).forEach(t => (t.groupIds || []).forEach((id, i) => wanted.push({ label: t.name + ' chat ' + (i + 1), id })));

  const rpc = new RpcClient({ socketPath: (cfg.hub && cfg.hub.socketPath) || '/run/signal-hub/signal.sock' });
  await rpc.connect();
  const groups = await rpc.call('listGroups', {}, 60000);
  rpc.close();
  const byId = new Map((groups || []).map(g => [g.id, g]));
  let missing = 0;
  wanted.forEach(w => {
    const g = byId.get(w.id);
    if (g) console.log('found    ' + w.label + ': "' + g.name + '"' + (g.isMember === false ? ' (NOT a member)' : ''));
    else { missing++; console.log('MISSING  ' + w.label); }
  });
  console.log(missing ? '\n' + missing + ' chat(s) not visible yet. Group lists can take a few minutes to sync after linking; try again.' : '\nAll configured chats are visible.');
  process.exit(missing ? 1 : 0);
}

main().catch(e => { console.error('check-groups: ' + e.message); process.exit(2); });
