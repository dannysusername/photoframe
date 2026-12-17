'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { makeApp, cookieFrom, multipart, LAN, PI } = require('../helpers/app');

// Every route that can destroy or change the frame. Before the PIN, a phone on
// the wi-fi could call any of these.
const DESTRUCTIVE = [
  ['DELETE', '/api/photos', { ids: [1] }],
  ['DELETE', '/api/albums/1'],
  ['PATCH', '/api/albums/1', { name: 'x' }],
  ['POST', '/api/albums', { name: 'x' }],
  ['PATCH', '/api/settings', { shuffle: true }],
  ['DELETE', '/api/garbage'],
  ['POST', '/api/garbage', { address: 'x' }],
  ['POST', '/api/control/exit-to-desktop'],
  ['POST', '/api/metadata/clear', {}],
  ['POST', '/api/maintenance/sweep'],
  ['DELETE', '/api/metrics'],
];

test('destructive routes refuse a phone with no PIN', async (t) => {
  const app = await makeApp();
  t.after(() => app.close());
  for (const [method, url, payload] of DESTRUCTIVE) {
    const res = await app.inject({ method, url, payload, remoteAddress: LAN });
    assert.strictEqual(res.statusCode, 401, method + ' ' + url);
    assert.strictEqual(res.json().code, 'needs_pin_setup');
  }
});

test('reads stay open to guests', async (t) => {
  const app = await makeApp();
  t.after(() => app.close());
  for (const url of ['/api/health', '/api/photos', '/api/albums', '/api/settings', '/api/admin/status']) {
    const res = await app.inject({ method: 'GET', url, remoteAddress: LAN });
    assert.strictEqual(res.statusCode, 200, url);
  }
  const s = await app.inject({ method: 'GET', url: '/api/settings', remoteAddress: LAN });
  assert.ok(!('admin_pin_hash' in s.json()), 'PIN hash must never be returned');
});

test('setting the PIN unlocks that browser only', async (t) => {
  const app = await makeApp();
  t.after(() => app.close());
  const setup = await app.inject({ method: 'POST', url: '/api/admin/setup', payload: { pin: '4321' }, remoteAddress: LAN });
  assert.strictEqual(setup.statusCode, 200);
  const cookie = cookieFrom(setup);
  assert.match(cookie, /^pf_admin=/);

  const withCookie = await app.inject({ method: 'POST', url: '/api/albums', payload: { name: 'Beach' }, remoteAddress: LAN, headers: { cookie } });
  assert.strictEqual(withCookie.statusCode, 200);

  const other = await app.inject({ method: 'DELETE', url: '/api/albums/1', remoteAddress: '192.168.1.77' });
  assert.strictEqual(other.statusCode, 401);
  assert.strictEqual(other.json().code, 'needs_admin');

  // A second visitor cannot take the frame over by "setting up" again.
  const again = await app.inject({ method: 'POST', url: '/api/admin/setup', payload: { pin: '9999' }, remoteAddress: '192.168.1.77' });
  assert.strictEqual(again.statusCode, 409);
});

test('login with the PIN works, a wrong PIN does not', async (t) => {
  const app = await makeApp();
  t.after(() => app.close());
  await app.inject({ method: 'POST', url: '/api/admin/setup', payload: { pin: '1111' }, remoteAddress: PI });
  const bad = await app.inject({ method: 'POST', url: '/api/admin/login', payload: { pin: '2222' }, remoteAddress: LAN });
  assert.strictEqual(bad.statusCode, 401);
  const good = await app.inject({ method: 'POST', url: '/api/admin/login', payload: { pin: '1111' }, remoteAddress: LAN });
  assert.strictEqual(good.statusCode, 200);
  const res = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { shuffle: true }, remoteAddress: LAN, headers: { cookie: cookieFrom(good) } });
  assert.strictEqual(res.statusCode, 200);
});

test('the Pi itself (kiosk screen) needs no PIN', async (t) => {
  const app = await makeApp();
  t.after(() => app.close());
  const res = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { shuffle: false }, remoteAddress: PI });
  assert.strictEqual(res.statusCode, 200);
});

test('guests can use the remote buttons', async (t) => {
  const app = await makeApp();
  t.after(() => app.close());
  const res = await app.inject({ method: 'POST', url: '/api/control/pause', remoteAddress: LAN });
  assert.strictEqual(res.statusCode, 200);
});

test('guest uploads land in the Guest uploads album', async (t) => {
  const app = await makeApp();
  t.after(() => app.close());
  const sharp = require('../../app/node_modules/sharp');
  const jpg = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#3366aa' } }).jpeg().toBuffer();
  const { payload, headers } = multipart([jpg], { album: '999' });
  const res = await app.inject({ method: 'POST', url: '/api/upload', payload, headers, remoteAddress: LAN });
  assert.strictEqual(res.statusCode, 200, res.body);
  assert.strictEqual(res.json().guest, true);
  const albums = (await app.inject({ method: 'GET', url: '/api/albums', remoteAddress: LAN })).json().albums;
  assert.ok(albums.some((a) => a.name === 'Guest uploads'));
});
