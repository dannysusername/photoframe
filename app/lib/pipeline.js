'use strict';
/**
 * Ingest pipeline: staging -> validation -> derivative + thumbnail -> commit.
 *
 * Order matters. A file is only ever moved into data/originals after it has
 * fully decoded and both derivatives exist, so a rejected upload can never
 * leave anything behind in the originals directory. Everything before that
 * point happens in data/staging, which is swept on start-up.
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { pipeline: streamPipeline } = require('stream/promises');
const sharp = require('sharp');

const cfg = require('./config');
const { get: getDb } = require('./db');
const validate = require('./validate');
const exif = require('./exif');
const place = require('./place');

// A Pi 4 has four cores and 4GB. Two libvips threads keeps a big JPEG resize
// off the critical path without starving Chromium, which is drawing the
// slideshow on the same machine.
//
// sharp is pinned to 0.31.3 and built against Debian's libvips, which is the
// only combination on this hardware that decodes HEIC - and it is also 2.3-2.75x
// faster than the prebuilt. See docs/benchmarks.md. `failOnError` is the 0.31
// spelling of what later versions call `failOn`; it is what rejects truncated
// files. mozjpeg is off because it costs 30% CPU here for 0.7% of a saving.
sharp.concurrency(2);
sharp.cache({ memory: 64, files: 0, items: 64 });

/**
 * Which still-image formats this build of libvips can actually decode.
 * Probed once at start-up rather than assumed: the same sharp version behaves
 * differently depending on whether it is linked against the bundled libvips or
 * Debian's (which adds BMP through its ImageMagick loader, for instance).
 */
function decodableFormats() {
  const f = sharp.format || {};
  const can = (k) => !!(f[k] && f[k].input && f[k].input.file);
  return {
    jpeg: can('jpeg'), png: can('png'), webp: can('webp'), tiff: can('tiff'),
    gif: can('gif'), heif: can('heif'), avif: can('heif'),
    bmp: can('magick'),
  };
}
const DECODABLE = decodableFormats();

const REJECT = {
  EMPTY: 'The file is empty (0 bytes).',
  TOO_BIG: 'Larger than the ' + Math.round(cfg.MAX_UPLOAD_BYTES / (1024 * 1024)) + ' MB limit.',
  VIDEO_DISGUISED: 'This is a video file, not a photo (the name says otherwise, the contents do not).',
  NOT_AN_IMAGE: 'Not a still image file.',
  ANIMATED: 'Animated images are not supported - the frame shows stills only.',
  TOO_MANY_PIXELS: 'Image is too large to process.',
  UNREADABLE: 'The file could not be read as an image - it may be corrupt or incomplete.',
  UNSUPPORTED: (fmt) => fmt.toUpperCase() + ' images are not supported on this frame. ' +
    'Save it as a JPEG or PNG and try again.',
};

// ---------------------------------------------------------------- batches

const batches = new Map();   // batchId -> batch
let batchSeq = 0;

function newBatch() {
  const id = 'b' + Date.now().toString(36) + (++batchSeq).toString(36);
  const b = {
    id,
    createdAt: Date.now(),
    total: 0,
    done: 0,
    added: 0,
    duplicates: 0,
    skippedVideos: 0,
    rejected: [],
    files: [],           // {name, status, reason?, photoId?}
    finished: false,
    // Set from the upload's "album" field. Every photo the batch lands - and
    // every one it finds is already in the library - is filed here.
    albumId: null,
    filed: 0,
  };
  batches.set(id, b);
  // Keep recent batches so a phone that lost its connection can still ask "how
  // did that upload go?" by id. Only ever evict a FINISHED one: a folder drop
  // of 300 photos is 25 chunks, and evicting one still being processed would
  // make the client's poll 404 and silently under-count the result.
  if (batches.size > 60) {
    const done = [...batches.values()].filter((x) => x.finished)
      .sort((a, c) => a.createdAt - c.createdAt);
    if (done.length) batches.delete(done[0].id);
  }
  return b;
}

function getBatch(id) { return batches.get(id) || null; }

