'use strict';
const fsp = require('fs/promises');
const path = require('path');
const { execFile } = require('child_process');
const cfg = require('./config');
const { get: getDb } = require('./db');
const q = require('./query');

/** Attach each photo's album memberships in one extra query, not N. */
function attachAlbums(rows) {
  const ids = rows.map((r) => r.id);
  if (!ids.length) return rows;
  const marks = ids.map(() => '?').join(',');
  const links = getDb().prepare(
    'SELECT ap.photo_id, a.id, a.name FROM album_photos ap JOIN albums a ON a.id = ap.album_id ' +
    'WHERE ap.photo_id IN (' + marks + ') ORDER BY a.name COLLATE NOCASE ASC'
  ).all(...ids);
  const byPhoto = {};
  for (const l of links) {
    (byPhoto[l.photo_id] = byPhoto[l.photo_id] || []).push({ id: l.id, name: l.name });
  }
  for (const r of rows) r.albums = byPhoto[r.id] || [];
  return rows;
}

const PHOTO_COLUMNS =
  'p.id, p.original_name, p.width, p.height, p.bytes, p.taken_at, p.file_mtime, ' +
  'p.display_date, p.display_location, p.created_at, p.format, ' +
  'p.gps_lat, p.gps_lon, p.gps_time, p.place_label, p.place_city, p.place_country, ' +
  q.EFFECTIVE_DATE + ' AS effective_date, ' +
  q.EFFECTIVE_LOCATION + ' AS effective_location';

/**
 * The derived fields the UI needs: which link of each chain the shown value
 * came from, so a tile can mark a corrected date and a photo panel can say
 * "from the coordinates" rather than leaving the user to guess.
 */
function decorate(rows) {
  for (const r of rows) {
    r.date_source = q.dateSource(r);
    r.location_source = q.locationSource(r);
  }
  return rows;
}

/**
 * One page of the library, keyset-paginated.
 *
 * `cursor` names the last row the caller already has. Photos being ingested
 * while the user pages cannot shift the window, because the window is defined
 * by a value in the sort order rather than by a row count.
 */
