'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { makeApp } = require('../helpers/app');
const auth = require('../../app/lib/auth');

test('PIN rules: 4 to 8 digits only', () => {
  assert.ok(auth.validPin('1234'));
  assert.ok(auth.validPin('12345678'));
  assert.ok(!auth.validPin('123'));
  assert.ok(!auth.validPin('abcd'));
  assert.ok(!auth.validPin('123456789'));
});

test('setPin stores a hash, checkPin verifies it', async (t) => {
  const app = await makeApp();
  t.after(() => app.close());
  auth.setPin('2468');
  assert.ok(auth.hasPin());
  assert.ok(auth.checkPin('2468'));
  assert.ok(!auth.checkPin('1357'));
});

test('guest allow-list', () => {
  assert.ok(auth.guestAllowed('POST', '/api/upload'));
  assert.ok(auth.guestAllowed('POST', '/api/control/next'));
  assert.ok(!auth.guestAllowed('POST', '/api/control/exit-to-desktop'));
  assert.ok(!auth.guestAllowed('DELETE', '/api/photos'));
  assert.ok(!auth.guestAllowed('PATCH', '/api/settings'));
});

test('login is rate limited after 5 tries', () => {
  auth._resetForTests();
  for (let i = 0; i < 5; i++) assert.ok(auth.allowTry('10.0.0.9'));
  assert.ok(!auth.allowTry('10.0.0.9'));
});
