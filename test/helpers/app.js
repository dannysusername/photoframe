'use strict';
// Builds the real Fastify app against a throwaway data folder, so tests never
// touch the frame's photos and never go out to the internet.
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-test-'));
process.env.PHOTOFRAME_ROOT = root;

const { build } = require('../../app/server');
const auth = require('../../app/lib/auth');
const api = require('../../app/routes/api');

const LAN = '192.168.1.50';      // a phone on the wi-fi
const PI = '127.0.0.1';          // the frame itself

async function makeApp() {
  auth._resetForTests();
  api._resetGuestQuota();
  const app = await build({ logger: false });
  await app.ready();
  return app;
}

function cookieFrom(res) {
  const raw = res.headers['set-cookie'];
  const line = Array.isArray(raw) ? raw[0] : raw;
  return line ? line.split(';')[0] : '';
}

function multipart(files, fields) {
  const boundary = '----pftest' + Date.now();
  const chunks = [];
  for (const [k, v] of Object.entries(fields || {})) {
    chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + v + '\r\n'));
  }
  files.forEach((buf, i) => {
    chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file' + i +
      '"; filename="p' + i + '.jpg"\r\nContent-Type: image/jpeg\r\n\r\n'));
    chunks.push(buf);
    chunks.push(Buffer.from('\r\n'));
  });
  chunks.push(Buffer.from('--' + boundary + '--\r\n'));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': 'multipart/form-data; boundary=' + boundary } };
}

module.exports = { makeApp, cookieFrom, multipart, LAN, PI, root };