function listPhotos(opts) {
  const o = opts || {};
  const limit = Math.min(Math.max(parseInt(o.limit, 10) || 120, 1), 1000);
  const sort = q.sortKey(o.sort);
  const dir = q.sortDir(o.dir);
  const filter = q.normaliseFilter(o);
  const db = getDb();

  const base = q.buildWhere(filter);
  const where = [base.sql];
  const params = base.params.slice();

  // Throws a 400 on a cursor from a different filter/sort rather than quietly
  // paging the wrong set.
  const cursor = q.decodeCursor(o.cursor, sort, dir, filter);
  if (cursor) {
    const pred = q.cursorPredicate(sort, dir, cursor);
    where.push(pred.sql);
    params.push(...pred.params);
  }

  // One row beyond the page tells us whether a "Load more" is worth offering
  // without a second COUNT against the cursor position.
  const rows = db.prepare(
    'SELECT ' + PHOTO_COLUMNS + ', ' + q.SORTS[sort].expr + ' AS sort_value ' +
    'FROM photos p WHERE ' + where.join(' AND ') +
    ' ORDER BY ' + q.orderBy(sort, dir) + ' LIMIT ?'
  ).all(...params, limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  const total = db.prepare(
    'SELECT COUNT(*) c FROM photos p WHERE ' + base.sql
  ).get(...base.params).c;

  const last = page[page.length - 1];
  const nextCursor = hasMore && last
    ? q.encodeCursor({ __sortValue: last.sort_value, id: last.id }, sort, dir, filter)
    : null;

  for (const r of page) delete r.sort_value;
  decorate(page);
  attachAlbums(page);

  return { total, limit, sort, dir, hasMore, nextCursor, photos: page };
}

/** Every photo id matching a filter, in playlist order (effective date, ascending). */
function idsForFilter(filter) {
  const f = q.normaliseFilter(filter);
  const base = q.buildWhere(f);
  return getDb().prepare(
    'SELECT p.id FROM photos p WHERE ' + base.sql +
    ' ORDER BY ' + q.orderBy('taken', 'asc')
  ).all(...base.params).map((r) => r.id);
}

/** How many photos a filter matches. Used for the result count in the UI. */
function countForFilter(filter) {
  const f = q.normaliseFilter(filter);
  const base = q.buildWhere(f);
  return getDb().prepare('SELECT COUNT(*) c FROM photos p WHERE ' + base.sql).get(...base.params).c;
}

/**
 * What the filter controls should offer: only values that exist in the
 * library, so the user is never given a year or a place that matches nothing.
 *
 * Locations and years are computed over the whole library rather than the
 * current filter, so narrowing to one place does not collapse the picklist to
 * that one place and strand the user there.
 */
function facets() {
  const db = getDb();
  const E = q.EFFECTIVE_DATE;

  // Grouped on the EFFECTIVE location, so the places the coordinates resolved
  // to appear in the filter alongside the ones typed by hand - and a photo
  // whose place was corrected is counted once, under the corrected name.
  const L = q.EFFECTIVE_LOCATION;
  const locations = db.prepare(
    'SELECT ' + L + ' AS name, COUNT(*) AS count FROM photos p ' +
    "WHERE p.status = 'ready' AND " + L + " IS NOT NULL AND " + L + " <> '' " +
    'GROUP BY name ORDER BY name COLLATE NOCASE ASC'
  ).all();

  const months = db.prepare(
    'SELECT substr(' + E + ', 1, 4) AS year, substr(' + E + ', 6, 2) AS month, ' +
    "COUNT(*) AS count FROM photos p WHERE p.status = 'ready' " +
    'GROUP BY year, month ORDER BY year DESC, month DESC'
  ).all().map((r) => ({ year: parseInt(r.year, 10), month: parseInt(r.month, 10), count: r.count }))
    .filter((r) => Number.isInteger(r.year) && Number.isInteger(r.month));

  const years = [];
  for (const m of months) {
    const hit = years.find((y) => y.year === m.year);
    if (hit) hit.count += m.count; else years.push({ year: m.year, count: m.count });
  }

  const range = db.prepare(
    'SELECT MIN(' + E + ') AS first, MAX(' + E + ') AS last ' +
    "FROM photos p WHERE p.status = 'ready'"
  ).get();

  const corrected = db.prepare(
    "SELECT COUNT(*) c FROM photos p WHERE p.status = 'ready' AND " +
    '(p.display_date IS NOT NULL OR p.display_location IS NOT NULL)'
  ).get().c;

  // How much of the library knows where it was. Shown on the metadata tab so
  // "why has this photo no place?" has an answer that is a number.
  const located = db.prepare(
    "SELECT COUNT(*) c FROM photos p WHERE p.status = 'ready' AND p.place_label IS NOT NULL"
  ).get().c;
  const withGps = db.prepare(
    "SELECT COUNT(*) c FROM photos p WHERE p.status = 'ready' AND p.gps_lat IS NOT NULL"
  ).get().c;

  return {
    albums: listAlbums(),
    locations,
    years,
    months,
    firstDate: range ? range.first : null,
    lastDate: range ? range.last : null,
    corrected,
    located,
    withGps,
    total: countReady(),
  };
}

function getPhoto(id) {
  return getDb().prepare('SELECT * FROM photos WHERE id = ?').get(parseInt(id, 10));
}

function countReady() {
  return getDb().prepare("SELECT COUNT(*) c FROM photos WHERE status = 'ready'").get().c;
}

async function deletePhotos(ids) {
  const db = getDb();
  const list = (Array.isArray(ids) ? ids : [ids]).map((n) => parseInt(n, 10)).filter(Number.isInteger);
  if (!list.length) return { deleted: 0 };

  const marks = list.map(() => '?').join(',');
  const rows = db.prepare('SELECT * FROM photos WHERE id IN (' + marks + ')').all(...list);

  // Rows first, files second. A crash between the two leaves orphan files that
  // the next sweep removes - the reverse order would leave the library pointing
  // at photos that are gone, which is what actually breaks the slideshow.
  db.transaction(() => {
    db.prepare('DELETE FROM album_photos WHERE photo_id IN (' + marks + ')').run(...list);
    db.prepare('DELETE FROM photos WHERE id IN (' + marks + ')').run(...list);
  })();

  for (const r of rows) {
    await fsp.rm(path.join(cfg.ORIGINALS, r.original_file), { force: true }).catch(() => {});
    if (r.derived_file) await fsp.rm(path.join(cfg.DERIVED, r.derived_file), { force: true }).catch(() => {});
    if (r.thumb_file) await fsp.rm(path.join(cfg.THUMBS, r.thumb_file), { force: true }).catch(() => {});
  }
  return { deleted: rows.length };
}

// ------------------------------------------------------------------- albums

function listAlbums() {
  return getDb().prepare(
    'SELECT a.id, a.name, a.created_at, ' +
    '(SELECT COUNT(*) FROM album_photos ap JOIN photos p ON p.id = ap.photo_id ' +
    " WHERE ap.album_id = a.id AND p.status='ready') AS count " +
    'FROM albums a ORDER BY a.name COLLATE NOCASE ASC'
  ).all();
}

function createAlbum(name) {
  const clean = String(name || '').trim();
  if (!clean) throw Object.assign(new Error('Album name cannot be empty.'), { statusCode: 400 });
  if (clean.length > 60) throw Object.assign(new Error('Album name is too long (60 characters max).'), { statusCode: 400 });
  try {
    const info = getDb().prepare('INSERT INTO albums (name) VALUES (?)').run(clean);
    return { id: info.lastInsertRowid, name: clean, count: 0 };
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      throw Object.assign(new Error('An album called "' + clean + '" already exists.'), { statusCode: 409 });
    }
    throw err;
  }
}

