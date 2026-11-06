'use strict';
/**
 * The metadata round-trip: the library's dates and places out as JSON,
 * corrected JSON back in.
 *
 * It exists because camera clocks are wrong. Exporting the metadata, handing it
 * to something that knows where the trip actually went, and pasting the answer
 * back is the entire repair - no SSH, no file editing, and above all no
 * rewriting of the image files. Corrections live in the database and nowhere
 * else, so the originals still carry whatever the camera recorded, and every
 * correction can be taken back.
 *
 * Three things here are deliberate and load-bearing:
 *
 *   Matching is on FILENAME, not id. The JSON makes a round trip through
 *   something that may drop or renumber ids; the filename is what the user
 *   recognises and what survives.
 *
 *   An absent key and a null are different instructions. Absent means "leave
 *   this alone", so a record carrying only a filename and a date is valid and
 *   touches only the date. Null means "remove the correction" and fall back to
 *   the EXIF date. Reading both as "no value" would silently wipe locations
 *   every time someone sent back dates alone.
 *
 *   Nothing is applied until it has all been checked. A payload with a bad date
 *   in it changes nothing at all, rather than half-applying and leaving the
 *   library in a state no one asked for.
 */
const { get: getDb } = require('./db');
const q = require('./query');
const exif = require('./exif');
const place = require('./place');

/** How many imports stay undoable. Older ones are pruned as new ones land. */
const KEEP_IMPORTS = 10;
const MAX_LOCATION = 120;
const MAX_RECORDS = 100000;

// --------------------------------------------------------------------- export

const EXPORT_COLUMNS =
  'p.id, p.original_name, p.taken_at, p.display_date, p.display_location, ' +
  'p.gps_time, p.gps_lat, p.gps_lon, p.place_label';

/**
 * The metadata for one filtered set, ordered by filename so two exports of the
 * same library diff cleanly.
 *
 * Every field something reasoning about these photos would need is here, and
 * nothing else: the EXIF the camera recorded, the correction currently in force
 * (null when there is none), and the albums, which are the only other context
 * that says what a photo is.
 *
 * Two of the keys are read-only context rather than instructions - the place
 * the coordinates resolve to, and the time off the satellite clock. They are
 * here because they are exactly what someone (or something) correcting a trip's
 * dates needs in front of it: a Canon file stamped -05:00 next to an iPhone
 * file from the same afternoon that knows it was in Bayreuth at 13:55. Only
 * display_date and display_location are read back on import; anything else in
 * the JSON is ignored, so these cannot be sent back as a change.
 */
function exportFor(filterOpts) {
  const filter = q.normaliseFilter(filterOpts || {});
  const base = q.buildWhere(filter);
  const db = getDb();

  const rows = db.prepare(
    'SELECT ' + EXPORT_COLUMNS + ' FROM photos p WHERE ' + base.sql +
    ' ORDER BY p.original_name COLLATE NOCASE ASC, p.id ASC'
  ).all(...base.params);

  const albums = albumsByPhoto(rows.map((r) => r.id));

  return rows.map((r) => ({
    filename: r.original_name,
    id: r.id,
    exif_date: r.taken_at || null,
    display_date: r.display_date || null,
    display_location: r.display_location || null,
    gps_date: r.gps_time || null,
    gps_place: r.place_label || null,
    albums: albums[r.id] || [],
  }));
}

/**
 * The complete record for one photo: every field the app knows how to hold,
 * always present, null where the answer is "nothing".
 *
 * The fixed shape is the point. A JSON view of an iPhone photo and one of a
 * Canon photo have the same keys in the same order, so the difference between
 * them is visible as values rather than as missing lines, and anything reading
 * these - a person, a script, a model asked to fix a trip's dates - can rely on
 * the shape without testing for it.
 */