function summarise(b) {
  const parts = [];
  parts.push(b.added + ' photo' + (b.added === 1 ? '' : 's') + ' added');
  if (b.albumId && b.filed) parts.push(b.filed + ' filed in the album');
  if (b.duplicates) parts.push(b.duplicates + ' already in the library');
  if (b.skippedVideos) parts.push(b.skippedVideos + ' video file' + (b.skippedVideos === 1 ? '' : 's') + ' skipped');
  if (b.rejected.length) parts.push(b.rejected.length + ' could not be added');
  return parts.join(', ');
}

// ---------------------------------------------------------------- staging

/**
 * The uploading device tells us when the file was last modified. It is the only
 * date available for a photo with no EXIF at all - a screenshot, a download, a
 * scan - so it is worth carrying, but it arrives from a client and is stored in
 * a date column, so it is validated here rather than trusted.
 */
function normaliseMtime(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  const year = d.getFullYear();
  if (!Number.isFinite(year) || year < 1900 || year > 2200) return null;
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
         p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function shardOf(sha) { return sha.slice(0, 2); }

async function ensureDir(d) { await fsp.mkdir(d, { recursive: true }); }

/**
 * Stream an incoming file to the staging directory while hashing it. Returns
 * the staged path, byte count and sha256. Never touches data/originals.
 */
async function stageStream(readable, filename) {
  await ensureDir(cfg.STAGING);
  const tmp = path.join(cfg.STAGING, 'up-' + crypto.randomBytes(12).toString('hex'));
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  let overLimit = false;

  const counter = new (require('stream').Transform)({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      if (bytes > cfg.MAX_UPLOAD_BYTES) {
        overLimit = true;
        // Stop hashing but keep draining so the multipart parser can finish the
        // request cleanly instead of the browser seeing a reset connection.
        return cb(null);
      }
      hash.update(chunk);
      cb(null, chunk);
    },
  });

  try {
    await streamPipeline(readable, counter, fs.createWriteStream(tmp));
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }

  return {
    tmp,
    bytes,
    overLimit,
    sha256: overLimit ? null : hash.digest('hex'),
    filename,
  };
}

// ---------------------------------------------------------------- processing

function findBySha(sha) {
  return getDb().prepare('SELECT * FROM photos WHERE sha256 = ?').get(sha);
}

/**
 * Turn a staged file into a library photo. Resolves to a result object; never
 * throws for expected rejections.
 */
