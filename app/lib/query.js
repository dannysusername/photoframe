'use strict';
/**
 * One place where "which photos, in what order, and where does the next page
 * start" is decided.
 *
 * Both the admin grid and the slideshow playlist go through here, which is what
 * makes "filter to Germany 2026, press Start Slideshow, and that is what plays"
 * true by construction rather than by keeping two query builders in step.
 *
 * Pagination is keyset (cursor), never OFFSET. Photos arrive while the user is
 * paging through the grid, and every insert shifts an offset - page 2 then
 * repeats rows from page 1 or skips rows entirely. A cursor names the last row
 * actually seen, so an insert anywhere else in the set cannot move the window.
 */

/**
 * The effective date: the single date used for ordering, filtering and display
 * everywhere in the app. Fix a date and the ordering fixes itself.
 *
 *   display_date (a correction) -> EXIF DateTimeOriginal -> the time derived
 *   from the GPS clock -> file mtime -> upload
 *
 * The satellite-derived time sits BELOW the camera's own, deliberately. Where
 * both exist they agree to the second, and where they disagree the camera is
 * the thing the photographer set - re-dating their library on import, however
 * good the arithmetic, is not this app's decision to make. It is offered as a
 * one-tap correction instead, and the disagreement is shown on the photo.
 *
 * `p` is the alias the callers below give the photos table.
 */
const EFFECTIVE_DATE = 'COALESCE(p.display_date, p.taken_at, p.gps_time, p.file_mtime, p.created_at)';

/**
 * The effective location, on the same principle: the human's correction wins,
 * and under it sits the place the coordinates resolve to. NULLIF keeps an
 * empty-string correction - which is how the UI spells "clear this" - from
 * masking the place the photo actually knows about.
 */
const EFFECTIVE_LOCATION = "COALESCE(NULLIF(p.display_location, ''), p.place_label)";

/** The same chain, for a row already fetched into JavaScript. */
function effectiveDate(row) {
  if (!row) return null;
  return row.display_date || row.taken_at || row.gps_time || row.file_mtime || row.created_at || null;
}

/** The effective location, for a row already fetched into JavaScript. */
function effectiveLocation(row) {
  if (!row) return null;
  const corrected = String(row.display_location || '').trim();
  return corrected || row.place_label || null;
}

/** Which link in the chain a photo's date actually came from. */
function dateSource(row) {
  if (!row) return null;
  if (row.display_date) return 'corrected';
  if (row.taken_at) return 'exif';
  if (row.gps_time) return 'gps';
  if (row.file_mtime) return 'file';
  return 'uploaded';
}

/** Which link in the chain a photo's location came from. */
function locationSource(row) {
  if (!row) return null;
  if (String(row.display_location || '').trim()) return 'corrected';
  if (row.place_label) return 'gps';
  return null;
}

/**
 * Sort keys the UI offers. Every one is paired with p.id as a tiebreaker so the
 * ordering is a total order - without that, two photos sharing a timestamp can
 * swap places between requests and the cursor either repeats or skips them.
 */
const SORTS = {
  taken:    { expr: EFFECTIVE_DATE, label: 'Date taken' },
  uploaded: { expr: 'p.created_at', label: 'Date added' },
  name:     { expr: 'p.original_name COLLATE NOCASE', label: 'Filename' },
};

const DEFAULT_SORT = 'taken';
const DEFAULT_DIR = 'desc';

function sortKey(raw) {
  const s = String(raw || '').toLowerCase();
  return SORTS[s] ? s : DEFAULT_SORT;
}

function sortDir(raw) {
  const d = String(raw || '').toLowerCase();
  return (d === 'asc' || d === 'desc') ? d : DEFAULT_DIR;
}

// ------------------------------------------------------------------- filters

