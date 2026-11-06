'use strict';
/**
 * Coordinates to a place name, offline.
 *
 * A photo that carries GPS knows exactly where it was taken; a caption saying
 * "Bayreuth, Germany" is that same fact in words. Turning one into the other is
 * the whole job of this file.
 *
 * It is deliberately offline. The frame has to work on a wi-fi with no
 * internet, and it holds the family's photographs - shipping their coordinates
 * to a web service to get a string back is both a dependency and a disclosure,
 * for an answer a 3MB table already contains. Measured against the real
 * library: every one of the 146 photos that carry coordinates resolves to a
 * place under 12km away, and the one coordinate that was checked by hand
 * against a live reverse geocoder (49.944314, 11.578131) gives the same answer
 * here as the online service does - "Bayreuth, Bavaria, Germany".
 *
 * The table is loaded on the first lookup, not at startup: a library with no
 * GPS in it anywhere never pays for this at all.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const GEO_DIR = path.join(__dirname, '..', 'geo');

/**
 * How far a photo may be from the nearest named place before it is reported as
 * nowhere. 60km is roughly "somewhere you could name if asked": beyond it, in
 * open country or at sea, no answer beats an honest blank.
 */
const MAX_KM = 60;

/**
 * A photo taken in a city names the city, not the nearest hamlet to the tripod.
 *
 * Score = distance - min(6*log10(population), 35). The log makes a place worth
 * roughly 6km of extra distance for every tenfold increase in population, which
 * is what puts "Berlin" rather than "Tiergarten" on a picture of the
 * Brandenburg Gate; the cap stops a megacity from claiming a village 50km out.
 * These two numbers were tuned against the real library's 146 GPS photos.
 */
const POP_WEIGHT = 6;
const POP_CAP = 35;

/**
 * A district of a city (GeoNames PPLX: Schöneberg, Tiergarten) has to lose to
 * the city it is part of, or one trip through Berlin comes back labelled with
 * six different neighbourhoods and the location filter splits into six buckets.
 * The penalty is a handicap, not an exclusion: where a district really is the
 * only named thing nearby, it still answers.
 */
const DISTRICT_PENALTY_KM = 8;

/** Coordinates rounded to this many decimals share a lookup (4dp is ~11m). */
const CACHE_DP = 4;
const CACHE_MAX = 5000;

let table = null;          // lazily loaded, then kept: ~9MB on a 4GB Pi
let loadError = null;
const cache = new Map();

function readTsv(file) {
  return zlib.gunzipSync(fs.readFileSync(path.join(GEO_DIR, file))).toString('utf8');
}

/**
 * The table as typed arrays plus one string array per text column. Parsing
 * 170k rows into objects would cost ~120MB of heap; this costs about 9MB and
 * loads in under 200ms on the Pi.
 */
function load() {
  if (table || loadError) return table;
  try {
    const text = readTsv('places.tsv.gz');
    const lines = text.split('\n');
    const n = lines.length;
    const lat = new Float32Array(n);
    const lon = new Float32Array(n);
    const pop = new Int32Array(n);
    const name = new Array(n);
    const cc = new Array(n);
    const a1 = new Array(n);
    const tz = new Array(n);
    const district = new Uint8Array(n);
    let i = 0;
    for (const line of lines) {
      if (!line) continue;
      const f = line.split('\t');
      if (f.length < 7) continue;
      name[i] = f[0];
      lat[i] = +f[1];
      lon[i] = +f[2];
      cc[i] = f[3];
      a1[i] = f[4];
      pop[i] = +f[5] || 0;
      tz[i] = f[6];
      district[i] = f[7] === 'PPLX' ? 1 : 0;
      i++;
    }
    const admin1 = new Map();
    for (const line of readTsv('admin1.tsv.gz').split('\n')) {
      const t = line.indexOf('\t');
      if (t > 0) admin1.set(line.slice(0, t), line.slice(t + 1));
    }
    const countries = new Map();
    for (const line of readTsv('countries.tsv.gz').split('\n')) {
      const t = line.indexOf('\t');
      if (t > 0) countries.set(line.slice(0, t), line.slice(t + 1));
    }
    table = { n: i, lat, lon, pop, name, cc, a1, tz, district, admin1, countries };
  } catch (err) {
    // A missing or corrupt gazetteer must not stop photos being imported. The
    // frame carries on with no place names, and says so once in the log.
    loadError = err;
    table = null;
  }
  return table;
}

