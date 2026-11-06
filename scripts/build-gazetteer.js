#!/usr/bin/env node
'use strict';
/**
 * Rebuild the bundled offline gazetteer in app/geo/ from the GeoNames dumps.
 *
 *   node scripts/build-gazetteer.js <dir-with-geonames-dumps>
 *
 * The directory must hold cities1000.txt, admin1CodesASCII.txt and
 * countryInfo.txt, unzipped from https://download.geonames.org/export/dump/.
 * This is a development-time script: the frame ships the built files and never
 * downloads anything.
 *
 * Why cities1000 (every populated place over ~1000 people, plus every
 * administrative seat): the frame is looking up family holiday snaps, and the
 * village is the answer a person wants. Measured on the real library, every one
 * of the 146 photos that carry coordinates lands within 12km of a named place
 * at this tier. The 15000 tier is a fifth of the size and would answer
 * "Bayreuth" just as well, but would name a market town 30km away for a photo
 * taken in a Bavarian village.
 *
 * Rows are sorted by latitude so the reader can binary-search a latitude band
 * instead of scanning 170k rows per lookup.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const src = process.argv[2];
if (!src) {
  console.error('usage: node scripts/build-gazetteer.js <dir-with-geonames-dumps>');
  process.exit(2);
}
const OUT = path.join(__dirname, '..', 'app', 'geo');
fs.mkdirSync(OUT, { recursive: true });

function writeGz(name, text) {
  const gz = zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 9 });
  fs.writeFileSync(path.join(OUT, name), gz);
  return gz.length;
}

// --- places -------------------------------------------------------------
// GeoNames columns: 1 name, 4 lat, 5 lon, 8 country, 10 admin1, 14 population,
// 17 timezone. Coordinates keep 4 decimals (~11m), which is far finer than the
// question "which town is this" can use.
const rows = [];
for (const line of fs.readFileSync(path.join(src, 'cities1000.txt'), 'utf8').split('\n')) {
  if (!line) continue;
  const f = line.split('\t');
  if (f.length < 18) continue;
  const lat = Number(f[4]);
  const lon = Number(f[5]);
  if (!isFinite(lat) || !isFinite(lon)) continue;
  rows.push([f[1], lat.toFixed(4), lon.toFixed(4), f[8], f[10], parseInt(f[14], 10) || 0, f[17], f[7]]);
}
rows.sort((a, b) => Number(a[1]) - Number(b[1]));
const placesBytes = writeGz('places.tsv.gz', rows.map((r) => r.join('\t')).join('\n') + '\n');

// --- admin1 (state / province / Land names) ------------------------------
const admin1 = [];
for (const line of fs.readFileSync(path.join(src, 'admin1CodesASCII.txt'), 'utf8').split('\n')) {
  if (!line) continue;
  const f = line.split('\t');
  if (f.length < 2) continue;
  admin1.push(f[0] + '\t' + f[1]);
}
const admin1Bytes = writeGz('admin1.tsv.gz', admin1.join('\n') + '\n');

// --- countries -----------------------------------------------------------
const countries = [];
for (const line of fs.readFileSync(path.join(src, 'countryInfo.txt'), 'utf8').split('\n')) {
  if (!line || line[0] === '#') continue;
  const f = line.split('\t');
  if (f.length < 5) continue;
  countries.push(f[0] + '\t' + f[4]);
}
const countryBytes = writeGz('countries.tsv.gz', countries.join('\n') + '\n');

fs.writeFileSync(path.join(OUT, 'SOURCE.txt'),
  'Bundled offline gazetteer, built by scripts/build-gazetteer.js\n\n' +
  'Source:  https://download.geonames.org/export/dump/\n' +
  '         cities1000.txt, admin1CodesASCII.txt, countryInfo.txt\n' +
  'Licence: Creative Commons Attribution 4.0 (CC BY 4.0)\n' +
  '         https://creativecommons.org/licenses/by/4.0/\n\n' +
  'places.tsv.gz     name, lat, lon, country code, admin1 code, population,\n' +
  '                  timezone, GeoNames feature code\n' +
  '                  sorted by latitude so a lookup can binary-search a band\n' +
  'admin1.tsv.gz     "CC.code" -> state / province / Land name\n' +
  'countries.tsv.gz  country code -> country name\n\n' +
  'Built: ' + rows.length + ' places, ' + admin1.length + ' admin1 areas, ' +
  countries.length + ' countries.\n');

console.log('places.tsv.gz    ' + rows.length + ' rows, ' + (placesBytes / 1048576).toFixed(2) + ' MB');
console.log('admin1.tsv.gz    ' + admin1.length + ' rows, ' + (admin1Bytes / 1024).toFixed(0) + ' KB');
console.log('countries.tsv.gz ' + countries.length + ' rows, ' + (countryBytes / 1024).toFixed(0) + ' KB');