async function processStaged(staged) {
  const { tmp, bytes, filename } = staged;
  // Every file this call has written outside staging. The invariant the whole
  // pipeline exists to protect is "a rejected upload leaves nothing behind",
  // and tracking the writes makes that true by construction rather than by an
  // argument about which lines can throw.
  const written = [];
  const cleanup = async () => {
    await fsp.rm(tmp, { force: true });
    for (const f of written.splice(0)) await fsp.rm(f, { force: true }).catch(() => {});
  };

  try {
    if (staged.overLimit) { await cleanup(); return { status: 'rejected', reason: REJECT.TOO_BIG }; }
    if (bytes === 0)      { await cleanup(); return { status: 'rejected', reason: REJECT.EMPTY }; }

    // --- 1. content sniff --------------------------------------------------
    const kind = validate.sniffFile(tmp);
    if (kind.kind === 'video') {
      await cleanup();
      if (validate.hasVideoExtension(filename)) {
        // The iPhone Live Photo case: a .mov sitting next to every .heic.
        // Skipped quietly, counted in the summary, never an error.
        return { status: 'skipped-video' };
      }
      return { status: 'rejected', reason: REJECT.VIDEO_DISGUISED };
    }
    if (kind.kind !== 'image') {
      await cleanup();
      return { status: 'rejected', reason: REJECT.NOT_AN_IMAGE };
    }
    if (kind.format && DECODABLE[kind.format] === false) {
      // A real image in a format this build cannot open. Say so plainly rather
      // than letting the decoder fail and calling a valid file "corrupt".
      await cleanup();
      return { status: 'rejected', reason: REJECT.UNSUPPORTED(kind.format) };
    }

    // --- 2. dedupe by content ---------------------------------------------
    const existing = findBySha(staged.sha256);
    if (existing) { await cleanup(); return { status: 'duplicate', photoId: existing.id }; }

    // --- 3. metadata + still-image checks ---------------------------------
    // Read the header with the pixel limit OFF. metadata() parses the header
    // without decoding pixels, so this is safe - and it is the only way a
    // decompression bomb gets told it is too big instead of being reported as
    // "corrupt" by the limit tripping inside the loader.
    let meta;
    try {
      meta = await sharp(tmp, { limitInputPixels: false, failOnError: true }).metadata();
    } catch (err) {
      await cleanup();
      return { status: 'rejected', reason: REJECT.UNREADABLE };
    }
    if (!meta || !meta.width || !meta.height) {
      await cleanup();
      return { status: 'rejected', reason: REJECT.UNREADABLE };
    }
    if (meta.width * meta.height > cfg.MAX_PIXELS) {
      await cleanup();
      return { status: 'rejected', reason: REJECT.TOO_MANY_PIXELS };
    }
    if (meta.pages && meta.pages > 1) {
      await cleanup();
      return { status: 'rejected', reason: REJECT.ANIMATED };
    }

    // Everything the file says about itself, read once. The place lookup is a
    // scan of an in-memory table - no network, no I/O - so it belongs here on
    // the ingest path rather than in a second pass the user has to wait for.
    const record = meta.exif ? exif.extract(meta.exif) : exif.blank();
    const taken = record.date_original || record.date_digitized || record.date_modified || null;
    const where = place.resolve(record);

    // --- 4. derivatives ----------------------------------------------------
    // Generating these is also the real decode test: a truncated or corrupt
    // file fails here rather than after it has been filed away as a photo.
    const sha = staged.sha256;
    const shard = shardOf(sha);
    const derivedRel = path.join(shard, sha + '.jpg');
    const thumbRel = path.join(shard, sha + '.jpg');
    const derivedAbs = path.join(cfg.DERIVED, derivedRel);
    const thumbAbs = path.join(cfg.THUMBS, thumbRel);
    await ensureDir(path.dirname(derivedAbs));
    await ensureDir(path.dirname(thumbAbs));

    let derivedInfo;
    try {
      const base = () => sharp(tmp, { limitInputPixels: cfg.MAX_PIXELS, failOnError: true })
        .rotate()                                   // bake in EXIF orientation
        .toColorspace('srgb')                       // CMYK and exotic profiles -> sRGB
        .flatten({ background: '#000000' });        // PNG alpha over frame black

      derivedInfo = await base()
        .resize({
          width: cfg.DERIVED_W, height: cfg.DERIVED_H,
          fit: 'inside', withoutEnlargement: true,
        })
        .jpeg({ quality: cfg.DERIVED_QUALITY, chromaSubsampling: '4:2:0', mozjpeg: false })
        .toFile(derivedAbs);

      await base()
        .resize({
          width: cfg.THUMB_W, height: cfg.THUMB_H,
          fit: 'inside', withoutEnlargement: true,
        })
        .jpeg({ quality: cfg.THUMB_QUALITY, chromaSubsampling: '4:2:0', mozjpeg: false })
        .toFile(thumbAbs);
      written.push(derivedAbs, thumbAbs);
    } catch (err) {
      await fsp.rm(derivedAbs, { force: true });
      await fsp.rm(thumbAbs, { force: true });
      await cleanup();
      return { status: 'rejected', reason: REJECT.UNREADABLE, detail: String(err && err.message) };
    }

    // --- 5. commit: original moves in last --------------------------------
    const ext = originalExtension(kind.format, filename);
    const originalRel = path.join(shard, sha + ext);
    const originalAbs = path.join(cfg.ORIGINALS, originalRel);

    let row;
    try {
      await ensureDir(path.dirname(originalAbs));
      await moveFile(tmp, originalAbs);
      written.push(originalAbs);

      // Get the bytes on the card before the row that points at them. The
      // database is in FULL-synchronous WAL, so without this a power cut can
      // leave a committed row addressing a 0-byte JPEG - a photo that exists
      // in the library and renders as a black frame forever.
      await Promise.all([syncFile(derivedAbs), syncFile(thumbAbs), syncFile(originalAbs)]);
      await Promise.all([
        syncDir(path.dirname(derivedAbs)), syncDir(path.dirname(thumbAbs)),
        syncDir(path.dirname(originalAbs)),
      ]);

      const info = getDb().prepare(
        'INSERT INTO photos (sha256, original_name, original_file, derived_file, thumb_file, ' +
        'format, orig_width, orig_height, width, height, bytes, taken_at, file_mtime, ' +
        'gps_lat, gps_lon, place_label, place_city, place_admin1, place_country, place_cc, ' +
        'place_tz, place_km, place_source, gps_time, exif_json, ' +
        'date_scanned, meta_scanned, status) ' +
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,1,'ready')"
      ).run(
        sha, filename, originalRel, derivedRel, thumbRel,
        kind.format, meta.width, meta.height,
        derivedInfo.width, derivedInfo.height, bytes, taken,
        normaliseMtime(staged.fileMtime),
        where.gps_lat, where.gps_lon, where.place_label, where.place_city, where.place_admin1,
        where.place_country, where.place_cc, where.place_tz, where.place_km, where.place_source,
        where.gps_time, JSON.stringify(record)
        // The whole record has just been read, so this row never needs either
        // background pass; both scan markers go in as 1.
      );
      row = { id: info.lastInsertRowid };
      written.length = 0;         // committed: these belong to the library now
    } catch (err) {
      // Lost a dedupe race with a concurrent upload of the same bytes: the
      // other request's files are identical and already filed, so keep them.
      const dup = findBySha(sha);
      if (dup) {
        // Identical bytes, so the winner's files are byte-for-byte ours.
        written.length = 0;
        await cleanup();
        return { status: 'duplicate', photoId: dup.id };
      }
      // Anything else (a failed rename, a full disk) must leave NOTHING behind
      // in originals, derived or thumbs.
      await fsp.rm(originalAbs, { force: true });
      await fsp.rm(derivedAbs, { force: true });
      await fsp.rm(thumbAbs, { force: true });
      await cleanup();
      return { status: 'rejected', reason: REJECT.UNREADABLE, detail: String(err && err.message) };
    }

    return { status: 'added', photoId: row.id, width: derivedInfo.width, height: derivedInfo.height };
  } catch (err) {
    await cleanup();
    return { status: 'rejected', reason: REJECT.UNREADABLE, detail: String(err && err.message) };
  }
}