function recordFor(row, albumNames) {
  if (!row) return null;
  let record = null;
  if (row.exif_json) {
    try { record = JSON.parse(row.exif_json); } catch { record = null; }
  }
  // A photo whose file has not been read yet still gets the full key set.
  const ex = { ...exif.blank(), ...(record || {}) };
  const drift = place.clockDrift(ex, row.gps_time);

  return {
    id: row.id,
    filename: row.original_name,
    format: row.format || null,
    bytes: row.bytes === undefined ? null : row.bytes,
    sha256: row.sha256 || null,
    width: row.width === undefined ? null : row.width,
    height: row.height === undefined ? null : row.height,
    original_width: row.orig_width === undefined ? null : row.orig_width,
    original_height: row.orig_height === undefined ? null : row.orig_height,
    added_to_library: row.created_at || null,
    albums: albumNames || [],

    // What the frame actually shows, and why it shows that and not something
    // else. Reading these four lines answers "where did this date come from?"
    // without opening anything.
    date_shown: q.effectiveDate(row),
    date_source: q.dateSource(row),
    location_shown: q.effectiveLocation(row),
    location_source: q.locationSource(row),

    // The links of the chain, each on its own so a correction can be checked
    // against what it overrode.
    corrected_date: row.display_date || null,
    corrected_location: row.display_location || null,
    camera_date: row.taken_at || null,
    gps_date: row.gps_time || null,
    file_date: row.file_mtime || null,

    // The camera clock against the satellites'. Null unless the photo carries
    // both, which is the only case where the comparison means anything.
    clock_offset_minutes: drift ? drift.minutes : null,
    clock_looks_wrong: drift ? drift.suspect : null,

    gps: {
      latitude: row.gps_lat === undefined ? null : row.gps_lat,
      longitude: row.gps_lon === undefined ? null : row.gps_lon,
      altitude_m: ex.gps_altitude,
      accuracy_m: ex.gps_accuracy_m,
      direction_deg: ex.gps_direction,
      speed_kmh: ex.gps_speed_kmh,
      utc: ex.gps_utc,
      satellites: ex.gps_satellites,
      map_datum: ex.gps_map_datum,
    },
    place: {
      label: row.place_label || null,
      city: row.place_city || null,
      region: row.place_admin1 || null,
      country: row.place_country || null,
      country_code: row.place_cc || null,
      timezone: row.place_tz || null,
      distance_km: row.place_km === undefined ? null : row.place_km,
      source: row.place_source || null,
    },
    exif: ex,
  };
}

/** The full records for a list of photo ids, in the order the ids were given. */
function recordsFor(ids) {
  const list = (ids || []).map((n) => parseInt(n, 10)).filter(Number.isInteger);
  if (!list.length) return [];
  const db = getDb();
  const rows = [];
  for (let i = 0; i < list.length; i += 500) {
    const slice = list.slice(i, i + 500);
    const marks = slice.map(() => '?').join(',');
    rows.push(...db.prepare('SELECT * FROM photos WHERE id IN (' + marks + ')').all(...slice));
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  const albums = albumsByPhoto(rows.map((r) => r.id));
  return list.map((id) => recordFor(byId.get(id), albums[id])).filter(Boolean);
}

function albumsByPhoto(ids) {
  const out = {};
  if (!ids.length) return out;
  const db = getDb();
  // Chunked: SQLite's default parameter ceiling is well under a large library.
  for (let i = 0; i < ids.length; i += 500) {
    const slice = ids.slice(i, i + 500);
    const marks = slice.map(() => '?').join(',');
    const rows = db.prepare(
      'SELECT ap.photo_id, a.name FROM album_photos ap JOIN albums a ON a.id = ap.album_id ' +
      'WHERE ap.photo_id IN (' + marks + ') ORDER BY a.name COLLATE NOCASE ASC'
    ).all(...slice);
    for (const r of rows) (out[r.photo_id] = out[r.photo_id] || []).push(r.name);
  }
  return out;
}

// ---------------------------------------------------------------- parsing

/**
 * Pull an array of records out of whatever was pasted in.
 *
 * Tolerant on purpose: the JSON has been through something that may have
 * wrapped it in an object, named the key differently, or fenced it in a
 * markdown code block. None of that is the user's mistake to fix by hand.
 */
function parse(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') return unwrap(raw);

  let text = String(raw == null ? '' : raw).trim();
  if (!text) throw bad('There is nothing to import - the box is empty.');

  // A fenced code block, as pasted straight out of a chat window.
  const fence = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/.exec(text);
  if (fence) text = fence[1].trim();

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw bad('That is not valid JSON: ' + e.message);
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') return unwrap(parsed);
  throw bad('The JSON must be a list of photo records, or an object containing one.');
}

function unwrap(obj) {
  for (const key of ['records', 'photos', 'items', 'data']) {
    if (Array.isArray(obj[key])) return obj[key];
  }
  // A single record on its own is a reasonable thing to paste.
  if (typeof obj.filename === 'string' || Number.isInteger(obj.id)) return [obj];
  throw bad('The JSON has no list of photo records in it. Expected an array, ' +
            'or an object with a "records" or "photos" key.');
}

function bad(message) {
  return Object.assign(new Error(message), { statusCode: 400, code: 'bad_payload' });
}

// -------------------------------------------------------------- validation

const DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/;

/**
 * Normalise a date to the 'YYYY-MM-DD HH:MM:SS' the rest of the app stores.
 *
 * These strings are wall-clock time at the place the photo was taken, so a
 * trailing Z or offset is read as decoration and dropped rather than shifted -
 * shifting would move a late-evening photo onto the wrong day, which is exactly
 * the kind of error this feature exists to repair.
 */
function normaliseDate(v) {
  const s = String(v).trim();
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const hh = m[4] === undefined ? 0 : +m[4];
  const mi = m[5] === undefined ? 0 : +m[5];
  const ss = m[6] === undefined ? 0 : +m[6];
  if (mo < 1 || mo > 12 || d < 1 || hh > 23 || mi > 59 || ss > 59) return null;
  // Reject a day that does not exist in that month - 2026-02-30 parses by shape
  // but is not a date, and would sort into the wrong place forever.
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    return null;
  }
  const p2 = (n) => String(n).padStart(2, '0');
  return y + '-' + p2(mo) + '-' + p2(d) + ' ' + p2(hh) + ':' + p2(mi) + ':' + p2(ss);
}

