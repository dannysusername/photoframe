'use strict';
/**
 * The EXIF reader.
 *
 * It started as two tags - orientation and the date - because that was all a
 * slideshow needed. It reads everything now, for one reason: a photo from a
 * phone knows where it was taken and a photo from a camera does not, and the
 * frame cannot show "the right date and the most accurate place" for both
 * unless it reads what each of them actually recorded.
 *
 * The shape of the answer is fixed. `extract()` always returns the same keys in
 * the same order, null where the file said nothing, so every photo in the
 * library has the same fields whether it came from an iPhone, a Canon or a
 * screenshot - a JSON export of two photos from different cameras diffs
 * cleanly, and nothing downstream has to test whether a key exists.
 *
 * sharp hands us the raw EXIF blob; this walks the TIFF structure inside it.
 * The alternative is a dependency that parses the same bytes: the frame is a
 * long-lived appliance with no update channel, and 200 lines it owns beat a
 * package it cannot patch.
 *
 * MakerNote (0x927c) is deliberately never parsed. It is a vendor-private blob
 * - 22KB of it in the Canon files here - with no reliable structure, and
 * nothing in it is worth the parser it would take.
 */

const TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

const TAG_EXIF_IFD = 0x8769;
const TAG_GPS_IFD = 0x8825;
const TAG_INTEROP_IFD = 0xa005;
const TAG_MAKERNOTE = 0x927c;

/**
 * Every field `extract()` can produce, in the order they are emitted.
 *
 * This list IS the contract: adding a field here adds it, as null, to every
 * photo already in the library the next time it is read.
 */
const FIELDS = [
  // What took the picture
  'make', 'model', 'software', 'lens_make', 'lens_model', 'body_serial', 'lens_serial', 'owner',
  // What the file says about itself
  'orientation', 'exif_width', 'exif_height', 'color_space',
  // When
  'date_original', 'date_digitized', 'date_modified',
  'offset_original', 'offset_digitized', 'offset_modified', 'subsec_original',
  // Where
  'gps_lat', 'gps_lon', 'gps_altitude', 'gps_accuracy_m', 'gps_direction', 'gps_speed_kmh',
  'gps_datestamp', 'gps_utc', 'gps_satellites', 'gps_map_datum',
  // How
  'iso', 'exposure_time', 'f_number', 'focal_length', 'focal_length_35mm',
  'exposure_program', 'exposure_mode', 'exposure_bias', 'metering_mode', 'flash',
  'white_balance', 'light_source', 'scene_capture_type', 'digital_zoom',
  // Who says so
  'artist', 'copyright', 'description', 'user_comment',
];

/** A record with every field present and empty. */
function blank() {
  const out = {};
  for (const k of FIELDS) out[k] = null;
  return out;
}

/**
 * Walk the TIFF block and return the raw tag values, keyed by tag number, one
 * map per IFD (the main one, and GPS which has its own numbering).
 */