function originalExtension(format, filename) {
  const byFormat = {
    jpeg: '.jpg', png: '.png', webp: '.webp', gif: '.gif',
    heif: '.heic', avif: '.avif', tiff: '.tif', bmp: '.bmp',
  };
  if (byFormat[format]) return byFormat[format];
  const e = validate.extOf(filename);
  return e ? '.' + e : '.bin';
}

/** fsync one file so its bytes survive a power cut. */
async function syncFile(p) {
  let h;
  try { h = await fsp.open(p, 'r'); await h.sync(); }
  catch { /* best effort: a missing file is handled by the caller */ }
  finally { if (h) await h.close().catch(() => {}); }
}

/** fsync a directory so a rename into it is durable. */
async function syncDir(d) {
  let h;
  try { h = await fsp.open(d, 'r'); await h.sync(); }
  catch { }
  finally { if (h) await h.close().catch(() => {}); }
}

async function moveFile(from, to) {
  try {
    await fsp.rename(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fsp.copyFile(from, to);
    await fsp.rm(from, { force: true });
  }
}

// ---------------------------------------------------------------- queue

// Serial by design. Two concurrent sharp pipelines on a Pi 4 measurably
// lengthen frame times in the slideshow running on the same box; one does not.
// See ARCHITECTURE.md for the measurement.
const queue = [];
let draining = false;
let onChange = () => {};

function setChangeHandler(fn) { onChange = fn || (() => {}); }

function enqueue(staged, batch) {
  batch.total += 1;
  const entry = { name: staged.filename, status: 'queued' };
  batch.files.push(entry);
  queue.push({ staged, batch, entry });
  drain();
  return entry;
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      job.entry.status = 'processing';
      onChange({ type: 'upload', batch: publicBatch(job.batch) });
      let res;
      try {
        res = await processStaged(job.staged);
      } catch (err) {
        res = { status: 'rejected', reason: REJECT.UNREADABLE, detail: String(err && err.message) };
      }
      const b = job.batch;
      b.done += 1;
      job.entry.status = res.status;
      if (res.status === 'added') { b.added += 1; job.entry.photoId = res.photoId; }
      else if (res.status === 'duplicate') { b.duplicates += 1; job.entry.photoId = res.photoId; }
      else if (res.status === 'skipped-video') { b.skippedVideos += 1; }
      else { b.rejected.push({ name: job.entry.name, reason: res.reason }); job.entry.reason = res.reason; }

      // Filed as each photo commits, not in one pass at the end: an upload
      // interrupted halfway still leaves what did arrive in the right album.
      // Duplicates are filed too - "add these to the album" means the same
      // thing whether or not the frame had seen the file before.
      if (b.albumId && job.entry.photoId) fileInAlbum(b, job.entry.photoId);

      if (b.done >= b.total && b.closed) {
        b.finished = true;
        b.summary = summarise(b);
      }
      onChange({ type: 'upload', batch: publicBatch(b), libraryChanged: res.status === 'added' });
    }
  } finally {
    draining = false;
  }
}