function renameAlbum(id, name) {
  const clean = String(name || '').trim();
  if (!clean) throw Object.assign(new Error('Album name cannot be empty.'), { statusCode: 400 });
  try {
    const info = getDb().prepare('UPDATE albums SET name = ? WHERE id = ?').run(clean, parseInt(id, 10));
    if (!info.changes) throw Object.assign(new Error('Album not found.'), { statusCode: 404 });
    return { id: parseInt(id, 10), name: clean };
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      throw Object.assign(new Error('An album called "' + clean + '" already exists.'), { statusCode: 409 });
    }
    throw err;
  }
}

/** Deleting an album removes the grouping only. The photos stay in the library. */
function deleteAlbum(id) {
  const n = parseInt(id, 10);
  const db = getDb();
  const info = db.transaction(() => {
    db.prepare('DELETE FROM album_photos WHERE album_id = ?').run(n);
    return db.prepare('DELETE FROM albums WHERE id = ?').run(n);
  })();
  if (!info.changes) throw Object.assign(new Error('Album not found.'), { statusCode: 404 });
  return { deleted: 1 };
}

/**
 * Add photos to an album, or take them out of it.
 *
 * The primary key on album_photos has always made a photo appearing twice in
 * one album impossible. What was missing was saying so: adding thirty photos of
 * which twenty-two were already there reported "Added to album" and looked
 * exactly like adding thirty. The counts below are what the UI now reads back,
 * so "8 added, 22 were already in Germany 2026" is what the user is told.
 */
