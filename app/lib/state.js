'use strict';
/**
 * Server-authoritative display state plus the fan-out channel that pushes it to
 * every connected client.
 *
 * The server owns the slideshow clock. The Pi's browser is a follower: it is
 * told which photo is current and which is next, and it crossfades. That is what
 * makes a phone and the monitor agree instantly - a "next" tapped on the phone
 * is the same state transition the display already reacts to, not a second
 * source of truth that has to be reconciled.
 */
const { EventEmitter } = require('events');
const settings = require('./settings');
const library = require('./library');
const captions = require('./captions');
const { get: getDb } = require('./db');

const bus = new EventEmitter();
bus.setMaxListeners(0);

const state = {
  view: 'admin',            // 'admin' | 'slideshow'
  paused: false,
  playlist: [],             // photo ids
  index: 0,
  photoId: null,
  nextPhotoId: null,
  startedAt: null,          // ms timestamp the current photo went up
  emptyLibrary: false,
  rev: 0,
};

let dwellTimer = null;
let idleTimer = null;
// Armed only when the user *came back* to admin from a running slideshow.
// Booting into admin must never auto-return - that is the whole point of the
// boot-view setting.
let idleArmed = false;

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * What plays, in sequential order: the saved filter, ordered by effective date
 * ascending. The filter is the same shape and the same SQL the admin grid uses,
 * which is what makes "narrow the grid, press Start Slideshow" show exactly
 * what was on screen - and it lives in settings, so it survives a reboot.
 */
function activeSet() {
  return library.idsForFilter(settings.getOne('play_filter'));
}

// ------------------------------------------------------------------- the cycle

/**
 * Shuffle is a PERMUTATION, not sampling.
 *
 * `cycle.order` is an ordering of the entire active set and `cycle.pos` is how
 * far into it we have drawn. Every photo therefore appears exactly once before
 * any appears twice, and that is true by construction rather than by argument:
 * nothing can be drawn twice because nothing is ever drawn except by advancing
 * `pos`. Photos added mid-cycle go into the part of the order not yet reached,
 * so integrating them cannot repeat anything either.
 *
 * `history` is what was ACTUALLY put on screen, which is a different question -
 * it spans cycle boundaries, so Previous walks back through real photos instead
 * of drawing a fresh random one. It is bounded; walking back past the start
 * simply stops.
 */
const cycle = {
  order: [],
  posOf: new Map(),    // photo id -> index in order
  pos: -1,             // last index drawn; -1 = nothing drawn yet
  seq: 0,
  nextOrder: null,     // the following cycle, built early so preload works
};

const HISTORY_MAX = 500;
let history = [];
let hp = -1;           // index into history of the photo on screen

function reindex() {
  cycle.posOf = new Map();
  for (let i = 0; i < cycle.order.length; i++) cycle.posOf.set(cycle.order[i], i);
}

/** Order a set of ids for playback: a random permutation, or by effective date. */
function orderFor(ids, avoidFirst) {
  const out = ids.slice();
  if (!settings.getOne('shuffle')) return out;   // ids arrive in date order
  shuffleInPlace(out);
  // A new cycle that opens on the photo the last one closed with looks exactly
  // like the bug this replaces, even though it is not one.
  if (avoidFirst !== undefined && out.length > 1 && out[0] === avoidFirst) {
    const j = 1 + Math.floor(Math.random() * (out.length - 1));
    [out[0], out[j]] = [out[j], out[0]];
  }
  return out;
}

/** Begin a fresh cycle over `ids`. Does not itself put anything on screen. */
function newCycle(ids, avoidFirst) {
  cycle.order = orderFor(ids, avoidFirst);
  cycle.pos = -1;
  cycle.seq += 1;
  cycle.nextOrder = null;
  reindex();
}

/** The cycle after this one, built early so the last photo still preloads. */
function ensureNextOrder() {
  if (cycle.nextOrder) return cycle.nextOrder;
  const ids = activeSet();
  if (!ids.length) return null;
  cycle.nextOrder = orderFor(ids, cycle.order[cycle.order.length - 1]);
  return cycle.nextOrder;
}

