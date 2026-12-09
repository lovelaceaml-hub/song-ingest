'use strict';

/* =================================================================
   firestore.js — Firestore REST GET/PATCH + typed-value codec.

   The New Song app stores plain JS objects in Firestore. Over the REST
   API those become "typed values" (stringValue / integerValue / ...).
   This module converts both directions and does GET/PATCH with a
   field-scoped updateMask so a PATCH only touches the fields we set.

   Timestamps: the app stores markedAt / sungAt / updatedAt / ingestedAt
   as plain millisecond numbers from Date.now() (see worship-duty-app
   song-lib.js). Those are large integers, so we encode them as
   integerValue — never as Firestore timestampValue. See encodeValue.

   No npm deps — Node's built-in global fetch (Node 18+) only.
   ================================================================= */

/* ---------- typed-value codec ---------- */

/** Encode one plain JS value into a Firestore typed-value object. */
function encodeValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    // Integers (including ms-epoch timestamps) → integerValue as a string,
    // which is how Firestore REST represents 64-bit ints. Non-integers →
    // doubleValue.
    if (Number.isInteger(v)) return { integerValue: String(v) };
    return { doubleValue: v };
  }
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) {
    return { arrayValue: { values: v.map(encodeValue) } };
  }
  if (typeof v === 'object') {
    return { mapValue: { fields: encodeFields(v) } };
  }
  throw new Error('encodeValue: unsupported type ' + typeof v);
}

/** Decode one Firestore typed-value object back into a plain JS value. */
function decodeValue(tv) {
  if (tv == null) return null;
  if ('nullValue' in tv) return null;
  if ('booleanValue' in tv) return tv.booleanValue;
  if ('integerValue' in tv) return Number(tv.integerValue);
  if ('doubleValue' in tv) return tv.doubleValue;
  if ('stringValue' in tv) return tv.stringValue;
  if ('timestampValue' in tv) return tv.timestampValue; // not used by us, pass through
  if ('arrayValue' in tv) {
    const vals = (tv.arrayValue && tv.arrayValue.values) || [];
    return vals.map(decodeValue);
  }
  if ('mapValue' in tv) {
    return decodeFields(tv.mapValue?.fields);
  }
  throw new Error('decodeValue: unknown typed value ' + JSON.stringify(tv));
}

/** Encode a whole plain object into a Firestore document `fields` map. */
function encodeFields(obj) {
  return Object.fromEntries(Object.entries(obj).map(([key, value]) => [key, encodeValue(value)]));
}

/** Decode a Firestore document's `fields` map into a plain object. */
function decodeFields(fields) {
  return Object.fromEntries(Object.entries(fields || {}).map(([key, value]) => [key, decodeValue(value)]));
}

/* ---------- REST client ---------- */

const REQUEST_TIMEOUT_MS = 15000;

/**
 * A tiny Firestore REST client bound to one project + apiKey.
 * @param {{projectId:string, apiKey:string, fetchImpl?:Function}} cfg
 */
function makeClient(cfg) {
  const projectId = cfg.projectId;
  const apiKey = cfg.apiKey;
  const doFetch = cfg.fetchImpl || fetch;
  const base = 'https://firestore.googleapis.com/v1/projects/' + projectId +
    '/databases/(default)/documents';

  function urlFor(collection, docId) {
    return base + '/' + encodeURIComponent(collection) + '/' +
      encodeURIComponent(docId) + '?key=' + encodeURIComponent(apiKey);
  }

  /**
   * GET a document. Returns the decoded plain object, or null on 404.
   * Throws a labeled "FIRESTORE 403" error on 403 (direct access refused).
   */
  async function getDoc(collection, docId) {
    const res = await doFetch(urlFor(collection, docId), { method: 'GET', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (res.status === 404) return null;
    if (res.status === 403) {
      throw new Error('FIRESTORE 403: direct reading of ' + collection + '/' + docId +
        ' refused. The database closed direct access on 2026-11-11; check the song ingest token.');
    }
    if (!res.ok) {
      const body = await safeText(res);
      throw new Error('Firestore GET ' + collection + '/' + docId + ' failed: ' +
        res.status + ' ' + body);
    }
    const json = await res.json();
    return decodeFields(json.fields || {});
  }

  /**
   * PATCH (upsert) a document, writing ONLY the given fields via an
   * updateMask. Fields not listed are left untouched on the server.
   * Returns the decoded server response.
   */
  async function patchDoc(collection, docId, fieldsObj) {
    const keys = Object.keys(fieldsObj);
    const mask = keys.map(k =>
      'updateMask.fieldPaths=' + encodeURIComponent(fieldPath(k))).join('&');
    const url = urlFor(collection, docId) + '&' + mask;
    const res = await doFetch(url, {
      method: 'PATCH',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: encodeFields(fieldsObj) })
    });
    if (res.status === 403) {
      throw new Error('FIRESTORE 403: direct writing of ' + collection + '/' + docId +
        ' refused. The database closed direct access on 2026-11-11; check the song ingest token.');
    }
    if (!res.ok) {
      const body = await safeText(res);
      throw new Error('Firestore PATCH ' + collection + '/' + docId + ' failed: ' +
        res.status + ' ' + body);
    }
    const json = await res.json();
    return decodeFields(json.fields || {});
  }

  return { getDoc: getDoc, patchDoc: patchDoc, _base: base };
}

/**
 * The same getDoc/patchDoc pair, through worship-duty-app's `songIngest`
 * function instead of the Firestore REST API. Since 2026-11-11 the song
 * collections are closed to anyone who is not signed in to the app, so this
 * is how the ingest reaches them: a POST with a bearer token.
 * @param {{url:string, token:string, fetchImpl?:Function}} cfg
 */
function makeEndpointClient(cfg) {
  const doFetch = cfg.fetchImpl || fetch;
  async function post(body, what) {
    const res = await doFetch(cfg.url, {
      method: 'POST',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.token },
      body: JSON.stringify(body)
    });
    if (res.status === 401) {
      throw new Error('SONG DATA TOKEN REFUSED: 401 ' + what +
        ' — the song-data token is missing or wrong (Keychain item worship-duty-song-ingest on the Mac).');
    }
    if (!res.ok) {
      const text = await safeText(res);
      throw new Error('Song data ' + what + ' failed: ' + res.status + ' ' + text);
    }
    return res.json();
  }

  async function getDoc(collection, docId) {
    const json = await post({ op: 'get', collection: collection, id: docId },
      'reading ' + collection + '/' + docId);
    return json && json.exists ? (json.data || {}) : null;
  }

  async function patchDoc(collection, docId, fieldsObj) {
    await post({ op: 'patch', collection: collection, id: docId, fields: fieldsObj },
      'writing ' + collection + '/' + docId);
    return fieldsObj;
  }

  return { getDoc: getDoc, patchDoc: patchDoc, _base: cfg.url };
}

/** Quote a top-level field path for updateMask if it needs it. Our field
    names are simple identifiers, but backtick-quote any with odd chars. */
function fieldPath(name) {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return name;
  return '`' + name.replace(/`/g, '\\`') + '`';
}

async function safeText(res) {
  try { return await res.text(); } catch (_e) { return ''; }
}

module.exports = {
  encodeValue, decodeValue, encodeFields, decodeFields,
  makeClient, makeEndpointClient, fieldPath
};