/**
 * Normalise a filter from query params (or a stored settings blob) into one
 * canonical shape. Everything downstream - SQL, the cursor fingerprint, the
 * saved slideshow selection - works off this, so there is exactly one spelling
 * of "no filter".
 */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function intOrNull(v, min, max) {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function normaliseFilter(raw) {
  const o = raw || {};
  const f = {
    albums: [],           // album ids; empty means "no album constraint"
    unassigned: false,    // photos in no album at all
    year: null,           // on the effective date
    month: null,          // 1-12, only meaningful together with a year
    from: null,           // YYYY-MM-DD, inclusive
    to: null,             // YYYY-MM-DD, inclusive
    location: null,       // exact effective location (a correction, else the GPS place)
    q: null,              // substring of the original filename
  };

  // This has to be idempotent: it runs on the query string, and again on the
  // result of itself when a stored or already-normalised filter comes back
  // through. An earlier version read only the query-string spelling, so
  // re-normalising {unassigned:true} quietly produced "no filter at all".
  if (o.unassigned === true || o.unassigned === 'true' || o.unassigned === 1 || o.unassigned === '1') {
    f.unassigned = true;
  }
  // The "none" sentinel is honoured wherever it appears, not only in the key
  // that happens to win the precedence below.
  for (const v of [o.albums, o.albumId, o.album]) {
    if (v === 'none' || v === 'unassigned') f.unassigned = true;
  }

  // Albums arrive as ?album=3, ?album=3,4, an array, or the word "none".
  const album = o.albums !== undefined ? o.albums : (o.albumId !== undefined ? o.albumId : o.album);
  if (album === 'none' || album === 'unassigned') {
    f.unassigned = true;
  } else if (album !== undefined && album !== null && album !== '') {
    const parts = Array.isArray(album) ? album : String(album).split(',');
    const ids = parts.map((x) => parseInt(x, 10)).filter((n) => Number.isInteger(n) && n > 0);
    f.albums = [...new Set(ids)].sort((a, b) => a - b);
  }
  // "In no album" and "in these albums" cannot both be true.
  if (f.unassigned) f.albums = [];

  f.year = intOrNull(o.year, 1900, 2200);
  f.month = intOrNull(o.month, 1, 12);
  if (f.month && !f.year) f.month = null;   // a month with no year means nothing

  if (DATE_ONLY.test(String(o.from || ''))) f.from = String(o.from);
  if (DATE_ONLY.test(String(o.to || ''))) f.to = String(o.to);
  // A range entered backwards is a slip, not a request for zero photos.
  if (f.from && f.to && f.from > f.to) { const t = f.from; f.from = f.to; f.to = t; }

  const loc = o.location === undefined ? o.loc : o.location;
  if (loc !== undefined && loc !== null && String(loc) !== '') f.location = String(loc);

  const q = o.q === undefined ? o.search : o.q;
  if (q !== undefined && q !== null && String(q).trim() !== '') f.q = String(q).trim().slice(0, 120);

  return f;
}

/** True when the filter would match the whole library. */
function isEmptyFilter(f) {
  const n = normaliseFilter(f);
  return !n.albums.length && !n.unassigned && !n.year && !n.from && !n.to && !n.location && !n.q;
}

/** Only the keys that are actually set - what gets stored and put in a URL. */
function compactFilter(f) {
  const n = normaliseFilter(f);
  const out = {};
  if (n.albums.length) out.albums = n.albums;
  if (n.unassigned) out.unassigned = true;
  if (n.year) out.year = n.year;
  if (n.month) out.month = n.month;
  if (n.from) out.from = n.from;
  if (n.to) out.to = n.to;
  if (n.location !== null) out.location = n.location;
  if (n.q) out.q = n.q;
  return out;
}

/** Add one day to a YYYY-MM-DD string, so an inclusive "to" can be a < bound. */
function dayAfter(ymd) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** The half-open [start, end) window a year/month/range filter selects. */
function dateWindow(f) {
  let start = null;
  let end = null;
  if (f.year) {
    const y = String(f.year);
    if (f.month) {
      const m = String(f.month).padStart(2, '0');
      start = y + '-' + m + '-01';
      end = f.month === 12 ? (f.year + 1) + '-01-01' : y + '-' + String(f.month + 1).padStart(2, '0') + '-01';
    } else {
      start = y + '-01-01';
      end = (f.year + 1) + '-01-01';
    }
  }
  // An explicit range narrows whatever the year/month already chose.
  if (f.from && (!start || f.from > start)) start = f.from;
  if (f.to) {
    const afterTo = dayAfter(f.to);
    if (!end || afterTo < end) end = afterTo;
  }
  return { start, end };
}

/**
 * Build the WHERE fragment for a normalised filter. Returns SQL that always
 * begins with the status guard, so callers can concatenate without thinking
 * about whether they are the first clause.
 */
function buildWhere(filter) {
  const f = normaliseFilter(filter);
  const where = ["p.status = 'ready'"];
  const params = [];

  if (f.unassigned) {
    where.push('NOT EXISTS (SELECT 1 FROM album_photos ap WHERE ap.photo_id = p.id)');
  } else if (f.albums.length) {
    const marks = f.albums.map(() => '?').join(',');
    where.push('EXISTS (SELECT 1 FROM album_photos ap WHERE ap.photo_id = p.id ' +
               'AND ap.album_id IN (' + marks + '))');
    params.push(...f.albums);
  }

  // Dates are stored as 'YYYY-MM-DD HH:MM:SS', so a lexicographic comparison
  // against a date-only bound is exactly a calendar comparison.
  const win = dateWindow(f);
  if (win.start) { where.push(EFFECTIVE_DATE + ' >= ?'); params.push(win.start); }
  if (win.end) { where.push(EFFECTIVE_DATE + ' < ?'); params.push(win.end); }

  if (f.location !== null) {
    where.push(EFFECTIVE_LOCATION + ' = ?');
    params.push(f.location);
  }

  if (f.q) {
    // Escape the LIKE wildcards, or a filename search for "IMG_" would match
    // every photo (_ is "any character" in LIKE).
    const esc = f.q.replace(/[\\%_]/g, (c) => '\\' + c);
    where.push("p.original_name LIKE ? ESCAPE '\\'");
    params.push('%' + esc + '%');
  }

  return { sql: where.join(' AND '), params };
}

// ------------------------------------------------------------------- cursors

/**
 * A cursor carries the sort value and id of the last row handed out, plus a
 * fingerprint of the sort and filter it was produced under. Reusing a cursor
 * against a different filter would silently page through the wrong set, so the
 * fingerprint makes that a clean error the client can recover from instead of
 * a subtly wrong grid.
 */
function fingerprint(sort, dir, filter) {
  const f = normaliseFilter(filter);
  return JSON.stringify([sort, dir, f.albums, f.unassigned, f.year, f.month,
                         f.from, f.to, f.location, f.q]);
}

function encodeCursor(row, sort, dir, filter) {
  const payload = { v: row.__sortValue, i: row.id, f: fingerprint(sort, dir, filter) };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

/**
 * Decode and validate. Throws a 400 rather than guessing: a client holding a
 * stale cursor should reset its grid, not receive page one silently.
 */
function decodeCursor(raw, sort, dir, filter) {
  if (!raw) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
  } catch {
    throw Object.assign(new Error('That page cursor is not valid.'), { statusCode: 400, code: 'bad_cursor' });
  }
  if (!payload || typeof payload !== 'object' || !Number.isInteger(payload.i)) {
    throw Object.assign(new Error('That page cursor is not valid.'), { statusCode: 400, code: 'bad_cursor' });
  }
  if (payload.f !== fingerprint(sort, dir, filter)) {
    throw Object.assign(
      new Error('The filter or sort changed since that page was loaded. Reload the list.'),
      { statusCode: 400, code: 'stale_cursor' }
    );
  }
  return { value: payload.v, id: payload.i };
}

/**
 * The keyset predicate: strictly after (value, id) in the sort direction.
 * NULL sort values cannot occur - every sort expression above is a COALESCE
 * onto created_at, which is NOT NULL - so a plain comparison is total.
 */
function cursorPredicate(sort, dir, cursor) {
  const expr = SORTS[sort].expr;
  const cmp = dir === 'asc' ? '>' : '<';
  return {
    sql: '(' + expr + ' ' + cmp + ' ? OR (' + expr + ' = ? AND p.id ' + cmp + ' ?))',
    params: [cursor.value, cursor.value, cursor.id],
  };
}

function orderBy(sort, dir) {
  const d = dir === 'asc' ? 'ASC' : 'DESC';
  return SORTS[sort].expr + ' ' + d + ', p.id ' + d;
}

module.exports = {
  EFFECTIVE_DATE, EFFECTIVE_LOCATION, SORTS, DEFAULT_SORT, DEFAULT_DIR,
  sortKey, sortDir, effectiveDate, effectiveLocation, dateSource, locationSource,
  normaliseFilter, isEmptyFilter, compactFilter, buildWhere, dateWindow, dayAfter,
  encodeCursor, decodeCursor, cursorPredicate, orderBy, fingerprint,
};
