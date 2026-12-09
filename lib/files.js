'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

/** Atomically replace a file after flushing the contents to disk. */
function writeFileDurable(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_e) { /* best effort */ }
    throw e;
  }

  try {
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } catch (_e) { /* directory fsync is not available on every filesystem */ }
}

function listJsonFiles(dir) {
  try {
    return fs.readdirSync(dir).filter(name => name.endsWith('.json'))
      .sort().map(name => path.join(dir, name));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

module.exports = { writeFileDurable, listJsonFiles };
