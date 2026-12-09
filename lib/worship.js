'use strict';

// Contract for the two files consumed from worship-duty-app.
function checkWorshipLib(songs, app, minSongs) {
  if (!app || typeof app.applySung !== 'function' || typeof app.serviceIdFor !== 'function') {
    throw new Error('song-lib.js lacks applySung/serviceIdFor');
  }
  const min = minSongs || 100;
  if (!Array.isArray(songs) || songs.length < min) {
    throw new Error('song-seed.js has only ' + (Array.isArray(songs) ? songs.length : 0) + ' songs (need ' + min + ')');
  }
  if (app.serviceIdFor('2026-01-03', 'Morning') !== '2026-01-03_morning') {
    throw new Error('serviceIdFor changed its output');
  }
}

function loadWorshipPair(seedFile, appFile, minSongs) {
  global.window ||= {};
  delete global.window.SONG_SEED;
  delete require.cache[require.resolve(seedFile)];
  delete require.cache[require.resolve(appFile)];
  // The seed publishes its catalog through window. The library exports its
  // pure functions under Node without starting the application.
  require(seedFile);
  const songs = global.window.SONG_SEED?.songs;
  const app = require(appFile);
  checkWorshipLib(songs, app, minSongs);
  return { songs, app };
}

module.exports = { checkWorshipLib, loadWorshipPair };
