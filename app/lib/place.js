'use strict';
/**
 * What a photo's EXIF says about where and when, turned into the fields the
 * library stores.
 *
 * Two separate jobs meet here because they answer the same question from the
 * same three tags:
 *
 *   Where - the coordinates, resolved to a name by the offline gazetteer.
 *
 *   When  - GPSDateStamp and GPSTimeStamp are UTC off the satellites, and the
 *           coordinates say which timezone that UTC belongs in. Together they
 *           give the wall-clock time at the place the picture was taken,
 *           independently of the camera's own clock. That is the one date in a
 *           file that a camera left on the wrong timezone cannot spoil - which
 *           is not hypothetical here: the 640 Canon photos in this library are
 *           stamped -05:00 for a trip through Germany.
 */
const geocode = require('./geocode');

/** A camera clock out by more than this is wrong, not just imprecise. */
const DRIFT_MINUTES = 10;

/**
 * 'YYYY-MM-DD HH:MM:SS' UTC -> the same instant as wall-clock time in `tz`.
 *
 * Node carries the full IANA timezone database (checked on the frame itself),
 * so this handles summer time and historical offsets without a dependency and
 * without the app ever having to know what "+02:00" means in August.
 */
function localTimeAt(utcSql, tz) {
  if (!utcSql || !tz) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(String(utcSql));
  if (!m) return null;
  const at = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (!isFinite(at)) return null;
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(at));
  } catch {
    // An unknown timezone name: no answer beats a wrong one.
    return null;
  }
  const v = {};
  for (const p of parts) v[p.type] = p.value;
  if (!v.year || !v.month || !v.day) return null;
  // Some ICU versions render midnight as hour 24.
  const hour = v.hour === '24' ? '00' : v.hour;
  return v.year + '-' + v.month + '-' + v.day + ' ' + hour + ':' + v.minute + ':' + v.second;
}

/** Minutes between two 'YYYY-MM-DD HH:MM:SS' wall-clock strings, or null. */
function minutesBetween(a, b) {
  const parse = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(String(s || ''));
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
  };
  const x = parse(a);
  const y = parse(b);
  if (x === null || y === null) return null;
  return Math.round((x - y) / 60000);
}

/**
 * The place and GPS-derived time columns for one EXIF record.
 *
 * Always returns every key, so a photo whose file has no GPS at all clears any
 * stale values rather than leaving yesterday's answer behind.
 */
function resolve(record) {
  const out = {
    gps_lat: null, gps_lon: null,
    place_label: null, place_city: null, place_admin1: null,
    place_country: null, place_cc: null, place_tz: null, place_km: null,
    place_source: null, gps_time: null,
  };
  if (!record) return out;

  const lat = typeof record.gps_lat === 'number' ? record.gps_lat : null;
  const lon = typeof record.gps_lon === 'number' ? record.gps_lon : null;
  if (lat === null || lon === null) return out;

  out.gps_lat = lat;
  out.gps_lon = lon;

  const hit = geocode.lookup(lat, lon);
  if (hit) {
    out.place_label = hit.label;
    out.place_city = hit.city;
    out.place_admin1 = hit.admin1;
    out.place_country = hit.country;
    out.place_cc = hit.cc;
    out.place_tz = hit.tz;
    out.place_km = hit.km;
    out.place_source = 'gps';
    out.gps_time = localTimeAt(record.gps_utc, hit.tz);
  }
  return out;
}

/**
 * How far the camera's own clock is from the satellites', in minutes, and
 * whether that is far enough to call it wrong.
 *
 * Reported, never applied. A date correction is the user's to make - the
 * metadata round-trip and the photo panel both offer it in one tap - and a
 * frame that silently re-dated photographs on import would be a frame nobody
 * could trust with the ones it got right.
 */
function clockDrift(record, gpsTime) {
  if (!record || !gpsTime || !record.date_original) return null;
  const minutes = minutesBetween(record.date_original, gpsTime);
  if (minutes === null) return null;
  return { minutes, suspect: Math.abs(minutes) >= DRIFT_MINUTES };
}

module.exports = { resolve, localTimeAt, minutesBetween, clockDrift, DRIFT_MINUTES };