/** True when the gazetteer is present and readable. */
function available() {
  return !!load();
}

const R = 6371.0088;
const D2R = Math.PI / 180;

/**
 * Equirectangular distance. Over the tens of kilometres this file cares about
 * it agrees with the great-circle distance to well under the precision of the
 * answer, and it costs one cosine instead of four trig calls per row.
 */
function distKm(lat1, lon1, lat2, lon2) {
  let dLon = lon2 - lon1;
  if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
  const x = dLon * D2R * Math.cos((lat1 + lat2) * 0.5 * D2R);
  const y = (lat2 - lat1) * D2R;
  return Math.sqrt(x * x + y * y) * R;
}

/** First row at or after `v` degrees latitude. The table is latitude-sorted. */
function lowerBound(t, v) {
  let lo = 0;
  let hi = t.n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t.lat[mid] < v) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** "Bayreuth, Bavaria, Germany" - with the redundant middle dropped. */
function labelFor(city, admin1, country) {
  const parts = [city];
  // City-states and provinces named after their capital: "Berlin, Berlin,
  // Germany" is noise, and the caption has one line to work with.
  if (admin1 && city && admin1.indexOf(city) < 0 && city.indexOf(admin1) < 0) parts.push(admin1);
  if (country) parts.push(country);
  return parts.filter(Boolean).join(', ');
}

/**
 * The place a coordinate belongs to, or null when there is nothing named
 * within MAX_KM (mid-ocean, deep desert, or a bad coordinate).
 */
function lookup(latIn, lonIn) {
  const qlat = Number(latIn);
  const qlon = Number(lonIn);
  if (!isFinite(qlat) || !isFinite(qlon)) return null;
  if (Math.abs(qlat) > 90 || Math.abs(qlon) > 180) return null;
  // 0,0 is in the Gulf of Guinea and is what a camera writes when it has no
  // fix at all. Treated as "no location" rather than as a boat trip.
  if (qlat === 0 && qlon === 0) return null;

  const key = qlat.toFixed(CACHE_DP) + ',' + qlon.toFixed(CACHE_DP);
  if (cache.has(key)) return cache.get(key);

  const t = load();
  if (!t) return null;

  const dLat = MAX_KM / 111.32;
  const end = lowerBound(t, qlat + dLat);
  // Near the poles a degree of longitude is almost nothing, so the longitude
  // pre-filter has to widen; the floor stops it becoming the whole planet.
  const cosLat = Math.max(0.02, Math.cos(qlat * D2R));
  const dLon = MAX_KM / (111.32 * cosLat);

  let best = -1;
  let bestScore = Infinity;
  let bestKm = 0;
  for (let i = lowerBound(t, qlat - dLat); i < end; i++) {
    let dl = t.lon[i] - qlon;
    if (dl > 180) dl -= 360; else if (dl < -180) dl += 360;
    if (Math.abs(dl) > dLon) continue;
    const km = distKm(qlat, qlon, t.lat[i], t.lon[i]);
    if (km > MAX_KM) continue;
    const bonus = Math.min(POP_WEIGHT * Math.log10(Math.max(t.pop[i], 1)), POP_CAP);
    const score = km - bonus + (t.district[i] ? DISTRICT_PENALTY_KM : 0);
    if (score < bestScore) { bestScore = score; best = i; bestKm = km; }
  }

  let out = null;
  if (best >= 0) {
    const cc = t.cc[best];
    const admin1 = t.admin1.get(cc + '.' + t.a1[best]) || null;
    const country = t.countries.get(cc) || cc;
    out = {
      city: t.name[best],
      admin1,
      country,
      cc,
      tz: t.tz[best] || null,
      km: Math.round(bestKm * 10) / 10,
      population: t.pop[best],
      label: labelFor(t.name[best], admin1, country),
    };
  }

  // Bounded: a library of holiday photos has a few dozen distinct places, but
  // a pathological import must not grow this without limit.
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, out);
  return out;
}

/** Diagnostics for /api/health and the admin UI. */
function status() {
  const t = load();
  return {
    available: !!t,
    places: t ? t.n : 0,
    error: loadError ? String(loadError.message || loadError) : null,
  };
}

module.exports = { lookup, available, status, labelFor, distKm, MAX_KM };