/** Everything in the library, indexed the way a filename match needs it. */
function buildIndex() {
  const rows = getDb().prepare(
    "SELECT id, original_name, display_date, display_location FROM photos WHERE status = 'ready'"
  ).all();
  const byName = new Map();
  const byStem = new Map();
  const byId = new Map();
  for (const r of rows) {
    byId.set(r.id, r);
    const name = String(r.original_name || '').trim().toLowerCase();
    push(byName, name, r);
    push(byStem, name.replace(/\.[^.]+$/, ''), r);
  }
  return { byName, byStem, byId };
}

function push(map, key, row) {
  if (!key) return;
  const list = map.get(key);
  if (list) list.push(row); else map.set(key, [row]);
}

/** Resolve one record to a library photo, or say why it could not be. */
function resolve(rec, idx) {
  const nameRaw = rec.filename === undefined || rec.filename === null ? '' : String(rec.filename).trim();
  if (nameRaw) {
    const name = nameRaw.toLowerCase();
    const exact = idx.byName.get(name);
    if (exact) return exact.length === 1 ? { row: exact[0] } : { ambiguous: nameRaw, count: exact.length };
    // Tolerate a missing or changed extension: "IMG_6212" should find
    // "IMG_6212.JPG".
    const stem = idx.byStem.get(name.replace(/\.[^.]+$/, ''));
    if (stem) return stem.length === 1 ? { row: stem[0] } : { ambiguous: nameRaw, count: stem.length };
    return { unmatched: nameRaw };
  }
  // Only when there is no filename at all, because ids are the field most
  // likely to have been mangled on the way through.
  if (rec.id !== undefined && rec.id !== null && Number.isInteger(Number(rec.id))) {
    const row = idx.byId.get(Number(rec.id));
    if (row) return { row };
    return { unmatched: '#' + rec.id };
  }
  return { noKey: true };
}

const CLEARING = new Set(['', 'null', 'none', 'unknown']);

/** What a record asks for on one field: unchanged, cleared, or a new value. */
function wanted(rec, key) {
  if (!(key in rec)) return { touch: false };
  const v = rec[key];
  if (v === null || v === undefined) return { touch: true, value: null };
  const s = String(v).trim();
  // A model asked to blank a field often writes the word rather than a JSON
  // null. Treating those as "clear this" is what the user meant.
  if (CLEARING.has(s.toLowerCase())) return { touch: true, value: null };
  return { touch: true, raw: s };
}