function readTiff(buf) {
  const out = { tags: {}, gps: {}, ok: false };
  if (!buf || buf.length < 8) return out;

  // sharp's buffer usually still carries the "Exif\0\0" APP1 header.
  let base = 0;
  if (buf.length > 6 && buf.slice(0, 4).toString('latin1') === 'Exif') base = 6;
  const t = buf.slice(base);
  if (t.length < 8) return out;

  const bom = t.slice(0, 2).toString('latin1');
  if (bom !== 'II' && bom !== 'MM') return out;
  const le = bom === 'II';
  const u16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  const i32 = (o) => (le ? t.readInt32LE(o) : t.readInt32BE(o));
  if (u16(2) !== 42) return out;

  /** One tag's value. Rationals become numbers; UNDEF is left to the caller. */
  function value(type, count, entryOff) {
    const unit = TYPE_SIZES[type] || 0;
    if (!unit) return null;
    const size = unit * count;
    // Values of four bytes or fewer live in the entry itself.
    const at = size <= 4 ? entryOff : u32(entryOff);
    if (at < 0 || at + size > t.length) return null;

    if (type === 2) {
      return t.slice(at, at + size).toString('latin1').replace(/\0[\s\S]*$/, '').trim() || null;
    }
    if (type === 7) return { undef: t.slice(at, at + Math.min(size, 256)) };

    // A tag with thousands of values is a lens table or a colour profile, not
    // something with a place in a photo record.
    const take = Math.min(count, 64);
    const vals = [];
    for (let i = 0; i < take; i++) {
      const p = at + i * unit;
      switch (type) {
        case 1: case 6: vals.push(t[p]); break;
        case 3: vals.push(u16(p)); break;
        case 8: vals.push(le ? t.readInt16LE(p) : t.readInt16BE(p)); break;
        case 4: vals.push(u32(p)); break;
        case 9: vals.push(i32(p)); break;
        case 5: { const d = u32(p + 4); vals.push(d ? u32(p) / d : null); break; }
        case 10: { const d = i32(p + 4); vals.push(d ? i32(p) / d : null); break; }
        case 11: vals.push(le ? t.readFloatLE(p) : t.readFloatBE(p)); break;
        case 12: vals.push(le ? t.readDoubleLE(p) : t.readDoubleBE(p)); break;
        default: return null;
      }
    }
    return count === 1 ? vals[0] : vals;
  }

  // A malformed file can point one IFD at another in a loop; `seen` and the
  // depth limit make that terminate instead of hanging the ingest.
  const seen = new Set();
  function ifd(offset, into, depth) {
    if (depth > 4 || offset <= 0 || offset + 2 > t.length || seen.has(offset)) return;
    seen.add(offset);
    const count = u16(offset);
    if (count > 4096) return;
    for (let i = 0; i < count; i++) {
      const e = offset + 2 + i * 12;
      if (e + 12 > t.length) return;
      const tag = u16(e);
      const type = u16(e + 2);
      const num = u32(e + 4);
      if (num > 1e6) continue;
      if (tag === TAG_EXIF_IFD || tag === TAG_INTEROP_IFD) { ifd(u32(e + 8), into, depth + 1); continue; }
      if (tag === TAG_GPS_IFD) { ifd(u32(e + 8), out.gps, depth + 1); continue; }
      if (tag === TAG_MAKERNOTE) continue;
      const v = value(type, num, e + 8);
      if (v !== null && v !== undefined && into[tag] === undefined) into[tag] = v;
    }
  }

  try {
    ifd(u32(4), out.tags, 0);
    out.ok = true;
  } catch {
    // A truncated blob yields whatever was read before it ran out, which is
    // usually the dates: better than discarding the lot.
  }
  return out;
}

/** 'YYYY:MM:DD HH:MM:SS' as EXIF writes it -> 'YYYY-MM-DD HH:MM:SS'. */
function exifDate(v) {
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(v || ''));
  if (!m) return null;
  const year = parseInt(m[1], 10);
  // 0000:00:00 is what a camera with no clock set writes.
  if (year < 1900 || year > 2200) return null;
  const mo = +m[2]; const d = +m[3]; const h = +m[4]; const mi = +m[5]; const s = +m[6];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return null;
  return m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] + ':' + m[6];
}

/** '+02:00', as the offset tags spell it, or null for anything else. */
function offset(v) {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(String(v || '').trim());
  if (!m) return null;
  if (+m[2] > 14 || +m[3] > 59) return null;
  return m[1] + m[2] + ':' + m[3];
}

/** Degrees/minutes/seconds triples to a signed decimal degree. */
function degrees(triple, ref, max) {
  if (!Array.isArray(triple) || triple.length < 3) return null;
  const [d, m, s] = triple;
  if (![d, m, s].every((x) => typeof x === 'number' && isFinite(x))) return null;
  let deg = d + m / 60 + s / 3600;
  const r = String(ref || '').trim().toUpperCase();
  if (r === 'S' || r === 'W') deg = -deg;
  if (!isFinite(deg) || Math.abs(deg) > max) return null;
  // 7 decimals is ~1cm: more than the value has, and enough that a round trip
  // through the database changes nothing.
  return Math.round(deg * 1e7) / 1e7;
}

function num(v) {
  return typeof v === 'number' && isFinite(v) ? v : null;
}

/** An EXIF UserComment: an 8-byte character-set header, then the text. */
function userComment(v) {
  if (!v || !v.undef) return null;
  const b = v.undef;
  if (b.length <= 8) return null;
  const enc = b.slice(0, 8).toString('latin1').replace(/\0/g, '').trim().toUpperCase();
  let text;
  if (enc === 'UNICODE') text = b.slice(8).toString('utf16le');
  else text = b.slice(8).toString('latin1');
  text = text.replace(/\0+$/, '').trim();
  return text || null;
}

/**
 * The canonical record for one EXIF blob. Always every field, null where the
 * file is silent.
 */
