'use strict';
const fs = require('fs');
const path = require('path');
const cfg = require('../lib/config');
const state = require('../lib/state');
const settings = require('../lib/settings');
const library = require('../lib/library');
const pipeline = require('../lib/pipeline');
const kiosk = require('../lib/kiosk');
const backfill = require('../lib/backfill');
const metadata = require('../lib/metadata');
const perf = require('../lib/perf');
const weather = require('../lib/weather');
const hurricanes = require('../lib/hurricanes');
const garbage = require('../lib/garbage');
const auth = require('../lib/auth');
const os = require('os');

const VERSION = require('../package.json').version;

/**
 * The addresses this frame can be reached at, computed rather than hard-coded.
 *
 * Two of them, because neither is right on its own. The mDNS name is the one
 * worth remembering and it survives the router handing out a different address,
 * but it is resolved by the device rather than by the network, so it works on
 * Apple and Windows machines and can quietly fail elsewhere. The raw IP always
 * works and is impossible to remember. So the frame offers the name first and
 * keeps the number underneath it, instead of picking one and being wrong.
 */
const AVAHI_CONF = '/etc/avahi/avahi-daemon.conf';

/**
 * The name this machine actually answers to on the wi-fi.
 *
 * Read from avahi's own configuration rather than from the system hostname,
 * because they are allowed to differ and here they do: the Pi is called
 * `dannibar` at the shell and advertises itself as `photoframe.local`. Taking
 * the system name would put an address on screen that nothing resolves.
 */
function mdnsName() {
  const clean = (v) => String(v || '').trim().split('.')[0].replace(/[^A-Za-z0-9-]/g, '');
  const override = clean(process.env.PHOTOFRAME_MDNS_NAME);
  if (override) return override;
  try {
    const m = /^[ \t]*host-name[ \t]*=[ \t]*(\S+)/m.exec(fs.readFileSync(AVAHI_CONF, 'utf8'));
    if (m) return clean(m[1]);
  } catch { /* no avahi here: the system name is what mDNS would publish */ }
  return clean(os.hostname());
}

function addresses() {
  const port = cfg.PORT === 80 ? '' : ':' + cfg.PORT;
  const host = mdnsName();

  let ip = null;
  const ifaces = os.networkInterfaces();
  for (const iface of Object.keys(ifaces)) {
    for (const a of ifaces[iface] || []) {
      if (a.family === 'IPv4' && !a.internal && !ip) ip = a.address;
    }
  }

  return {
    name: host ? 'http://' + host + '.local' + port : null,
    ip: ip ? 'http://' + ip + port : null,
    hostname: host || null,
  };
}

/**
 * One address, for the callers that can only show one. Prefers the number: the
 * empty-library screen on the monitor is read by someone who has to type it
 * into a phone that may not speak mDNS, and a name that does not resolve is
 * worse than a number that always does.
 */
function lanUrl() {
  const a = addresses();
  return a.ip || a.name;
}

// Ring buffer of frame-timing reports posted by the display client.
const frameStats = [];
const FRAME_STATS_MAX = 500;

// Every SSE client currently attached (the Pi's Chromium plus any phones).
const clients = new Set();

function broadcast(event) {
  const payload = 'data: ' + JSON.stringify(event) + '\n\n';
  for (const res of clients) {
    try { res.write(payload); } catch { /* dropped below by the close handler */ }
  }
}

state.bus.on('event', broadcast);
pipeline.setChangeHandler((ev) => {
  broadcast(ev);
  if (ev.libraryChanged) state.refreshPlaylist();
});
backfill.setProgressHandler((ev) => {
  broadcast(ev);
  // Dates that just changed reorder the sequential slideshow and can pull
  // photos into or out of a date filter.
  if (ev.finished && ev.updated) state.refreshPlaylist();
});

async function fullState() {
  const k = await kiosk.status().catch(() => ({ running: null, active: 'unknown' }));
  return { ...state.snapshot(), kiosk: k, version: VERSION, lanUrl: lanUrl(), addresses: addresses() };
}

function sendImage(reply, absPath, sha) {
  if (!absPath || !fs.existsSync(absPath)) {
    return reply.code(404).send({ error: 'Not found' });
  }
  const stat = fs.statSync(absPath);
  reply
    .header('Content-Type', 'image/jpeg')
    .header('Content-Length', stat.size)
    // Derivatives are content-addressed: the bytes behind an id never change.
    .header('Cache-Control', 'public, max-age=31536000, immutable')
    .header('ETag', '"' + (sha || String(stat.mtimeMs)) + '"');
  return reply.send(fs.createReadStream(absPath));
}

