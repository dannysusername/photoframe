'use strict';
/**
 * Content-based file classification.
 *
 * Nothing here trusts the filename or the browser-supplied MIME type. A .mov
 * renamed to .jpg is video because its bytes say so, and it is rejected.
 */
const fs = require('fs');

const VIDEO_EXTENSIONS = new Set([
  'mp4', 'mov', 'm4v', 'avi', 'mkv', 'webm', '3gp', '3g2', 'hevc', 'mpg', 'mpeg',
  'wmv', 'flv', 'mts', 'm2ts', 'ts', 'vob', 'ogv', 'asf', 'rm', 'rmvb', 'divx', 'qt',
]);

// ISO base media file format brands that mean "still image"
const HEIF_IMAGE_BRANDS = new Set([
  'heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs',
  'mif1', 'msf1', 'avif', 'avis', 'mia1', 'miaf',
]);
// ...and brands that mean "video container"
const ISOBMFF_VIDEO_BRANDS = new Set([
  'isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'mp4v', 'mp71',
  'avc1', 'dash', 'mmp4', 'm4v ', 'm4a ', 'm4b ', 'm4p ', 'qt  ', 'MSNV',
  '3gp4', '3gp5', '3gp6', '3gp7', '3ge6', '3ge7', '3gg6', '3g2a', '3g2b',
  'f4v ', 'M4VH', 'M4VP', 'crx ', 'CAEP',
]);

function ascii(buf, start, len) {
  return buf.slice(start, start + len).toString('latin1');
}

function startsWithBytes(buf, bytes) {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) if (buf[i] !== bytes[i]) return false;
  return true;
}

const SIG_PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const SIG_TIFF_LE = [0x49, 0x49, 0x2a, 0x00];
const SIG_TIFF_BE = [0x4d, 0x4d, 0x00, 0x2a];
const SIG_MATROSKA = [0x1a, 0x45, 0xdf, 0xa3];
const SIG_ASF = [0x30, 0x26, 0xb2, 0x75];
const SIG_PSD = [0x38, 0x42, 0x50, 0x53];

/**
 * Classify a buffer of leading file bytes.
 * @returns {{kind:'image'|'video'|'unknown', format:string|null, detail?:string}}
 */
function sniff(buf) {
  if (!buf || buf.length === 0) return { kind: 'unknown', format: null, detail: 'empty file' };

  // --- still image signatures -------------------------------------------
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { kind: 'image', format: 'jpeg' };
  }
  if (startsWithBytes(buf, SIG_PNG)) return { kind: 'image', format: 'png' };
  if (buf.length >= 6 && (ascii(buf, 0, 6) === 'GIF87a' || ascii(buf, 0, 6) === 'GIF89a')) {
    return { kind: 'image', format: 'gif' };
  }
  if (buf.length >= 12 && ascii(buf, 0, 4) === 'RIFF') {
    const sub = ascii(buf, 8, 4);
    if (sub === 'WEBP') return { kind: 'image', format: 'webp' };
    if (sub === 'AVI ') return { kind: 'video', format: 'avi' };
    return { kind: 'unknown', format: null, detail: 'RIFF/' + sub.trim() };
  }
  if (startsWithBytes(buf, SIG_TIFF_LE) || startsWithBytes(buf, SIG_TIFF_BE)) {
    return { kind: 'image', format: 'tiff' };
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { kind: 'image', format: 'bmp' };
  }
  if (startsWithBytes(buf, SIG_PSD)) {
    return { kind: 'unknown', format: 'psd', detail: 'Photoshop document' };
  }

  // --- ISO base media (HEIC still vs MOV/MP4 video) ----------------------
  if (buf.length >= 12 && ascii(buf, 4, 4) === 'ftyp') {
    const brand = ascii(buf, 8, 4);
    const lbrand = brand.toLowerCase();
    if (HEIF_IMAGE_BRANDS.has(lbrand)) {
      return { kind: 'image', format: lbrand.startsWith('avi') ? 'avif' : 'heif' };
    }
    if (ISOBMFF_VIDEO_BRANDS.has(lbrand) || lbrand.startsWith('3g')) {
      return { kind: 'video', format: lbrand.trim() || 'isobmff' };
    }
    // Unknown major brand: scan the compatible-brands list before deciding.
    const compat = [];
    for (let i = 16; i + 4 <= Math.min(buf.length, 64); i += 4) compat.push(ascii(buf, i, 4).toLowerCase());
    if (compat.some((b) => HEIF_IMAGE_BRANDS.has(b))) return { kind: 'image', format: 'heif' };
    if (compat.some((b) => ISOBMFF_VIDEO_BRANDS.has(b) || b.startsWith('3g'))) {
      return { kind: 'video', format: 'isobmff' };
    }
    // An ISO-BMFF container we cannot positively identify as a still image is
    // treated as video: the safe answer for a photo frame is "not a photo".
    return { kind: 'video', format: 'isobmff', detail: 'unrecognised ftyp brand "' + brand + '"' };
  }

  // --- other video containers --------------------------------------------
  if (startsWithBytes(buf, SIG_MATROSKA)) return { kind: 'video', format: 'matroska' };
  if (buf.length >= 3 && ascii(buf, 0, 3) === 'FLV') return { kind: 'video', format: 'flv' };
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 &&
      (buf[3] === 0xba || buf[3] === 0xb3)) {
    return { kind: 'video', format: 'mpeg' };
  }
  if (startsWithBytes(buf, SIG_ASF)) return { kind: 'video', format: 'asf' };
  if (buf.length >= 4 && ascii(buf, 0, 4) === 'OggS') {
    return { kind: 'unknown', format: 'ogg', detail: 'Ogg container' };
  }

  return { kind: 'unknown', format: null, detail: 'unrecognised file signature' };
}

function sniffFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(64);
    const n = fs.readSync(fd, buf, 0, 64, 0);
    return sniff(buf.slice(0, n));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function extOf(name) {
  const m = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : '';
}

function hasVideoExtension(name) {
  return VIDEO_EXTENSIONS.has(extOf(name));
}

module.exports = { sniff, sniffFile, hasVideoExtension, extOf, VIDEO_EXTENSIONS };
