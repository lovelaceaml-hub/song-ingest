'use strict';

/* =================================================================
   lib/config.js - config file + host overlay.

   config.json in this repo is the Mac's config (tracked, as before).
   A host that is not the Mac (the cloud VM) keeps the same base file and
   layers a small overlay on top of it, named by an environment variable,
   so the shared values (group id, Firestore project, parser thresholds,
   service-day rules) live in exactly one place:

     SONG_INGEST_CONFIG          base file   (default: <repo>/config.json)
     SONG_INGEST_CONFIG_OVERLAY  overlay     (optional)
     SONG_INGEST_DATA_DIR        state, logs, spool, outbox (default: <repo>)

   Merge rule: plain objects merge key by key; anything else (arrays,
   strings, numbers, null) in the overlay replaces the base value.
   ================================================================= */

const fs = require('fs');

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const overrides = Object.entries(over).map(([key, value]) => {
    const previous = Object.hasOwn(base, key) ? base[key] : undefined;
    return [key, deepMerge(previous, value)];
  });
  return { ...base, ...Object.fromEntries(overrides) };
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * loadConfig({ configFile, overlayFile, env }) -> merged config object.
 * Explicit arguments win over the environment.
 */
function loadConfig(opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  const baseFile = opts.configFile || env.SONG_INGEST_CONFIG || opts.defaultFile;
  const overlayFile = opts.overlayFile !== undefined ? opts.overlayFile : env.SONG_INGEST_CONFIG_OVERLAY;
  let cfg = readJsonFile(baseFile);
  if (overlayFile) cfg = deepMerge(cfg, readJsonFile(overlayFile));
  return cfg;
}

/** Where state, logs, spool and outbox live. */
function resolveDataDir(opts, cfg, repoDir) {
  opts = opts || {};
  const env = opts.env || process.env;
  return opts.dataDir || env.SONG_INGEST_DATA_DIR || (cfg && cfg.dataDir) || repoDir;
}

module.exports = { deepMerge, loadConfig, resolveDataDir, isPlainObject };