function assign(albumId, photoIds, mode) {
  const a = parseInt(albumId, 10);
  const db = getDb();
  if (!db.prepare('SELECT 1 FROM albums WHERE id = ?').get(a)) {
    throw Object.assign(new Error('Album not found.'), { statusCode: 404 });
  }
  const ids = [...new Set((photoIds || []).map((n) => parseInt(n, 10)).filter(Number.isInteger))];
  if (!ids.length) return { changed: 0, already: 0, missing: 0, requested: 0 };

  if (mode === 'remove') {
    let changed = 0;
    const stmt = db.prepare('DELETE FROM album_photos WHERE album_id = ? AND photo_id = ?');
    db.transaction(() => { for (const p of ids) changed += stmt.run(a, p).changes; })();
    return { changed, already: 0, missing: ids.length - changed, requested: ids.length };
  }

  // A photo that no longer exists cannot be filed; counted separately so a
  // stale selection is reported as such rather than silently doing nothing.
  const exists = db.prepare("SELECT 1 FROM photos WHERE id = ? AND status = 'ready'");
  const stmt = db.prepare('INSERT OR IGNORE INTO album_photos (album_id, photo_id) VALUES (?, ?)');
  let changed = 0;
  let missing = 0;
  db.transaction(() => {
    for (const p of ids) {
      if (!exists.get(p)) { missing += 1; continue; }
      changed += stmt.run(a, p).changes;
    }
  })();
  return { changed, already: ids.length - changed - missing, missing, requested: ids.length };
}

/**
 * How many of these photos each album already holds. The album picker shows it,
 * so "add to album" is a decision made with the answer already on screen
 * instead of one made twice.
 */
function membershipFor(photoIds) {
  const ids = [...new Set((photoIds || []).map((n) => parseInt(n, 10)).filter(Number.isInteger))];
  const out = {};
  if (!ids.length) return out;
  const db = getDb();
  for (let i = 0; i < ids.length; i += 500) {
    const slice = ids.slice(i, i + 500);
    const marks = slice.map(() => '?').join(',');
    const rows = db.prepare(
      'SELECT album_id, COUNT(*) AS n FROM album_photos WHERE photo_id IN (' + marks + ') ' +
      'GROUP BY album_id'
    ).all(...slice);
    for (const r of rows) out[r.album_id] = (out[r.album_id] || 0) + r.n;
  }
  return out;
}

// --------------------------------------------------------------------- disk

function diskUsage() {
  return new Promise((resolve) => {
    execFile('df', ['-B1', '--output=size,used,avail', cfg.DATA], { timeout: 5000 }, (err, stdout) => {
      let total = null, used = null, free = null;
      if (!err) {
        const line = String(stdout).trim().split('\n').pop().trim().split(/\s+/);
        if (line.length >= 3) {
          total = parseInt(line[0], 10); used = parseInt(line[1], 10); free = parseInt(line[2], 10);
        }
      }
      const db = getDb();
      const lib = db.prepare("SELECT COALESCE(SUM(bytes),0) b, COUNT(*) c FROM photos WHERE status='ready'").get();
      resolve({ diskTotal: total, diskUsed: used, diskFree: free, libraryBytes: lib.b, photoCount: lib.c });
    });
  });
}

/** Delete derived/thumb/original files that no database row points at. */
async function sweepOrphans() {
  const db = getDb();
  const known = { originals: new Set(), derived: new Set(), thumbs: new Set() };
  for (const r of db.prepare('SELECT original_file, derived_file, thumb_file FROM photos').all()) {
    if (r.original_file) known.originals.add(r.original_file);
    if (r.derived_file) known.derived.add(r.derived_file);
    if (r.thumb_file) known.thumbs.add(r.thumb_file);
  }
  let removed = 0;
  for (const [dir, set] of [[cfg.ORIGINALS, known.originals], [cfg.DERIVED, known.derived], [cfg.THUMBS, known.thumbs]]) {
    let shards = [];
    try { shards = await fsp.readdir(dir); } catch { continue; }
    for (const shard of shards) {
      const sd = path.join(dir, shard);
      let files = [];
      try { files = await fsp.readdir(sd); } catch { continue; }
      for (const f of files) {
        const rel = path.join(shard, f);
        if (!set.has(rel)) { await fsp.rm(path.join(sd, f), { force: true }).catch(() => {}); removed++; }
      }
    }
  }
  return { removed };
}

module.exports = {
  membershipFor,
  listPhotos, idsForFilter, countForFilter, facets, getPhoto, countReady, deletePhotos,
  listAlbums, createAlbum, renameAlbum, deleteAlbum, assign,
  diskUsage, sweepOrphans,
};
