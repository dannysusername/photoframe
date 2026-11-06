'use strict';
/**
 * Hurricanes: every active storm the National Hurricane Center is tracking, and
 * the one question that matters by the front door - is any of them coming here?
 *
 * "Coming here" is decided the way a person reading the NHC map would decide
 * it, from three signals, strongest first:
 *   1. warning  the National Weather Service has a hurricane, tropical storm or
 *               storm surge watch/warning out for this point (lib/weather.js
 *               already fetches those alerts; they are reused, not re-fetched)
 *   2. cone     this point is inside a storm's official 5-day cone
 *   3. near     the forecast track passes within NEAR_MILES of here
 * Anything else is "elsewhere": listed on the Hurricanes tab, never on the
 * slideshow. A storm in the middle of the Atlantic is not news at the door.
 *
 * The cone and track come as KMZ (a zip holding KML). Unzipped with the
 * system's `unzip` rather than a dependency: this app keeps its dependency
 * list short, and every Pi OS image ships unzip.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const weather = require('./weather');

const HOME = { lat: 25.73, lon: -80.32, label: 'Miami (33155)' };
const NEAR_MILES = 150;
const REFRESH_MS = 30 * 60 * 1000;   // advisories come every 3-6 hours
const RETRY_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 15000;
const UA = 'photoframe-pi/1.0 (home hurricane display)';
const CURRENT_URL = 'https://www.nhc.noaa.gov/CurrentStorms.json';

const BASINS = { al: 'Atlantic', ep: 'Eastern Pacific', cp: 'Central Pacific' };
const CLASSES = {
  TD: 'Tropical Depression', TS: 'Tropical Storm', HU: 'Hurricane', MH: 'Major Hurricane',
  STD: 'Subtropical Depression', STS: 'Subtropical Storm', PTC: 'Potential Tropical Cyclone',
  PC: 'Post-tropical Cyclone', TY: 'Typhoon', DB: 'Disturbance', LO: 'Low',
};

const cache = { data: null, at: 0, error: null, fetching: null };
let timer = null;

// ------------------------------------------------------------------ helpers

async function fetchBuf(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctl.signal });
    if (!r.ok) throw new Error(url.split('?')[0] + ' answered HTTP ' + r.status);
    return Buffer.from(await r.arrayBuffer());
  } finally {
    clearTimeout(t);
  }
}

/** The KML inside a KMZ, as text. */
function unzipKml(buf) {
  return new Promise((resolve, reject) => {
    const tmp = path.join(os.tmpdir(), 'pf-nhc-' + process.pid + '-' + Date.now() + '.kmz');
    fs.writeFile(tmp, buf, (err) => {
      if (err) return reject(err);
      execFile('/usr/bin/unzip', ['-p', tmp, '*.kml'], { maxBuffer: 16 * 1024 * 1024, timeout: 10000 },
        (e, stdout) => {
          fs.unlink(tmp, () => {});
          if (e) reject(e); else resolve(String(stdout));
        });
    });
  });
}

function parseCoords(s) {
  return String(s).trim().split(/\s+/).map((p) => {
    const [lon, lat] = p.split(',').map(Number);
    return { lat, lon };
  }).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
}

function miles(a, b) {
  const R = 3958.8, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Ray casting. Plain lon/lat is fine at cone scale, and it is what the map shows. */
function inside(pt, ring) {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a.lat > pt.lat) !== (b.lat > pt.lat) &&
        pt.lon < ((b.lon - a.lon) * (pt.lat - a.lat)) / (b.lat - a.lat) + a.lon) hit = !hit;
  }
  return hit;
}

function bearing(from, to) {
  const rad = Math.PI / 180;
  const y = Math.sin((to.lon - from.lon) * rad) * Math.cos(to.lat * rad);
  const x = Math.cos(from.lat * rad) * Math.sin(to.lat * rad) -
    Math.sin(from.lat * rad) * Math.cos(to.lat * rad) * Math.cos((to.lon - from.lon) * rad);
  const deg = (Math.atan2(y, x) / rad + 360) % 360;
  return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8];
}