/** Draw the next photo, rolling into a new cycle at the end. */
function drawNext() {
  if (!cycle.order.length) {
    newCycle(activeSet());
    if (!cycle.order.length) return null;
  }
  if (cycle.pos + 1 >= cycle.order.length) {
    const next = ensureNextOrder();
    if (!next || !next.length) return null;
    cycle.order = next;
    cycle.nextOrder = null;
    cycle.pos = -1;
    cycle.seq += 1;
    reindex();
  }
  cycle.pos += 1;
  return cycle.order[cycle.pos];
}

/** What drawNext would return, without drawing it. */
function peekNext() {
  if (hp >= 0 && hp < history.length - 1) return history[hp + 1];
  if (!cycle.order.length) return null;
  if (cycle.pos + 1 < cycle.order.length) return cycle.order[cycle.pos + 1];
  const next = ensureNextOrder();
  return next && next.length ? next[0] : null;
}

function pushHistory(id) {
  history.push(id);
  if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);
  hp = history.length - 1;
}

function resetCycle(ids) {
  history = [];
  hp = -1;
  newCycle(ids === undefined ? activeSet() : ids);
}

/**
 * The active set changed under a running cycle.
 *
 * Deleted photos leave the order (and the history). New photos are spliced into
 * the part of the order NOT YET REACHED, never before `pos` - putting one
 * earlier would either show it twice or silently skip it.
 */
function integrate(fresh) {
  const freshSet = new Set(fresh);
  const shuffle = settings.getOne('shuffle');

  // Drop what is gone, keeping pos pointing at the same photo.
  const current = cycle.pos >= 0 ? cycle.order[cycle.pos] : null;
  const kept = cycle.order.filter((id) => freshSet.has(id));
  let pos = current !== null && freshSet.has(current)
    ? kept.indexOf(current)
    // The photo we were on is gone: stay just before whatever now occupies its
    // place, so the next draw moves forward rather than repeating.
    : Math.min(cycle.pos, kept.length) - 1;

  const keptSet = new Set(kept);
  const added = fresh.filter((id) => !keptSet.has(id));

  if (added.length) {
    if (shuffle) {
      // Scatter through the remainder, so new photos are not all clumped at the
      // end of the cycle.
      for (const id of added) {
        const lo = pos + 1;
        const at = lo + Math.floor(Math.random() * (kept.length - lo + 1));
        kept.splice(at, 0, id);
      }
    } else {
      // Sequential: keep date order among the photos still to come. Anything
      // that sorts before where we already are goes to the end of this cycle -
      // it gets shown, just not out of turn.
      const remainder = kept.slice(pos + 1).concat(added);
      const rank = new Map(fresh.map((id, i) => [id, i]));
      remainder.sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
      kept.length = pos + 1;
      kept.push(...remainder);
    }
  }

  cycle.order = kept;
  cycle.pos = Math.max(-1, Math.min(pos, kept.length - 1));
  cycle.nextOrder = null;
  reindex();

  // A deleted photo must not linger in what Previous walks back through.
  const before = history.length;
  const removedBeforeHp = history.slice(0, hp + 1).filter((id) => !freshSet.has(id)).length;
  history = history.filter((id) => freshSet.has(id));
  if (history.length !== before) hp = Math.max(-1, hp - removedBeforeHp);
  if (hp >= history.length) hp = history.length - 1;
}

function publish(extra) {
  state.rev += 1;
  bus.emit('event', { type: 'state', state: snapshot(), ...(extra || {}) });
}

/**
 * The caption for whatever is on screen, ready to render.
 *
 * "The photo before this one" is taken from the cycle order rather than from
 * the history, deliberately. The order is what the sequence actually looks
 * like; history is where the user has been. Reading the group boundary off
 * history would make a caption turn prominent or quiet depending on whether the
 * viewer had pressed Previous - the same photo captioned two different ways.
 */