/**
 * Check a whole payload and work out exactly what it would change.
 *
 * This is the single code path: the preview shows what this returns, and
 * applying re-runs it and writes what it found. There is no second
 * interpretation of the JSON that could disagree with the one the user
 * approved.
 */
function plan(records) {
  if (!Array.isArray(records)) throw bad('The JSON must be a list of photo records.');
  if (records.length > MAX_RECORDS) {
    throw bad('That is ' + records.length + ' records; the limit is ' + MAX_RECORDS + '.');
  }

  const idx = buildIndex();
  const updates = [];
  const unmatched = [];
  const badDates = [];
  const longLocations = [];
  const notObjects = [];
  const noKey = [];
  const ambiguous = [];
  const seen = new Map();
  const duplicates = [];
  let unchanged = 0;

  records.forEach((rec, i) => {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      notObjects.push('record ' + (i + 1));
      return;
    }
    const hit = resolve(rec, idx);
    if (hit.noKey) { noKey.push('record ' + (i + 1)); return; }
    if (hit.ambiguous) { ambiguous.push(hit.ambiguous + ' (matches ' + hit.count + ' photos)'); return; }
    if (hit.unmatched) { unmatched.push(hit.unmatched); return; }

    const row = hit.row;
    // Two records for one photo are contradictory instructions, not a merge.
    const already = seen.get(row.id);
    if (already !== undefined) {
      duplicates.push(row.original_name);
      return;
    }
    seen.set(row.id, i);

    const changes = {};

    const wd = wanted(rec, 'display_date');
    if (wd.touch) {
      let value = null;
      if (wd.raw !== undefined) {
        value = normaliseDate(wd.raw);
        if (value === null) {
          badDates.push(String(rec.filename || row.original_name) + ': "' + wd.raw + '"');
          return;
        }
      }
      if ((row.display_date || null) !== value) {
        changes.display_date = { from: row.display_date || null, to: value };
      }
    }

    const wl = wanted(rec, 'display_location');
    if (wl.touch) {
      let value = null;
      if (wl.raw !== undefined) {
        if (wl.raw.length > MAX_LOCATION) {
          longLocations.push(String(rec.filename || row.original_name));
          return;
        }
        value = wl.raw;
      }
      if ((row.display_location || null) !== value) {
        changes.display_location = { from: row.display_location || null, to: value };
      }
    }

    if (!Object.keys(changes).length) { unchanged += 1; return; }
    updates.push({ id: row.id, filename: row.original_name, changes });
  });

  const problems = [];
  const add = (list, one, many) => {
    if (!list.length) return;
    problems.push({
      count: list.length,
      message: (list.length === 1 ? one : list.length + ' ' + many),
      values: list.slice(0, 20),
      more: Math.max(0, list.length - 20),
    });
  };
  add(notObjects, 'One entry is not a photo record.', 'entries are not photo records.');
  add(noKey, 'One record has no filename and no id, so it cannot be matched.',
      'records have no filename and no id, so they cannot be matched.');
  add(badDates, 'One record has a date that is not a valid date.',
      'records have a date that is not a valid date.');
  add(longLocations, 'One location is longer than ' + MAX_LOCATION + ' characters.',
      'locations are longer than ' + MAX_LOCATION + ' characters.');
  add(ambiguous, 'One filename matches more than one photo.',
      'filenames match more than one photo.');
  add(duplicates, 'One photo appears twice in the payload.',
      'photos appear more than once in the payload.');

  // Unmatched records are reported but do not block: exporting one album,
  // correcting it, and pasting it back against the whole library is a normal
  // thing to do, and the rest of the payload is still good.
  return {
    total: records.length,
    updates,
    unchanged,
    unmatched,
    problems,
    blocked: problems.length > 0,
  };
}

/** The preview the user approves: the plan, trimmed to what a screen can show. */
const PREVIEW_ROWS = 200;

function preview(raw) {
  const p = plan(parse(raw));
  return {
    total: p.total,
    willUpdate: p.updates.length,
    unchanged: p.unchanged,
    unmatchedCount: p.unmatched.length,
    unmatched: p.unmatched.slice(0, 50),
    unmatchedMore: Math.max(0, p.unmatched.length - 50),
    problems: p.problems,
    blocked: p.blocked,
    updates: p.updates.slice(0, PREVIEW_ROWS),
    updatesMore: Math.max(0, p.updates.length - PREVIEW_ROWS),
  };
}

