'use strict';
/**
 * The background metadata pass.
 *
 * It began as a date pass, for photos ingested before dates mattered. It reads
 * the whole record now - dates, camera, and above all coordinates - because a
 * library that already holds 786 photographs cannot be asked to re-import
 * itself to gain the fields a later version knows how to read. This walks the
 * library once, fills in what each original file can tell it, and marks the row
 * scanned so it is never looked at twice.
 *
 * It must never get in the way of an upload or of the slideshow: it works in
 * small batches, yields between them, and stands completely aside whenever the
 * ingest pipeline has anything in flight. On a Pi that shares four cores with
 * Chromium, a backfill that competes with a photo import is worse than one that
 * takes a few minutes longer.
 *
 * It reads image files. It never writes to them.
 */
const fsp = require('fs/promises');
const path = require('path');
const sharp = require('sharp');

const cfg = require('./config');
const { get: getDb } = require('./db');
const exif = require('./exif');
const place = require('./place');
const pipeline = require('./pipeline');

const BATCH = 20;
const IDLE_MS = 200;        // between batches, so the event loop keeps breathing
const BUSY_MS = 2000;       // while an upload is running, do nothing at all

let running = false;
let stop = false;
const progress = { total: 0, done: 0, updated: 0, running: false, finishedAt: null };
let onProgress = () => {};

function setProgressHandler(fn) { onProgress = fn || (() => {}); }

/** SQLite's own text format, in local time, matching how EXIF dates read. */
function toSqlLocal(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
         p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function pending() {
  return getDb().prepare(
    "SELECT COUNT(*) c FROM photos WHERE (date_scanned = 0 OR meta_scanned = 0) " +
    "AND status = 'ready'"
  ).get().c;
}

async function scanOne(row) {
  const abs = path.join(cfg.ORIGINALS, row.original_file);
  const patch = {};

  let st = null;
  try { st = await fsp.stat(abs); } catch { /* file gone; still mark it scanned */ }
  if (st && !row.file_mtime) patch.file_mtime = toSqlLocal(st.mtime);
  if (!st) return patch;

  // The row already carries everything this pass produces: nothing to open.
  if (row.meta_scanned && row.taken_at) return patch;

  let record = null;
  try {
    // metadata() parses the header; it never decodes the pixels, which is what
    // makes re-reading 786 originals on a Pi a matter of seconds rather than
    // an afternoon.
    const meta = await sharp(abs, { limitInputPixels: false, failOnError: false }).metadata();
    if (meta && meta.exif) record = exif.extract(meta.exif);
    else record = exif.blank();
  } catch {
    // Unreadable: the file mtime above is still a usable date, and the row is
    // marked scanned so a broken file is not re-opened on every pass.
    return patch;
  }

  patch.exif_json = JSON.stringify(record);

  // taken_at is only ever FILLED IN, never overwritten. A library that has been
  // in use has dates in it that people have looked at and trusted; a re-read
  // that silently moved them would be indistinguishable from corruption.
  if (!row.taken_at) {
    const t = record.date_original || record.date_digitized || record.date_modified || null;
    if (t) patch.taken_at = t;
  }

  // The place columns are derived, so they are always rewritten: that is what
  // makes re-running the pass after a gazetteer update do the right thing.
  Object.assign(patch, place.resolve(record));
  return patch;
}

async function pass() {
  const db = getDb();
  const select = db.prepare(
    'SELECT id, original_file, taken_at, file_mtime, meta_scanned FROM photos ' +
    "WHERE (date_scanned = 0 OR meta_scanned = 0) AND status = 'ready' ORDER BY id LIMIT ?"
  );
  const markOnly = db.prepare('UPDATE photos SET date_scanned = 1, meta_scanned = 1 WHERE id = ?');

  progress.total = pending();
  progress.done = 0;
  progress.updated = 0;
  if (!progress.total) return;

  onProgress({ type: 'backfill', ...publicProgress() });

  for (;;) {
    if (stop) return;

    // An upload outranks this completely.
    if (!pipeline.isIdle()) {
      await new Promise((r) => setTimeout(r, BUSY_MS));
      continue;
    }

    const rows = select.all(BATCH);
    if (!rows.length) return;

    for (const row of rows) {
      let patch = {};
      try { patch = await scanOne(row); } catch { patch = {}; }
      const keys = Object.keys(patch);
      if (keys.length) {
        db.prepare(
          'UPDATE photos SET ' + keys.map((k) => k + ' = ?').join(', ') +
          ', date_scanned = 1, meta_scanned = 1 WHERE id = ?'
        ).run(...keys.map((k) => patch[k]), row.id);
        progress.updated += 1;
      } else {
        markOnly.run(row.id);
      }
      progress.done += 1;
    }

    onProgress({ type: 'backfill', ...publicProgress() });
    await new Promise((r) => setTimeout(r, IDLE_MS));
  }
}

function publicProgress() {
  return {
    running: progress.running,
    total: progress.total,
    done: progress.done,
    updated: progress.updated,
    remaining: Math.max(0, progress.total - progress.done),
  };
}

/**
 * Kick off a pass if one is not already running. Returns immediately: the work
 * happens on the timer, never on the request that asked for it.
 */
function start() {
  if (running) return publicProgress();
  const outstanding = pending();
  if (!outstanding) { progress.total = 0; progress.done = 0; return publicProgress(); }

  running = true;
  stop = false;
  progress.running = true;
  pass()
    .catch(() => { /* a backfill failure must never take the frame down */ })
    .then(() => {
      running = false;
      progress.running = false;
      progress.finishedAt = Date.now();
      onProgress({ type: 'backfill', ...publicProgress(), finished: true });
    });
  return publicProgress();
}

function halt() { stop = true; }

module.exports = { start, halt, status: publicProgress, pending, setProgressHandler, toSqlLocal };