function captionFor() {
  if (state.view !== 'slideshow' || state.photoId === null) return null;
  const s = settings.all();
  if (!s.caption_enabled) return null;
  const row = library.getPhoto(state.photoId);
  if (!row) return null;

  let prev = null;
  if (!s.shuffle) {
    const at = cycle.posOf.get(state.photoId);
    if (at !== undefined && at > 0) prev = library.getPhoto(cycle.order[at - 1]);
  }
  return captions.forPlayback(row, prev, s, !!s.shuffle);
}

function snapshot() {
  const s = settings.all();
  return {
    view: state.view,
    paused: state.paused,
    index: state.index,
    // count is the length of what is *playing*; libraryCount is everything in
    // the library. The admin header shows the second - the first goes stale the
    // moment photos are added or removed while the slideshow is stopped.
    count: cycle.order.length,
    libraryCount: getDb().prepare("SELECT COUNT(*) c FROM photos WHERE status='ready'").get().c,
    photoId: state.photoId,
    nextPhotoId: state.nextPhotoId,
    emptyLibrary: state.emptyLibrary,
    rev: state.rev,
    cycle: cycle.seq,
    // Null means "show nothing at all", which is a different instruction from
    // an empty string and is what the display client keys off.
    caption: captionFor(),
    dwellMs: s.dwell_ms,
    transitionMs: s.transition_ms,
    cut: !!state.cut,
    fitMode: s.fit_mode,
    idleArmed,
    idleTimeoutMs: s.admin_idle_timeout_ms,
  };
}

function clearDwell() {
  if (dwellTimer) { clearTimeout(dwellTimer); dwellTimer = null; }
}

function scheduleDwell() {
  clearDwell();
  if (state.view !== 'slideshow' || state.paused || state.playlist.length === 0) return;
  const dwell = settings.getOne('dwell_ms');
  dwellTimer = setTimeout(() => { advance(1); }, dwell);
  if (dwellTimer.unref) dwellTimer.unref();
}

/** Reflect the cycle and the history pointer into the published state. */
function applyCurrent() {
  const id = hp >= 0 ? history[hp] : null;
  state.playlist = cycle.order;              // what /api/playlist reports
  if (id === null || !cycle.order.length) {
    state.photoId = null;
    state.nextPhotoId = null;
    state.index = 0;
    state.emptyLibrary = !cycle.order.length;
    return;
  }
  state.emptyLibrary = false;
  state.photoId = id;
  // Position within the cycle, which is what "3 of 20" should mean. A photo
  // reached by walking back through history may sit anywhere in the order.
  const at = cycle.posOf.get(id);
  state.index = at === undefined ? 0 : at;
  state.nextPhotoId = peekNext();
  state.startedAt = Date.now();
}

/**
 * Forward one photo: replay history if the user has stepped back into it,
 * otherwise draw the next photo from the cycle.
 */
function stepForward() {
  if (hp >= 0 && hp < history.length - 1) { hp += 1; return; }
  const id = drawNext();
  if (id === null) { hp = -1; history = []; return; }
  pushHistory(id);
}

/** Back one photo, through what was actually shown. Stops at the oldest kept. */
function stepBack() {
  if (hp > 0) hp -= 1;
}

function advance(delta, opts) {
  if (!cycle.order.length) {
    // Nothing to play: rebuild in case the filter or the library changed.
    resetCycle();
    if (!cycle.order.length) { applyCurrent(); publish(); return; }
  }
  if (delta > 0) stepForward(); else stepBack();
  // A jump from the arrows cuts straight to the picture. The fade belongs to
  // the unattended slideshow; sitting through one while pressing next makes
  // the button feel broken. One-shot, so only the snapshot that carries this
  // jump asks for a cut - a client reconnecting later must not inherit it.
  state.cut = !!(opts && opts.cut);
  applyCurrent();
  publish();
  state.cut = false;
  scheduleDwell();
}

// ---------------------------------------------------------------- idle return

function clearIdle() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
}

function armIdle() {
  idleArmed = true;
  resetIdle();
}

function resetIdle() {
  clearIdle();
  if (!idleArmed || state.view !== 'admin') return;
  const ms = settings.getOne('admin_idle_timeout_ms');
  if (!ms) return;                       // 0 disables auto-return
  idleTimer = setTimeout(() => { startSlideshow({ reason: 'idle' }); }, ms);
  if (idleTimer.unref) idleTimer.unref();
}