const GUEST_ALBUM = 'Guest uploads';
const GUEST_DAILY_FILES = 20;
const GUEST_MAX_BYTES = 15 * 1024 * 1024;
const guestUploads = new Map();   // ip -> { day, count }

function guestAlbumId() {
  const found = library.listAlbums().find((a) => a.name === GUEST_ALBUM);
  return found ? found.id : library.createAlbum(GUEST_ALBUM).id;
}

function guestQuotaLeft(ip) {
  const day = new Date().toISOString().slice(0, 10);
  const q = guestUploads.get(ip);
  if (!q || q.day !== day) return GUEST_DAILY_FILES;
  return Math.max(0, GUEST_DAILY_FILES - q.count);
}

function useGuestQuota(ip) {
  const day = new Date().toISOString().slice(0, 10);
  const q = guestUploads.get(ip);
  if (!q || q.day !== day) guestUploads.set(ip, { day, count: 1 });
  else q.count += 1;
}

module.exports = async function routes(app) {
  // Every write below needs the admin PIN unless auth.guestAllowed() lists it.
  app.addHook('onRequest', auth.guard);

  // ------------------------------------------------------------------- admin
  app.get('/api/admin/status', async (req) => ({
    pinSet: auth.hasPin(),
    admin: auth.isLoopback(req) || auth.isAdmin(req),
  }));

  // First run only: whoever sets the PIN first owns the frame. After that,
  // changing it needs the old PIN (or a request from the Pi itself).
  app.post('/api/admin/setup', async (req, reply) => {
    const pin = req.body && String(req.body.pin || '');
    if (auth.hasPin() && !(auth.isLoopback(req) || auth.isAdmin(req))) {
      return reply.code(409).send({ error: 'A PIN is already set.', code: 'pin_exists' });
    }
    try { auth.setPin(pin); } catch (e) { return reply.code(e.statusCode || 500).send({ error: e.message }); }
    reply.header('Set-Cookie', auth.cookieHeader(auth.newSession(), auth.SESSION_MS));
    return { ok: true };
  });

  app.post('/api/admin/login', async (req, reply) => {
    if (!auth.allowTry(req.ip)) {
      return reply.code(429).send({ error: 'Too many tries. Wait 15 minutes and try again.' });
    }
    const pin = req.body && String(req.body.pin || '');
    if (!auth.checkPin(pin)) return reply.code(401).send({ error: 'That PIN is not right.', code: 'bad_pin' });
    reply.header('Set-Cookie', auth.cookieHeader(auth.newSession(), auth.SESSION_MS));
    return { ok: true };
  });

  app.post('/api/admin/logout', async (req, reply) => {
    reply.header('Set-Cookie', auth.cookieHeader('', 0));
    return { ok: true };
  });

  // ------------------------------------------------------------------ health
  app.get('/api/health', async () => ({
    ok: true,
    version: VERSION,
    photos: library.countReady(),
    queue: pipeline.queueDepth(),
    // What a deploy needs to know before it restarts anything: uploads live in
    // memory, so bouncing the server mid-ingest loses whatever is in flight.
    receiving: pipeline.receiveCount(),
    activeBatches: pipeline.activeBatches(),
    idle: pipeline.isIdle(),
    uptime: Math.round(process.uptime()),
  }));

  // ------------------------------------------------------------------- state
  app.get('/api/state', async () => fullState());

  // ----------------------------------------------------------------- weather
  // Served from the server's own fifteen-minute cache; see lib/weather.js.
  app.get('/api/weather', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return weather.get();
  });

  // --------------------------------------------------------------- hurricanes
  app.get('/api/hurricanes', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return hurricanes.get();
  });

  // ------------------------------------------------------------------ garbage
  // The address is set from the Garbage tab and kept in data/home.json.
  app.get('/api/garbage', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return garbage.schedule();
  });

  app.post('/api/garbage', async (req, reply) => {
    try {
      await garbage.setAddress(req.body && req.body.address);
      return garbage.schedule();
    } catch (e) {
      return reply.code(400).send({ error: String(e.message || e) });
    }
  });

  app.delete('/api/garbage', async () => { garbage.clearAddress(); return garbage.schedule(); });

  app.get('/api/events', (req, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // Tell the browser to retry fast: a display that loses the channel must be
    // back under control within about a second, not the 3s EventSource default.
    reply.raw.write('retry: 1000\n\n');
    clients.add(reply.raw);

    fullState().then((s) => {
      try { reply.raw.write('data: ' + JSON.stringify({ type: 'state', state: s }) + '\n\n'); } catch {}
    });

    // A real data frame, not an SSE comment. Comments keep the socket warm but
    // EventSource discards them without dispatching anything, so a comment
    // heartbeat is invisible to the client's staleness watchdog - which would
    // then tear down a perfectly healthy stream during any quiet period longer
    // than its window (sitting on the admin view, paused, or a long dwell).
    // Unknown event types are ignored by the client's switch.
    const hb = setInterval(() => {
      try { reply.raw.write('data: {"type":"hb"}\n\n'); } catch { }
    }, 15000);

    const close = () => { clearInterval(hb); clients.delete(reply.raw); };
    req.raw.on('close', close);
    req.raw.on('error', close);
  });

  app.get('/api/clients', async () => ({ count: clients.size }));

  // ---------------------------------------------------------------- control
  app.post('/api/control/:cmd', async (req, reply) => {
    const cmd = String(req.params.cmd || '').toLowerCase();
    switch (cmd) {
      case 'start':
      case 'start-slideshow': {
        // Starting with a filter in the same request is deliberate: setting the
        // filter and starting as two calls leaves a window where the playlist
        // is built from the old selection.
        const f = req.body && req.body.filter;
        if (f !== undefined) settings.update({ play_filter: f });
        return { ok: true, state: state.startSlideshow({ reason: 'remote' }) };
      }
      case 'stop':
      case 'stop-slideshow':
      case 'manage':
        return { ok: true, state: state.stopSlideshow({ reason: 'remote' }) };
      case 'next':   return { ok: true, state: state.next() };
      case 'prev':
      case 'previous': return { ok: true, state: state.prev() };
      case 'pause':  return { ok: true, state: state.setPaused(true) };
      case 'resume': return { ok: true, state: state.setPaused(false) };
      case 'toggle-pause': return { ok: true, state: state.togglePaused() };
      case 'reload':
        state.emit({ type: 'reload' });
        return { ok: true };
      case 'exit-to-desktop': {
        const r = await kiosk.stop();
        state.stopSlideshow({ reason: 'exit-to-desktop', arm: false });
        broadcast({ type: 'kiosk', running: false });
        return reply.code(r.ok ? 200 : 500).send({ ok: r.ok, message: r.message });
      }
      case 'relaunch-kiosk':
      case 'restart-kiosk': {
        const r = await kiosk.restart();
        broadcast({ type: 'kiosk', running: r.ok });
        return reply.code(r.ok ? 200 : 500).send({ ok: r.ok, message: r.message });
      }
      case 'kiosk-status':
        return { ok: true, kiosk: await kiosk.status() };
      default:
        return reply.code(400).send({ ok: false, error: 'Unknown command: ' + cmd });
    }
  });

  // Any interaction in the admin UI pushes the idle auto-return back.
  app.post('/api/activity', async () => { state.resetIdle(); return { ok: true }; });

  // ---------------------------------------------------------------- photos
  app.get('/api/photos', async (req, reply) => {
    try {
      return library.listPhotos(req.query);
    } catch (e) {
      // A stale cursor is an ordinary consequence of the filter changing under
      // a page that was already open. Give the client a code it can act on
      // (reload from the top) rather than a generic 500.
      if (e.statusCode === 400) return reply.code(400).send({ error: e.message, code: e.code });
      throw e;
    }
  });

  app.get('/api/photos/:id', async (req, reply) => {
    const p = library.getPhoto(req.params.id);
    if (!p) return reply.code(404).send({ error: 'Photo not found' });
    return p;
  });

  app.delete('/api/photos', async (req, reply) => {
    const ids = (req.body && req.body.ids) || [];
    if (!Array.isArray(ids) || !ids.length) {
      return reply.code(400).send({ error: 'Provide an array of photo ids to delete.' });
    }
    const r = await library.deletePhotos(ids);
    state.refreshPlaylist();
    broadcast({ type: 'library', reason: 'delete', deleted: r.deleted });
    return { ok: true, ...r };
  });

  // ---------------------------------------------------------------- albums
  // What the filter controls should offer: albums, the years and months that
  // actually contain photos, and the locations actually recorded. Never a
  // choice that would match nothing.
  app.get('/api/facets', async () => ({
    ...library.facets(),
    backfill: backfill.status(),
  }));

  app.get('/api/albums', async () => ({ albums: library.listAlbums() }));

  app.post('/api/albums', async (req, reply) => {
    try {
      const a = library.createAlbum(req.body && req.body.name);
      broadcast({ type: 'library', reason: 'album-create' });
      return a;
    } catch (e) { return reply.code(e.statusCode || 500).send({ error: e.message }); }
  });

  app.patch('/api/albums/:id', async (req, reply) => {
    try {
      const a = library.renameAlbum(req.params.id, req.body && req.body.name);
      broadcast({ type: 'library', reason: 'album-rename' });
      return a;
    } catch (e) { return reply.code(e.statusCode || 500).send({ error: e.message }); }
  });

  app.delete('/api/albums/:id', async (req, reply) => {
    try {
      const r = library.deleteAlbum(req.params.id);
      // An album that no longer exists must not go on filtering the slideshow
      // down to nothing.
      const gone = parseInt(req.params.id, 10);
      const f = settings.getOne('play_filter');
      if (Array.isArray(f.albums) && f.albums.includes(gone)) {
        settings.update({ play_filter: { ...f, albums: f.albums.filter((n) => n !== gone) } });
      }
      state.refreshPlaylist({ freshCycle: true });
      broadcast({ type: 'library', reason: 'album-delete' });
      return { ok: true, ...r };
    } catch (e) { return reply.code(e.statusCode || 500).send({ error: e.message }); }
  });

  app.post('/api/albums/:id/photos', async (req, reply) => {
    try {
      const body = req.body || {};
      const r = library.assign(req.params.id, body.ids, body.mode === 'remove' ? 'remove' : 'add');
      state.refreshPlaylist();
      broadcast({ type: 'library', reason: 'album-assign' });
      return { ok: true, ...r };
    } catch (e) { return reply.code(e.statusCode || 500).send({ error: e.message }); }
  });

  // How many of a selection each album already holds, so the picker can say so
  // before the user adds the same photos a second time.
  app.post('/api/albums/membership', async (req, reply) => {
    try {
      return { membership: library.membershipFor((req.body || {}).ids) };
    } catch (e) { return reply.code(e.statusCode || 500).send({ error: e.message }); }
  });

  // -------------------------------------------------------------- settings
  app.get('/api/settings', async () => settings.all());

  app.patch('/api/settings', async (req, reply) => {
    try {
      const before = settings.all();
      const after = settings.update(req.body || {});
      // Changes that alter what plays or how fast rebuild the running slideshow.
      const playAffecting = ['shuffle', 'play_filter'];
      const changed = playAffecting.some((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
      // A dwell or idle-timeout change has to reach the timer that is already
      // armed, otherwise "make photos last a minute" does nothing until the
      // next advance - which is up to the OLD dwell away.
      if (before.dwell_ms !== after.dwell_ms || before.admin_idle_timeout_ms !== after.admin_idle_timeout_ms) {
        state.applyTimingSettings();
      }
      // Changing what plays - the filter, or shuffle itself - starts a fresh
      // cycle. Changing the library's CONTENTS does not; that is integrated.
      if (changed) state.refreshPlaylist({ freshCycle: true });
      else state.publish({ reason: 'settings' });
      broadcast({ type: 'settings', settings: after });
      return after;
    } catch (e) { return reply.code(400).send({ error: e.message }); }
  });

  // ---------------------------------------------------------------- upload
  app.post('/api/upload', async (req, reply) => {
    if (!req.isMultipart()) {
      return reply.code(400).send({ error: 'Expected a multipart upload.' });
    }
    const batch = pipeline.newBatch();
    let sawFile = false;
    // Guests (anyone without the PIN, off the Pi) can add photos, but only into
    // the Guest uploads album, only so many a day, and only modest sizes.
    const guest = !(auth.isLoopback(req) || auth.isAdmin(req));
    if (guest) {
      if (guestQuotaLeft(req.ip) <= 0) {
        return reply.code(429).send({ error: 'Guests can add ' + GUEST_DAILY_FILES + ' photos a day. Try again tomorrow.' });
      }
      batch.albumId = guestAlbumId();
    }
    let guestSkipped = 0;

    // The browser sends "mtime<n>" immediately before "file<n>", carrying the
    // File.lastModified the OS recorded. Multipart preserves order, so the
    // field for a file is always seen before the file itself.
    const mtimes = new Map();

    pipeline.beginReceive();
    try {
      for await (const part of req.parts()) {
        if (part.type !== 'file') {
          const m = /^mtime(\d+)$/.exec(part.fieldname || '');
          if (m) { mtimes.set('file' + m[1], part.value); continue; }
          // "Put these in an album" travels with the upload rather than being
          // applied afterwards by the browser: the phone can be locked, or walk
          // out of wi-fi range, the moment the last byte is sent, and the
          // photos still land in the album the user chose.
          if (part.fieldname === 'album' && !guest) {
            const id = parseInt(part.value, 10);
            if (Number.isInteger(id) && id > 0) batch.albumId = id;
          }
          continue;
        }
        sawFile = true;
        if (guest && guestQuotaLeft(req.ip) <= 0) { guestSkipped++; part.file.resume(); continue; }
        if (guest) useGuestQuota(req.ip);
        const staged = await pipeline.stageStream(part.file, part.filename || 'upload');
        if (guest && staged.bytes > GUEST_MAX_BYTES) staged.overLimit = true;
        staged.fileMtime = mtimes.get(part.fieldname) || null;
        // @fastify/multipart marks the stream truncated when it hit the limit.
        if (part.file.truncated) staged.overLimit = true;
        pipeline.enqueue(staged, batch);
      }
    } catch (err) {
      req.log.error({ err }, 'upload failed');
      pipeline.endReceive();
      pipeline.closeBatch(batch);
      return reply.code(500).send({
        error: 'The upload was interrupted. Files already received are still being processed.',
        batchId: batch.id,
      });
    }

    pipeline.endReceive();
    pipeline.closeBatch(batch);
    if (!sawFile) return reply.code(400).send({ error: 'No files were included in the upload.' });
    return { ok: true, batchId: batch.id, batch: pipeline.publicBatch(batch), guest, guestSkipped };
  });

  app.get('/api/upload/:batchId', async (req, reply) => {
    const b = pipeline.getBatch(req.params.batchId);
    if (!b) return reply.code(404).send({ error: 'Unknown upload batch.' });
    return pipeline.publicBatch(b);
  });

  // Every id the current filter matches. "Select all 786" cannot be built from
  // the loaded page - that is only the first 120 - and paging the grid to the
  // end just to select it would be absurd.
  app.get('/api/photos/ids', async (req, reply) => {
    try {
      const ids = library.idsForFilter(req.query || {});
      if (ids.length > 20000) {
        return reply.code(413).send({ error: 'That is more photos than one selection can hold.' });
      }
      return { ids, total: ids.length };
    } catch (e) { return reply.code(e.statusCode || 500).send({ error: e.message }); }
  });

  // -------------------------------------------------------- one photo's facts
  // Everything the app knows about one photo, or about a selection of them.
  // POST rather than GET for the many-photo case: a hundred ids do not belong
  // in a URL, and this reads nothing the caller did not already have access to.
  app.get('/api/photos/:id/metadata', async (req, reply) => {
    const rows = metadata.recordsFor([req.params.id]);
    if (!rows.length) return reply.code(404).send({ error: 'No such photo.' });
    return rows[0];
  });

  app.post('/api/photos/metadata', async (req, reply) => {
    const ids = (req.body || {}).ids;
    if (!Array.isArray(ids) || !ids.length) {
      return reply.code(400).send({ error: 'Ask for at least one photo.' });
    }
    if (ids.length > 500) {
      return reply.code(400).send({ error: 'That is more photos than one view can hold; the limit is 500.' });
    }
    return { photos: metadata.recordsFor(ids) };
  });

  // Use the satellite clock's date instead of the camera's, for a selection.
  // Recorded as an ordinary correction, so it appears in the metadata history
  // and the same Undo takes it back.
  app.post('/api/photos/use-gps-date', async (req, reply) => {
    try {
      const r = metadata.useGpsDates((req.body || {}).ids);
      if (r.updated) {
        state.refreshPlaylist();
        broadcast({ type: 'library', reason: 'gps-date' });
      }
      return r;
    } catch (e) { return reply.code(e.statusCode || 500).send({ error: e.message }); }
  });

  // Drop a typed-in place and show the one the coordinates give instead.
  app.post('/api/photos/use-gps-place', async (req, reply) => {
    try {
      const r = metadata.useGpsPlaces((req.body || {}).ids);
      if (r.updated) {
        state.refreshPlaylist();
        broadcast({ type: 'library', reason: 'gps-place' });
      }
      return r;
    } catch (e) { return reply.code(e.statusCode || 500).send({ error: e.message }); }
  });

  // ------------------------------------------------------------------ disk
  app.get('/api/disk', async () => library.diskUsage());

  // How the Pi itself is doing. Read-only, cheap, and cached for a second so
  // that two open control panels cannot double the sampling cost.
  app.get('/api/perf', async () => perf.snapshot());

  // ---------------------------------------------------------------- metadata
  // Export the CURRENT FILTERED SET, so one album can be corrected without
  // hauling the whole library through a chat window and back.
  app.get('/api/metadata/export', async (req) => {
    const records = metadata.exportFor(req.query);
    return { count: records.length, records };
  });

  // A paste from a textarea arrives as a string in `json`; a file upload or a
  // programmatic caller can send `records` already parsed.
  function payloadOf(body) {
    const b = body || {};
    if (b.records !== undefined) return b.records;
    if (b.json !== undefined) return b.json;
    return b;
  }

  // A correction changes the effective date, which reorders sequential
  // playback and moves photos in and out of date filters. Integrating rather
  // than restarting keeps the cycle's no-repeat guarantee intact while the
  // photos still to come re-sort into their corrected order.
  function afterCorrections(reason) {
    state.refreshPlaylist();
    broadcast({ type: 'library', reason });
  }

  // Big paste boxes need more headroom than the global 2 MB body limit.
  const IMPORT_LIMIT = { bodyLimit: 24 * 1024 * 1024 };

  app.post('/api/metadata/preview', IMPORT_LIMIT, async (req, reply) => {
    try {
      return metadata.preview(payloadOf(req.body));
    } catch (e) {
      return reply.code(e.statusCode || 400).send({ error: e.message, code: e.code });
    }
  });

  app.post('/api/metadata/import', IMPORT_LIMIT, async (req, reply) => {
    try {
      const r = metadata.apply(payloadOf(req.body));
      if (r.updated) afterCorrections('metadata-import');
      // The full plan can be thousands of rows; the UI needs the counts and
      // the identity of the import it may want to undo.
      return {
        ok: true, importId: r.importId, updated: r.updated,
        unchanged: r.unchanged, unmatched: r.unmatched,
        history: metadata.history(),
      };
    } catch (e) {
      // A blocked import carries the preview back, so the UI can show exactly
      // which records were wrong instead of a bare failure.
      return reply.code(e.statusCode || 400)
        .send({ error: e.message, code: e.code, preview: e.preview || null });
    }
  });

  app.post('/api/metadata/undo', async (req, reply) => {
    try {
      const id = (req.body && req.body.importId) || (metadata.lastUndoable() || {}).id;
      if (!id) return reply.code(404).send({ error: 'There is no import left to undo.' });
      const r = metadata.undo(id);
      afterCorrections('metadata-undo');
      return { ...r, history: metadata.history() };
    } catch (e) { return reply.code(e.statusCode || 500).send({ error: e.message }); }
  });

  app.post('/api/metadata/clear', async (req, reply) => {
    try {
      const r = metadata.clearCorrections((req.body && req.body.filter) || {});
      if (r.updated) afterCorrections('metadata-clear');
      return {
        ok: true, importId: r.importId, updated: r.updated,
        history: metadata.history(),
      };
    } catch (e) { return reply.code(e.statusCode || 500).send({ error: e.message }); }
  });

  app.get('/api/metadata/imports', async () => ({
    imports: metadata.history(),
    last: metadata.lastUndoable(),
  }));

  // ---------------------------------------------------------------- backfill
  app.get('/api/backfill', async () => backfill.status());
  app.post('/api/backfill', async () => backfill.start());

  // ---------------------------------------------------------------- images
  app.get('/img/derived/:id', async (req, reply) => {
    const id = parseInt(String(req.params.id).replace(/\.jpg$/i, ''), 10);
    const p = library.getPhoto(id);
    if (!p || !p.derived_file) return reply.code(404).send({ error: 'Not found' });
    return sendImage(reply, path.join(cfg.DERIVED, p.derived_file), p.sha256);
  });

  app.get('/img/thumb/:id', async (req, reply) => {
    const id = parseInt(String(req.params.id).replace(/\.jpg$/i, ''), 10);
    const p = library.getPhoto(id);
    if (!p || !p.thumb_file) return reply.code(404).send({ error: 'Not found' });
    return sendImage(reply, path.join(cfg.THUMBS, p.thumb_file), p.sha256 + 't');
  });

  // Originals are downloadable for backup but are NEVER referenced by the
  // slideshow or the grid - a 40MP JPEG would take Chromium down with it.
  app.get('/img/original/:id', async (req, reply) => {
    const id = parseInt(String(req.params.id).replace(/\.[a-z0-9]+$/i, ''), 10);
    const p = library.getPhoto(id);
    if (!p) return reply.code(404).send({ error: 'Not found' });
    const abs = path.join(cfg.ORIGINALS, p.original_file);
    if (!fs.existsSync(abs)) return reply.code(404).send({ error: 'Not found' });
    // Node refuses to write a header containing non-Latin-1 bytes, so an
    // "IMG_照片.jpg" would 500 the download. RFC 6266: an ASCII fallback for old
    // clients plus the percent-encoded UTF-8 form for everything current.
    const ascii = p.original_name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
    return reply
      .header('Content-Disposition',
        'attachment; filename="' + ascii + '"; ' +
        "filename*=UTF-8''" + encodeURIComponent(p.original_name))
      .type('application/octet-stream')
      .send(fs.createReadStream(abs));
  });

  // ------------------------------------------------------------ maintenance
  app.post('/api/maintenance/sweep', async () => {
    const staged = await pipeline.sweepStaging();
    const orphans = await library.sweepOrphans();
    return { ok: true, stagedRemoved: staged, ...orphans };
  });

  // ---------------------------------------------------------------- metrics
  app.post('/api/metrics/frames', async (req) => {
    const b = req.body || {};
    frameStats.push({
      at: Date.now(),
      count: Number(b.count) || 0,
      mean: Number(b.mean) || 0,
      p50: Number(b.p50) || 0,
      p95: Number(b.p95) || 0,
      max: Number(b.max) || 0,
      dropped: Number(b.dropped) || 0,
      transitionMs: Number(b.transitionMs) || 0,
      heap: b.heap === null || b.heap === undefined ? null : Number(b.heap),
    });
    while (frameStats.length > FRAME_STATS_MAX) frameStats.shift();
    return { ok: true };
  });

  app.get('/api/metrics', async (req) => {
    const since = parseInt(req.query.since, 10) || 0;
    const rows = frameStats.filter((r) => r.at >= since);
    if (!rows.length) return { samples: 0, transitions: 0, frames: [] };
    const frames = rows.reduce((a, r) => a + r.count, 0);
    const dropped = rows.reduce((a, r) => a + r.dropped, 0);
    const maxes = rows.map((r) => r.max).sort((a, b) => a - b);
    const p95s = rows.map((r) => r.p95).sort((a, b) => a - b);
    const heaps = rows.filter((r) => r.heap).map((r) => r.heap);
    return {
      transitions: rows.length,
      frames,
      dropped,
      droppedPct: frames ? (dropped / frames) * 100 : 0,
      worstFrameMs: maxes[maxes.length - 1],
      medianMaxFrameMs: maxes[Math.floor(maxes.length / 2)],
      p95FrameMs: p95s[Math.floor(p95s.length * 0.95)],
      heapFirst: heaps.length ? heaps[0] : null,
      heapLast: heaps.length ? heaps[heaps.length - 1] : null,
      firstAt: rows[0].at,
      lastAt: rows[rows.length - 1].at,
    };
  });

  app.delete('/api/metrics', async () => { frameStats.length = 0; return { ok: true }; });

  app.get('/api/playlist', async () => ({
    playlist: state._state.playlist,
    index: state._state.index,
  }));
};

module.exports.broadcast = broadcast;
module.exports._resetGuestQuota = () => guestUploads.clear();
module.exports.clients = clients;
