'use strict';
const { get: getDb, DEFAULT_SETTINGS } = require('./db');
const query = require('./query');

// Every setting the admin UI can change, with the validation that keeps a bad
// value from ever reaching the display code.
const SPEC = {
  dwell_ms:              { type: 'int',  min: 2000, max: 60000 },
  transition_ms:         { type: 'int',  min: 0,    max: 5000 },
  shuffle:               { type: 'bool' },
  fit_mode:              { type: 'enum', values: ['fit', 'fill'] },
  boot_view:             { type: 'enum', values: ['admin', 'slideshow'] },
  admin_idle_timeout_ms: { type: 'int',  min: 0,    max: 3600000 },
  play_filter:           { type: 'filter' },
  // Captions. The master toggle is separate from the two field toggles so that
  // turning captions off and back on restores the fields the user had chosen
  // rather than resetting them.
  caption_enabled:         { type: 'bool' },
  caption_show_date:       { type: 'bool' },
  caption_show_location:   { type: 'bool' },
  // How hard a caption is restated for consecutive photos from the same day and
  // place. Only meaningful in sequential playback - shuffled is always full.
  caption_sequential_mode: { type: 'enum', values: ['always', 'on-change', 'only-change'] },
};

function coerce(key, raw) {
  const spec = SPEC[key];
  if (!spec) throw new Error('Unknown setting: ' + key);
  switch (spec.type) {
    case 'int': {
      const n = Math.round(Number(raw));
      if (!Number.isFinite(n)) throw new Error(key + ' must be a number');
      if (n < spec.min || n > spec.max) {
        throw new Error(key + ' must be between ' + spec.min + ' and ' + spec.max);
      }
      return String(n);
    }
    case 'bool':
      return (raw === true || raw === 1 || raw === '1' || raw === 'true') ? '1' : '0';
    case 'enum':
      if (!spec.values.includes(String(raw))) {
        throw new Error(key + ' must be one of: ' + spec.values.join(', '));
      }
      return String(raw);
    case 'ids': {
      const arr = Array.isArray(raw) ? raw : JSON.parse(String(raw || '[]'));
      if (!Array.isArray(arr)) throw new Error(key + ' must be an array');
      const ids = arr.map((n) => parseInt(n, 10)).filter((n) => Number.isInteger(n) && n > 0);
      return JSON.stringify([...new Set(ids)]);
    }
    case 'filter': {
      // Stored through the same normaliser the queries use, so a value that
      // came back out of the database cannot mean something different from the
      // one that went in.
      const obj = (raw && typeof raw === 'object') ? raw : JSON.parse(String(raw || '{}'));
      return JSON.stringify(query.compactFilter(obj));
    }
    default:
      throw new Error('bad spec');
  }
}

function decode(key, value) {
  const spec = SPEC[key];
  if (!spec) return value;
  switch (spec.type) {
    case 'int':  return parseInt(value, 10);
    case 'bool': return value === '1';
    case 'ids':  { try { return JSON.parse(value); } catch { return []; } }
    case 'filter': {
      try { return query.compactFilter(JSON.parse(value)); } catch { return {}; }
    }
    default:     return value;
  }
}

function all() {
  const rows = getDb().prepare('SELECT key, value FROM settings').all();
  const out = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) out[k] = decode(k, DEFAULT_SETTINGS[k]);
  for (const r of rows) if (SPEC[r.key]) out[r.key] = decode(r.key, r.value);
  return out;
}

function getOne(key) {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return decode(key, row ? row.value : DEFAULT_SETTINGS[key]);
}

// A fade cannot outlast the photo it is fading into. The dwell timer arms the
// next advance from the moment a photo appears, so a transition longer than the
// dwell means the next crossfade starts before the current one has finished:
// the frame never settles on a still picture and composites two full-size
// layers continuously. Checked only when one of the pair is being set, so an
// unrelated patch is never rejected by a bad pair that is already stored.
function checkTiming(encoded) {
  const map = Object.fromEntries(encoded);
  if (!('dwell_ms' in map) && !('transition_ms' in map)) return;
  const dwell = 'dwell_ms' in map ? parseInt(map.dwell_ms, 10) : getOne('dwell_ms');
  const transition = 'transition_ms' in map ? parseInt(map.transition_ms, 10) : getOne('transition_ms');
  if (transition > dwell) {
    throw new Error(
      'transition_ms (' + transition + ') cannot be longer than dwell_ms (' + dwell +
      '): the next photo would start before the fade into this one finished.'
    );
  }
}

/**
 * Apply a patch of settings atomically. Throws on the first invalid value and
 * writes nothing, so a bad request can never leave settings half-applied.
 */
function update(patch) {
  const encoded = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in SPEC)) continue;          // silently ignore unknown keys
    encoded.push([k, coerce(k, v)]);
  }
  checkTiming(encoded);
  const db = getDb();
  const stmt = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  db.transaction((rows) => { for (const [k, v] of rows) stmt.run(k, v); })(encoded);
  return all();
}

module.exports = { all, getOne, update, SPEC };