// ------------------------------------------------------------------ commands

function startSlideshow(opts) {
  const o = opts || {};
  clearIdle();
  idleArmed = false;
  // Starting is always a fresh cycle. A reboot therefore begins a new one,
  // which is fine - what is not fine is repeating inside a cycle.
  resetCycle();
  state.paused = false;
  state.view = 'slideshow';
  stepForward();
  applyCurrent();
  publish({ reason: o.reason || 'start' });
  scheduleDwell();
  return snapshot();
}

function stopSlideshow(opts) {
  const o = opts || {};
  clearDwell();
  state.view = 'admin';
  state.paused = false;
  publish({ reason: o.reason || 'stop' });
  // Coming back from a running slideshow arms the idle auto-return.
  if (o.arm !== false) armIdle();
  return snapshot();
}

function next() { clearDwell(); advance(1, { cut: true }); return snapshot(); }
function prev() { clearDwell(); advance(-1, { cut: true }); return snapshot(); }

function setPaused(p) {
  if (state.view !== 'slideshow') return snapshot();
  state.paused = !!p;
  publish({ reason: state.paused ? 'pause' : 'resume' });
  if (state.paused) clearDwell(); else scheduleDwell();
  return snapshot();
}

function togglePaused() { return setPaused(!state.paused); }

/**
 * The active set changed under a running slideshow - an upload finished, a
 * photo was deleted, the filter moved. Integrate it into the cycle in progress
 * rather than starting over, so nothing already shown comes round again.
 */
function refreshPlaylist(opts) {
  const o = opts || {};
  const fresh = activeSet();

  if (state.view !== 'slideshow') {
    // Nothing is playing: the next start builds its own cycle anyway.
    if (o.freshCycle) resetCycle(fresh); else cycle.order = [];
    publish({ reason: 'library' });
    return snapshot();
  }

  // Changing what is selected is a change of subject, not a change of contents.
  if (o.freshCycle) {
    resetCycle(fresh);
    stepForward();
    applyCurrent();
    scheduleDwell();
    publish({ reason: 'library' });
    return snapshot();
  }

  const before = state.photoId;
  integrate(fresh);

  if (before !== null && cycle.posOf.has(before)) {
    // The photo on screen survived. Its neighbours may have changed, so the
    // preload target is republished, but the dwell timer keeps running.
    applyCurrent();
    publish({ reason: 'library' });
    return snapshot();
  }

  // It did not survive. Move on rather than sitting on a photo that is gone.
  stepForward();
  applyCurrent();
  scheduleDwell();
  publish({ reason: 'library' });
  return snapshot();
}

/**
 * Re-arm timers that are already running after their duration changed.
 * Without this, raising the photo time from 8s to 60s does nothing until the
 * old 8s timer fires.
 */
function applyTimingSettings() {
  if (state.view === 'slideshow' && !state.paused) scheduleDwell();
  else if (state.view === 'admin') resetIdle();
  return snapshot();
}

function init() {
  const boot = settings.getOne('boot_view');
  idleArmed = false;                     // never auto-return straight after boot
  if (boot === 'slideshow') {
    startSlideshow({ reason: 'boot' });
    idleArmed = false;
  } else {
    state.view = 'admin';
    resetCycle([]);
    const n = getDb().prepare("SELECT COUNT(*) c FROM photos WHERE status='ready'").get().c;
    state.emptyLibrary = n === 0;
    publish({ reason: 'boot' });
  }
}

function emit(event) { bus.emit('event', event); }

module.exports = {
  bus, snapshot, publish, emit, init,
  startSlideshow, stopSlideshow, next, prev, setPaused, togglePaused,
  refreshPlaylist, applyTimingSettings, resetIdle, armIdle,
  _state: state,
  // For the tests: the cycle is the whole point of shuffle being correct, so it
  // is worth being able to assert on it directly.
  _cycle: cycle,
  _history: () => ({ history: history.slice(), hp }),
};
