'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const cfg = require('./config');

let db = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS photos (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  sha256        TEXT    NOT NULL UNIQUE,
  original_name TEXT    NOT NULL,
  original_file TEXT    NOT NULL,
  derived_file  TEXT,
  thumb_file    TEXT,
  format        TEXT,
  orig_width    INTEGER,
  orig_height   INTEGER,
  width         INTEGER,
  height        INTEGER,
  bytes         INTEGER NOT NULL DEFAULT 0,
  taken_at      TEXT,
  -- The file's own modification time, from the uploading device where it sent
  -- one. Sits between EXIF and upload time in the effective-date chain.
  file_mtime    TEXT,
  -- Corrections. These NEVER overwrite taken_at: the EXIF the camera recorded
  -- stays readable so a wrong correction is always reversible, and the image
  -- files themselves are never rewritten.
  display_date     TEXT,
  display_location TEXT,
  -- Where the camera says it was, and what that means in words. place_* is
  -- derived from the coordinates by the offline gazetteer and is regenerated,
  -- never edited: display_location above is the human's override of it.
  gps_lat       REAL,
  gps_lon       REAL,
  place_label   TEXT,
  place_city    TEXT,
  place_admin1  TEXT,
  place_country TEXT,
  place_cc      TEXT,
  place_tz      TEXT,
  place_km      REAL,
  place_source  TEXT,
  -- The wall-clock time at the place of the photo, computed from the satellite
  -- clock. The one date in the file that a wrong camera clock cannot spoil.
  gps_time      TEXT,
  -- Everything the file's EXIF said, as the canonical record in exif.js.
  exif_json     TEXT,
  -- 0 until the background pass has looked at this photo's file for a date.
  date_scanned  INTEGER NOT NULL DEFAULT 0,
  -- 0 until the full metadata pass has read this photo's file. Separate from
  -- date_scanned: a library scanned by the old date-only pass still needs
  -- reading for GPS.
  meta_scanned  INTEGER NOT NULL DEFAULT 0,
  status        TEXT    NOT NULL DEFAULT 'pending',
  error         TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_photos_scan ON photos(date_scanned) WHERE date_scanned = 0;
CREATE INDEX IF NOT EXISTS idx_photos_metascan ON photos(meta_scanned) WHERE meta_scanned = 0;

CREATE TABLE IF NOT EXISTS albums (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS album_photos (
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  PRIMARY KEY (album_id, photo_id)
);
CREATE INDEX IF NOT EXISTS idx_album_photos_photo ON album_photos(photo_id);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- One row per metadata import that changed something, and the values it
-- changed. A correction that cannot be taken back is a dead end: the whole
-- point of the round-trip is that a wrong answer from an AI is cheap to undo.
CREATE TABLE IF NOT EXISTS metadata_imports (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT    NOT NULL DEFAULT (datetime('now')),
  source  TEXT    NOT NULL DEFAULT 'import',   -- 'import' | 'clear-all'
  updated INTEGER NOT NULL DEFAULT 0,
  note    TEXT,
  undone  INTEGER NOT NULL DEFAULT 0
);

-- The BEFORE values, one row per photo the import touched.
CREATE TABLE IF NOT EXISTS metadata_undo (
  import_id        INTEGER NOT NULL REFERENCES metadata_imports(id) ON DELETE CASCADE,
  photo_id         INTEGER NOT NULL,
  display_date     TEXT,
  display_location TEXT,
  PRIMARY KEY (import_id, photo_id)
);
`;

/**
 * Columns added after the first release. SQLite has no "ADD COLUMN IF NOT
 * EXISTS", and the frame updates in place on a machine that already holds the
 * user's photos, so every one of these has to be safe to run against a database
 * that already has it.
 */
const ADDED_COLUMNS = [
  ['photos', 'file_mtime',       'TEXT'],
  ['photos', 'display_date',     'TEXT'],
  ['photos', 'display_location', 'TEXT'],
  ['photos', 'date_scanned',     'INTEGER NOT NULL DEFAULT 0'],
  ['photos', 'gps_lat',          'REAL'],
  ['photos', 'gps_lon',          'REAL'],
  ['photos', 'place_label',      'TEXT'],
  ['photos', 'place_city',       'TEXT'],
  ['photos', 'place_admin1',     'TEXT'],
  ['photos', 'place_country',    'TEXT'],
  ['photos', 'place_cc',         'TEXT'],
  ['photos', 'place_tz',         'TEXT'],
  ['photos', 'place_km',         'REAL'],
  ['photos', 'place_source',     'TEXT'],
  ['photos', 'gps_time',         'TEXT'],
  ['photos', 'exif_json',        'TEXT'],
  ['photos', 'meta_scanned',     'INTEGER NOT NULL DEFAULT 0'],
];

/**
 * Indexes whose definition can change as the app evolves - the effective-date
 * one already has, when it gained display_date and file_mtime.
 *
 * They are PARTIAL on status='ready', which is the guard on every query that
 * lists photos. Without it SQLite picks idx_photos_status for the WHERE and
 * then sorts into a temp b-tree, so the ordering index never gets used at all.
 *
 * SQLite keeps an index of the same name even when its definition no longer
 * matches, and the only symptom is a silent full scan, so these are compared
 * against what is actually stored and rebuilt when they differ.
 */
const MANAGED_INDEXES = {
  idx_photos_effective:
    'CREATE INDEX idx_photos_effective ON photos(' +
    'COALESCE(display_date, taken_at, gps_time, file_mtime, created_at), id) ' +
    "WHERE status = 'ready'",
  idx_photos_uploaded:
    "CREATE INDEX idx_photos_uploaded ON photos(created_at, id) WHERE status = 'ready'",
  idx_photos_name:
    'CREATE INDEX idx_photos_name ON photos(original_name COLLATE NOCASE, id) ' +
    "WHERE status = 'ready'",
  idx_photos_location:
    'CREATE INDEX idx_photos_location ON photos(' +
    "COALESCE(NULLIF(display_location, ''), place_label)) WHERE status = 'ready'",
};

// Indexes that existed once and are now actively harmful. status has exactly
// one distinct value in practice - nothing is ever inserted as anything but
// 'ready' - so indexing it told the planner to SEARCH on status and then sort
// every listing into a temp b-tree, instead of walking the ordering index.
const DROPPED_INDEXES = ['idx_photos_status', 'idx_photos_created'];

function syncIndexes(d) {
  let changed = false;
  for (const name of DROPPED_INDEXES) {
    if (d.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name)) {
      d.exec('DROP INDEX ' + name);
      changed = true;
    }
  }
  for (const [name, sql] of Object.entries(MANAGED_INDEXES)) {
    const row = d.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name);
    if (row && row.sql === sql) continue;
    if (row) d.exec('DROP INDEX ' + name);
    d.exec(sql);
    changed = true;
  }
  // Without statistics the planner falls back on guesses that pick the wrong
  // index for the sort. Only after a change: it is a full pass over the table.
  if (changed) { try { d.exec('ANALYZE'); } catch { /* advisory only */ } }
}

function migrate(d) {
  const have = new Set(d.prepare('PRAGMA table_info(photos)').all().map((r) => r.name));
  for (const [table, column, decl] of ADDED_COLUMNS) {
    if (table === 'photos' && have.has(column)) continue;
    d.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + decl);
  }

  // The single album selection the slideshow used to hold, folded into the
  // filter that now drives both the grid and the playlist.
  const row = d.prepare("SELECT value FROM settings WHERE key = 'play_filter'").get();
  if (!row) {
    const mode = d.prepare("SELECT value FROM settings WHERE key = 'selection_mode'").get();
    const albums = d.prepare("SELECT value FROM settings WHERE key = 'selection_albums'").get();
    let filter = {};
    if (mode && mode.value === 'albums' && albums) {
      try {
        const ids = JSON.parse(albums.value);
        if (Array.isArray(ids) && ids.length) filter = { albums: ids };
      } catch { /* a corrupt value just means "everything" */ }
    }
    d.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
      .run('play_filter', JSON.stringify(filter));
  }
}

const DEFAULT_SETTINGS = {
  dwell_ms: '8000',
  transition_ms: '1200',
  shuffle: '1',
  fit_mode: 'fit',                // 'fit' (letterbox, default) | 'fill' (crop)
  boot_view: 'admin',             // 'admin' (default) | 'slideshow'
  admin_idle_timeout_ms: '120000',
  // What plays: the same filter shape the admin grid uses, so "filter to
  // Germany 2026, press Start Slideshow" plays exactly what was on screen.
  // Survives a reboot because it lives here rather than in memory. It replaced
  // selection_mode/selection_albums, which migrate() folds into it once.
  play_filter: '{}',
  // Captions on the slideshow. On by default with both fields: a frame showing
  // a trip is more useful with the date on it than without, and a photo with
  // neither a date nor a place still shows nothing at all.
  caption_enabled: '1',
  caption_show_date: '1',
  caption_show_location: '1',
  // 'always' | 'on-change' (full on the first photo of a new day/place, quiet
  // after) | 'only-change' (full on the change, nothing in between).
  caption_sequential_mode: 'on-change',
};

function ensureDirs() {
  for (const d of [cfg.DATA, cfg.ORIGINALS, cfg.DERIVED, cfg.THUMBS, cfg.STAGING, cfg.LOGS]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

function open() {
  if (db) return db;
  ensureDirs();
  db = new Database(cfg.DB_PATH);
  // WAL keeps readers non-blocking during writes and survives unclean power loss
  // far better than the rollback journal. FULL synchronous costs a little write
  // throughput but is what makes "yank the plug" safe on an SD card.
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  // Columns first, then the schema: CREATE INDEX IF NOT EXISTS in SCHEMA
  // references columns that an existing database may not have yet.
  const fresh = !db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='photos'"
  ).get();
  if (!fresh) migrate(db);
  db.exec(SCHEMA);
  if (fresh) migrate(db);
  syncIndexes(db);

  const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  const tx = db.transaction((entries) => { for (const [k, v] of entries) ins.run(k, v); });
  tx(Object.entries(DEFAULT_SETTINGS));

  return db;
}

function get() {
  if (!db) return open();
  return db;
}

function close() {
  if (db) { try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {} db.close(); db = null; }
}

module.exports = { open, get, close, DEFAULT_SETTINGS, ensureDirs, migrate };