function extract(buf) {
  const out = blank();
  const { tags: x, gps: g } = readTiff(buf);

  out.make = x[0x010f] || null;
  out.model = x[0x0110] || null;
  out.software = x[0x0131] || null;
  out.lens_make = x[0xa433] || null;
  out.lens_model = x[0xa434] || null;
  out.body_serial = x[0xa431] || null;
  out.lens_serial = x[0xa435] || null;
  out.owner = x[0xa430] || null;

  const o = x[0x0112];
  out.orientation = (typeof o === 'number' && o >= 1 && o <= 8) ? o : null;
  out.exif_width = num(x[0xa002]);
  out.exif_height = num(x[0xa003]);
  out.color_space = num(x[0xa001]);

  out.date_original = exifDate(x[0x9003]);
  out.date_digitized = exifDate(x[0x9004]);
  out.date_modified = exifDate(x[0x0132]);
  out.offset_original = offset(x[0x9011]);
  out.offset_digitized = offset(x[0x9012]);
  out.offset_modified = offset(x[0x9010]);
  out.subsec_original = x[0x9291] ? String(x[0x9291]) : null;

  const lat = degrees(g[0x0002], g[0x0001], 90);
  const lon = degrees(g[0x0004], g[0x0003], 180);
  // A camera with no fix writes 0,0 - the Gulf of Guinea. Treated as no fix.
  if (lat !== null && lon !== null && !(lat === 0 && lon === 0)) {
    out.gps_lat = lat;
    out.gps_lon = lon;
  }
  const alt = num(g[0x0006]);
  if (alt !== null && Math.abs(alt) < 100000) out.gps_altitude = g[0x0005] === 1 ? -alt : alt;
  out.gps_accuracy_m = num(g[0x001f]);
  out.gps_direction = num(g[0x0011]);
  const speed = num(g[0x000d]);
  if (speed !== null) {
    const ref = String(g[0x000c] || 'K').trim().toUpperCase();
    out.gps_speed_kmh = Math.round((ref === 'M' ? speed * 1.609344 : ref === 'N' ? speed * 1.852 : speed) * 100) / 100;
  }
  out.gps_satellites = g[0x0008] ? String(g[0x0008]) : null;
  out.gps_map_datum = g[0x0012] ? String(g[0x0012]) : null;

  // GPSDateStamp + GPSTimeStamp are UTC, straight off the satellites: the one
  // clock in the file that cannot be wrong. Kept apart from the camera's own
  // dates precisely so the two can be compared.
  const stamp = String(g[0x001d] || '').trim();
  out.gps_datestamp = /^\d{4}:\d{2}:\d{2}$/.test(stamp) ? stamp.replace(/:/g, '-') : null;
  const time = g[0x0007];
  if (out.gps_datestamp && Array.isArray(time) && time.length >= 3 &&
      time.every((v) => typeof v === 'number' && isFinite(v))) {
    const p = (n2) => String(Math.floor(n2)).padStart(2, '0');
    if (time[0] < 24 && time[1] < 60 && time[2] < 61) {
      out.gps_utc = out.gps_datestamp + ' ' + p(time[0]) + ':' + p(time[1]) + ':' + p(time[2]);
    }
  }

  out.iso = num(x[0x8827]);
  out.exposure_time = num(x[0x829a]);
  out.f_number = num(x[0x829d]);
  out.focal_length = num(x[0x920a]);
  out.focal_length_35mm = num(x[0xa405]);
  out.exposure_program = num(x[0x8822]);
  out.exposure_mode = num(x[0xa402]);
  out.exposure_bias = num(x[0x9204]);
  out.metering_mode = num(x[0x9207]);
  out.flash = num(x[0x9209]);
  out.white_balance = num(x[0xa403]);
  out.light_source = num(x[0x9208]);
  out.scene_capture_type = num(x[0xa406]);
  out.digital_zoom = num(x[0xa404]);

  out.artist = x[0x013b] || null;
  out.copyright = x[0x8298] || null;
  out.description = x[0x010e] || null;
  out.user_comment = userComment(x[0x9286]);

  return out;
}

/**
 * The two fields the ingest pipeline has always asked for, on top of the full
 * read. DateTimeOriginal is the date the shutter opened; the other two are
 * fallbacks for files that have been through an editor that dropped it.
 */
function parse(buf) {
  const r = extract(buf);
  return {
    orientation: r.orientation,
    takenAt: r.date_original || r.date_digitized || r.date_modified || null,
    record: r,
  };
}

module.exports = { parse, extract, blank, FIELDS, exifDate, offset, degrees };