// ----------------------------------------------------------------- applying

/**
 * Apply a payload. Re-plans rather than trusting a preview sent back by the
 * client, so what is written is decided against the library as it is now.
 */
function apply(raw, opts) {
  const o = opts || {};
  const p = plan(parse(raw));
  if (p.blocked) {
    const e = bad('The import was not applied because of problems in the payload.');
    e.preview = p;
    throw e;
  }
  if (!p.updates.length) {
    return { ok: true, importId: null, updated: 0, unchanged: p.unchanged,
             unmatched: p.unmatched.length, plan: p };
  }

  const db = getDb();
  const importId = db.transaction(() => {
    const info = db.prepare(
      'INSERT INTO metadata_imports (source, updated, note) VALUES (?, ?, ?)'
    ).run(o.source || 'import', p.updates.length, o.note || null);
    const id = Number(info.lastInsertRowid);

    // Snapshot BEFORE writing, and snapshot both fields whichever one changed:
    // an undo restores the row to exactly the state it was approved from.
    const snap = db.prepare(
      'INSERT INTO metadata_undo (import_id, photo_id, display_date, display_location) ' +
      'SELECT ?, id, display_date, display_location FROM photos WHERE id = ?'
    );
    const setDate = db.prepare('UPDATE photos SET display_date = ? WHERE id = ?');
    const setLoc = db.prepare('UPDATE photos SET display_location = ? WHERE id = ?');

    for (const u of p.updates) {
      snap.run(id, u.id);
      if (u.changes.display_date) setDate.run(u.changes.display_date.to, u.id);
      if (u.changes.display_location) setLoc.run(u.changes.display_location.to, u.id);
    }
    return id;
  })();

  prune();
  return { ok: true, importId, updated: p.updates.length, unchanged: p.unchanged,
           unmatched: p.unmatched.length, plan: p };
}

/**
 * Remove every correction in one filtered set, undoably.
 *
 * Built on the same import path rather than a bare UPDATE, so "clear all" is
 * exactly as reversible as anything else and shows up in the same history.
 */
/**
 * Take the camera's word for the date away and use the satellites' instead, for
 * a set of photos.
 *
 * This is the one-tap answer to the mismatch the photo panel reports: a camera
 * left on the wrong timezone, next to a GPS fix that knows both the instant and
 * the place. It is expressed as an ordinary correction and goes through apply()
 * like any other, so it lands in the history, it can be undone, and it never
 * touches taken_at or the file.
 *
 * Only photos that actually have a GPS time and disagree with it are touched;
 * asking for the whole library is therefore safe and does nothing to the
 * photographs whose clocks were right.
 */
function useGpsDates(ids) {
  const list = (ids || []).map((n) => parseInt(n, 10)).filter(Number.isInteger);
  if (!list.length) return { ok: true, importId: null, updated: 0, candidates: 0 };

  const db = getDb();
  const rows = [];
  for (let i = 0; i < list.length; i += 500) {
    const slice = list.slice(i, i + 500);
    const marks = slice.map(() => '?').join(',');
    rows.push(...db.prepare(
      'SELECT id, gps_time, display_date, taken_at FROM photos ' +
      "WHERE status = 'ready' AND gps_time IS NOT NULL AND id IN (" + marks + ')'
    ).all(...slice));
  }

  const records = rows
    .filter((r) => (r.display_date || r.taken_at || null) !== r.gps_time)
    .map((r) => ({ id: r.id, display_date: r.gps_time }));
  if (!records.length) return { ok: true, importId: null, updated: 0, candidates: rows.length };

  return { ...apply(records, { source: 'gps-clock', note: 'Dates taken from the GPS clock' }),
           candidates: rows.length };
}

/**
 * Drop a typed-in place in favour of the one the coordinates give, for a set of
 * photos.
 *
 * The brief for this work put it plainly: latitude and longitude are the most
 * accurate thing a photo carries, so they should win. They do not win
 * automatically, for one reason - display_location is the only way a person can
 * ever override a place, and a rule that made the coordinates unbeatable would
 * take that away. A day-level itinerary label pasted across a whole trip is
 * exactly the case the brief was about, though, so this makes discarding it one
 * tap: the photo panel shows both, and this replaces the one with the other.
 *
 * Like every other correction it is recorded and undoable, and it only touches
 * photos that actually have coordinates to fall back on.
 */