/**
 * Put one photo in the batch's album. An album deleted while the upload was in
 * flight is not an error worth failing an import over: the photos are in the
 * library, which is the part that cannot be redone.
 */
function fileInAlbum(b, photoId) {
  try {
    const info = getDb()
      .prepare('INSERT OR IGNORE INTO album_photos (album_id, photo_id) ' +
               'SELECT ?, ? WHERE EXISTS (SELECT 1 FROM albums WHERE id = ?)')
      .run(b.albumId, photoId, b.albumId);
    b.filed += info.changes;
  } catch { /* the photo is safely in the library either way */ }
}

function closeBatch(b) {
  b.closed = true;
  if (b.done >= b.total) { b.finished = true; b.summary = summarise(b); }
  onChange({ type: 'upload', batch: publicBatch(b) });
}

function publicBatch(b) {
  return {
    id: b.id,
    total: b.total,
    done: b.done,
    added: b.added,
    duplicates: b.duplicates,
    skippedVideos: b.skippedVideos,
    rejected: b.rejected,
    albumId: b.albumId,
    filed: b.filed,
    finished: !!b.finished,
    summary: b.finished ? (b.summary || summarise(b)) : null,
    files: b.files.slice(-500),
  };
}

function queueDepth() { return queue.length + (draining ? 1 : 0); }

/** Batches that have not finished processing yet. */
function activeBatches() {
  let n = 0;
  for (const b of batches.values()) if (!b.finished) n++;
  return n;
}

// Requests currently streaming files into staging. These are not in the queue
// yet, so a deploy that only looked at queue depth could restart the server
// mid-upload and lose the bytes still on the wire.
let receiving = 0;
function beginReceive() { receiving += 1; }
function endReceive() { receiving = Math.max(0, receiving - 1); }
function receiveCount() { return receiving; }

/** True when nothing is arriving, queued or being processed. */
function isIdle() { return receiving === 0 && queueDepth() === 0 && activeBatches() === 0; }

/** Remove anything left in staging by a crash or a power cut mid-upload. */
async function sweepStaging() {
  try {
    const names = await fsp.readdir(cfg.STAGING);
    await Promise.all(names.map((n) => fsp.rm(path.join(cfg.STAGING, n), { force: true, recursive: true })));
    return names.length;
  } catch { return 0; }
}

module.exports = {
  stageStream, processStaged, enqueue, newBatch, getBatch, closeBatch,
  publicBatch, summarise, setChangeHandler, queueDepth, sweepStaging,
  activeBatches, beginReceive, endReceive, receiveCount, isIdle, normaliseMtime,
  REJECT, moveFile,
};