/** Saffir-Simpson from sustained wind in mph; below hurricane strength, the NHC class. */
function category(mph, cls) {
  if (mph >= 157) return 5;
  if (mph >= 130) return 4;
  if (mph >= 111) return 3;
  if (mph >= 96) return 2;
  if (mph >= 74) return 1;
  return 0;
}

function describeStrength(mph) {
  const c = category(mph);
  if (c) return 'Category ' + c + ' hurricane';
  if (mph >= 39) return 'Tropical storm strength';
  return 'Tropical depression strength';
}

/**
 * Forecast points from the TRACK kmz. Each point's description carries its
 * valid time and wind, as text in a small HTML table: parsed out, not guessed.
 */
function parseTrack(kml) {
  const points = [];
  for (const pm of kml.match(/<Placemark>[\s\S]*?<\/Placemark>/g) || []) {
    if (!/<Point>/.test(pm)) continue;
    const c = parseCoords((pm.match(/<coordinates>([^<]*)/) || [])[1] || '')[0];
    if (!c) continue;
    const valid = (pm.match(/Valid at:\s*([^<]+?)\s*<\/td>/) || [])[1] || null;
    const mph = parseInt((pm.match(/Maximum Wind:[^(]*\((\d+)\s*mph\)/) || [])[1], 10);
    const hr = (pm.match(/(\d+)\s*hr Forecast/) || [])[1];
    // "6:00 PM GMT September 28, 2026" -> epoch ms. GMT is stated in the text.
    const at = valid ? Date.parse(valid.replace(/\s*GMT\s*/, ' ') + ' GMT') : NaN;
    points.push({ lat: c.lat, lon: c.lon, at: Number.isFinite(at) ? at : null,
      hours: hr ? Number(hr) : 0, mph: Number.isFinite(mph) ? mph : null });
  }
  return points;
}

function parseCone(kml) {
  const rings = [];
  for (const poly of kml.match(/<Polygon>[\s\S]*?<\/Polygon>/g) || []) {
    const outer = (poly.match(/<outerBoundaryIs>[\s\S]*?<coordinates>([^<]*)/) || [])[1];
    if (outer) rings.push(parseCoords(outer));
  }
  return rings;
}

// ------------------------------------------------------------------ one storm

async function analyse(s) {
  const basin = String(s.id || '').slice(0, 2).toLowerCase();
  const pos = { lat: s.latitudeNumeric, lon: s.longitudeNumeric };
  const mph = Math.round(Number(s.intensity) * 1.15078);   // NHC gives knots
  const storm = {
    id: s.id,
    name: s.name,
    basin,
    basinName: BASINS[basin] || basin.toUpperCase(),
    classification: s.classification,
    className: CLASSES[s.classification] || s.classification,
    mph,
    category: category(mph),
    pressure: Number(s.pressure) || null,
    lat: pos.lat,
    lon: pos.lon,
    movingTo: Number.isFinite(s.movementDir) ? ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(s.movementDir / 22.5) % 16] : null,
    movingMph: Number.isFinite(s.movementSpeed) ? Math.round(s.movementSpeed * 1.15078) : null,
    updated: s.lastUpdate || null,
    advisory: s.publicAdvisory && s.publicAdvisory.advNum || null,
    advisoryUrl: s.publicAdvisory && s.publicAdvisory.url || null,
    milesAway: Math.round(miles(HOME, pos)),
    direction: bearing(HOME, pos),
    inCone: false,
    closest: null,
    threat: null,
    trackError: null,
  };

  // Only the Atlantic can reach Miami; the rest are listed, not analysed.
  if (basin !== 'al') return storm;
  try {
    const [trackKml, coneKml] = await Promise.all([
      s.forecastTrack && s.forecastTrack.kmzFile ? fetchBuf(s.forecastTrack.kmzFile).then(unzipKml) : null,
      s.trackCone && s.trackCone.kmzFile ? fetchBuf(s.trackCone.kmzFile).then(unzipKml) : null,
    ]);
    const track = trackKml ? parseTrack(trackKml) : [];
    const cone = coneKml ? parseCone(coneKml) : [];
    storm.inCone = cone.some((ring) => inside(HOME, ring));
    let best = null;
    for (const p of track) {
      const d = miles(HOME, p);
      if (!best || d < best.miles) best = { miles: Math.round(d), at: p.at, hours: p.hours, mph: p.mph };
    }
    storm.closest = best;
    storm.track = track.map((p) => ({ lat: p.lat, lon: p.lon, at: p.at, mph: p.mph }));
    if (storm.inCone) storm.threat = 'cone';
    else if (best && best.miles <= NEAR_MILES) storm.threat = 'near';
  } catch (e) {
    storm.trackError = String((e && e.message) || e);
  }
  return storm;
}