function useGpsPlaces(ids) {
  const list = (ids || []).map((n) => parseInt(n, 10)).filter(Number.isInteger);
  if (!list.length) return { ok: true, importId: null, updated: 0, candidates: 0 };

  const db = getDb();
  const rows = [];
  for (let i = 0; i < list.length; i += 500) {
    const slice = list.slice(i, i + 500);
    const marks = slice.map(() => '?').join(',');
    rows.push(...db.prepare(
      'SELECT id, display_location, place_label FROM photos ' +
      "WHERE status = 'ready' AND place_label IS NOT NULL AND id IN (" + marks + ')'
    ).all(...slice));
  }

  // Clearing the correction is what makes the coordinates show: the effective
  // location falls straight through to place_label.
  const records = rows
    .filter((r) => String(r.display_location || '').trim() &&
                   String(r.display_location).trim() !== r.place_label)
    .map((r) => ({ id: r.id, display_location: null }));
  if (!records.length) return { ok: true, importId: null, updated: 0, candidates: rows.length };

  return { ...apply(records, { source: 'gps-place', note: 'Places taken from the coordinates' }),
           candidates: rows.length };
}

function clearCorrections(filterOpts) {
  const filter = q.normaliseFilter(filterOpts || {});
  const base = q.buildWhere(filter);
  const rows = getDb().prepare(
    'SELECT p.original_name FROM photos p WHERE ' + base.sql +
    ' AND (p.display_date IS NOT NULL OR p.display_location IS NOT NULL)'
  ).all(...base.params);

  const records = rows.map((r) => ({
    filename: r.original_name, display_date: null, display_location: null,
  }));
  return apply(records, { source: 'clear-all', note: 'Cleared ' + records.length + ' corrections' });
}

/** Put back exactly what an import overwrote. */
function undo(importId) {
  const db = getDb();
  const id = parseInt(importId, 10);
  const imp = db.prepare('SELECT * FROM metadata_imports WHERE id = ?').get(id);
  if (!imp) throw Object.assign(new Error('That import is no longer on record.'), { statusCode: 404 });
  if (imp.undone) {
    throw Object.assign(new Error('That import has already been undone.'), { statusCode: 409 });
  }

  const restored = db.transaction(() => {
    const rows = db.prepare('SELECT * FROM metadata_undo WHERE import_id = ?').all(id);
    const stmt = db.prepare(
      'UPDATE photos SET display_date = ?, display_location = ? WHERE id = ?'
    );
    for (const r of rows) stmt.run(r.display_date, r.display_location, r.photo_id);
    db.prepare('UPDATE metadata_imports SET undone = 1 WHERE id = ?').run(id);
    return rows.length;
  })();

  return { ok: true, importId: id, restored };
}

/** The imports still undoable, newest first. */
function history() {
  return getDb().prepare(
    'SELECT id, at, source, updated, note, undone FROM metadata_imports ORDER BY id DESC LIMIT ?'
  ).all(KEEP_IMPORTS);
}

/** The most recent import that has not been undone. */
function lastUndoable() {
  return getDb().prepare(
    'SELECT id, at, source, updated, note FROM metadata_imports WHERE undone = 0 ORDER BY id DESC LIMIT 1'
  ).get() || null;
}

function prune() {
  const db = getDb();
  const cut = db.prepare(
    'SELECT id FROM metadata_imports ORDER BY id DESC LIMIT 1 OFFSET ?'
  ).get(KEEP_IMPORTS - 1);
  if (!cut) return;
  db.transaction(() => {
    db.prepare('DELETE FROM metadata_undo WHERE import_id < ?').run(cut.id);
    db.prepare('DELETE FROM metadata_imports WHERE id < ?').run(cut.id);
  })();
}

module.exports = {
  recordFor, recordsFor, useGpsDates, useGpsPlaces,
  exportFor, parse, plan, preview, apply, clearCorrections, undo, history,
  lastUndoable, normaliseDate, KEEP_IMPORTS, MAX_LOCATION,
};
