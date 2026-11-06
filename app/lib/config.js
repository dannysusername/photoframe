'use strict';
const path = require('path');
const os = require('os');

// PHOTOFRAME_ROOT is the data root. Defaults to ../.. of app/ so that a repo
// checkout at /home/dannibar/photoframe/app resolves to /home/dannibar/photoframe.
const ROOT = process.env.PHOTOFRAME_ROOT
  ? path.resolve(process.env.PHOTOFRAME_ROOT)
  : path.resolve(__dirname, '..', '..');

const DATA = path.join(ROOT, 'data');

module.exports = {
  ROOT,
  DATA,
  ORIGINALS: path.join(DATA, 'originals'),
  DERIVED: path.join(DATA, 'derived'),
  THUMBS: path.join(DATA, 'thumbs'),
  STAGING: path.join(DATA, 'staging'),
  DB_PATH: path.join(DATA, 'photoframe.db'),
  LOGS: path.join(ROOT, 'logs'),

  PORT: parseInt(process.env.PHOTOFRAME_PORT || '80', 10),
  HOST: process.env.PHOTOFRAME_HOST || '0.0.0.0',

  // Derivative geometry. The slideshow is served ONLY these, never originals.
  DERIVED_W: 1920,
  DERIVED_H: 1080,
  DERIVED_QUALITY: 82,
  THUMB_W: 400,
  THUMB_H: 400,
  THUMB_QUALITY: 70,

  // Hard ceiling on a single uploaded file. A Pi 4 has 4GB; anything above this
  // is either a video, a mistake, or an image no frame needs.
  MAX_UPLOAD_BYTES: 150 * 1024 * 1024,
  // Guard against decompression bombs: refuse images whose pixel count is absurd.
  MAX_PIXELS: 300 * 1000 * 1000,

  // Name of the systemd unit that owns the on-screen Chromium kiosk.
  KIOSK_UNIT: process.env.PHOTOFRAME_KIOSK_UNIT || 'photoframe-kiosk.service',

  IS_PI: os.arch() === 'arm64' || os.arch() === 'arm',
};