// ------------------------------------------------------------------ refresh

async function refresh() {
  if (cache.fetching) return cache.fetching;
  cache.fetching = (async () => {
    try {
      const cur = JSON.parse((await fetchBuf(CURRENT_URL)).toString('utf8'));
      const storms = await Promise.all((cur.activeStorms || []).map(analyse));
      cache.data = { storms };
      cache.at = Date.now();
      cache.error = null;
    } catch (e) {
      cache.error = String((e && e.message) || e);
    } finally {
      cache.fetching = null;
    }
  })();
  return cache.fetching;
}

function schedule() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(async () => { await refresh(); schedule(); }, cache.error ? RETRY_MS : REFRESH_MS);
  if (timer.unref) timer.unref();
}

function start() { refresh().then(schedule); }
function stop() { if (timer) { clearTimeout(timer); timer = null; } }

const TROPICAL_ALERT = /hurricane|tropical storm|storm surge|typhoon/i;

/**
 * The whole picture, with `threat` summarising it for the slideshow:
 *   null when nothing is coming, otherwise { level, title, detail }.
 */
async function get() {
  if (!cache.data && !cache.fetching) await refresh();
  else if (cache.fetching && !cache.data) await cache.fetching;

  const storms = (cache.data && cache.data.storms) || [];
  const w = await weather.get().catch(() => null);
  const alerts = ((w && w.data && w.data.alerts) || []).filter((a) => TROPICAL_ALERT.test(a.event || ''));

  // Strongest signal first, and among storms, the closest approach first.
  const threatening = storms.filter((s) => s.threat)
    .sort((a, b) => (a.threat === b.threat ? 0 : a.threat === 'cone' ? -1 : 1) ||
      ((a.closest && a.closest.miles) - (b.closest && b.closest.miles)));

  let threat = null;
  if (alerts.length) {
    const a = alerts[0];
    threat = { level: 'warning', title: a.event, detail: a.headline || '', storm: threatening[0] ? threatening[0].name : null };
  } else if (threatening.length) {
    const s = threatening[0];
    threat = {
      level: s.threat,
      title: s.className + ' ' + s.name,
      detail: (s.threat === 'cone' ? 'Miami is inside the forecast cone' : 'Forecast to pass within ' + s.closest.miles + ' miles') +
        (s.closest && s.closest.at ? ' · closest ' + new Date(s.closest.at).toLocaleString('en-US', {
          weekday: 'short', hour: 'numeric', timeZone: 'America/New_York' }) : ''),
      storm: s.name,
    };
  }

  return {
    ok: !!cache.data,
    home: HOME,
    storms,
    alerts,
    threat,
    fetchedAt: cache.at || null,
    error: cache.error,
  };
}

module.exports = {
  start, stop, get, refresh,
  _parseTrack: parseTrack, _parseCone: parseCone, _inside: inside, _miles: miles, _category: category,
  _describeStrength: describeStrength,
};
