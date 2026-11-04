'use strict';

/* =================================================================
   test/helpers.js - a fixture config so tests run anywhere (the Mac,
   the VM, GitHub Actions) and never read the real config.json, the real
   worship-duty-app checkout, or anything under /Users/anthony.

   Identifiers here are fake: a 555 phone number and made-up group ids
   that match the envelopes in test/fixtures/.
   ================================================================= */

const path = require('path');

const ACCOUNT = '+15550100001';
const WORSHIP_GROUP = 'FAKEworshipGROUPidAAAAAAAAAAAAAAAAAAAAAAAAA=';
const ANN_GROUP = 'FAKEannouncementsGROUPidAAAAAAAAAAAAAAAAAAA=';
const LIB_DIR = path.join(__dirname, 'fixtures', 'worship-lib');

/** The shape of the real config.json, with fixture values. */
function baseConfig() {
  return {
    groupId: WORSHIP_GROUP,
    groupName: 'Fixture Worship Group',
    signalAccount: ACCOUNT,
    projectId: 'fixture-project',
    apiKey: 'fixture-not-a-key',
    signalCliBin: '/nonexistent/signal-cli',
    javaHome: '',
    // No ocrCmd and no ocr section: tests that need OCR inject lib/ocr deps.
    ocr: { backends: ['tesseract'], tesseract: { bin: '/nonexistent/tesseract' } },
    appJsPath: path.join(LIB_DIR, 'song-lib.js'),
    seedJsPath: path.join(LIB_DIR, 'song-seed.js'),
    confidence: { titleThreshold: 0.85, titleMargin: 0.05, bareNumberMin: 1, bareNumberMax: 483 },
    serviceDayRules: {
      Saturday: 'Sabbath Day', Tuesday: 'Third Day', attributionWindowDays: 1,
      defaultServiceLabel: 'Morning', timezone: 'America/Los_Angeles'
    },
    logMaxBytes: 1048576,
    minCatalogSongs: 20, // the fixture catalog is small; production defaults to 100
    lvZion: {
      enabled: true,
      url: 'https://example.invalid/api/internal/song-ingest',
      tokenEnv: 'LV_ZION_SONG_INGEST_TOKEN',
      timeoutMs: 10000,
      outboxDir: 'lvzion-outbox',
      maxDrainPerRun: 25,
      budgetMs: 60000
    },
    tees: []
  };
}

module.exports = { baseConfig, ACCOUNT, WORSHIP_GROUP, ANN_GROUP, LIB_DIR };
