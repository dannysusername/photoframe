'use strict';
const crypto = require('crypto');
const { get: getDb } = require('./db');

/*
 * Admin PIN for the frame.
 *
 * Before this, every write on the API was open to anyone on the wi-fi, so a
 * visiting relative's phone could DELETE /api/photos. Now:
 *   - reads stay open (browse, slideshow, thumbnails),
 *   - a small set of guest writes stay open (upload into "Guest uploads",
 *     next/prev/pause, the kiosk's own activity pings),
 *   - everything else needs the admin PIN, which unlocks one browser for 12 h.
 * Requests from the Pi itself (loopback) are trusted: that is the kiosk screen.
 *
 * The PIN hash lives in the settings table under a key that settings.all()
 * never returns, so it cannot leak through GET /api/settings.
 */

const PIN_KEY = 'admin_pin_hash';
const COOKIE = 'pf_admin';
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_TRIES = 5;
const TRY_WINDOW_MS = 15 * 60 * 1000;

const sessions = new Map();   // token -> expiresAt
const tries = new Map();      // ip -> [timestamps]

function readHash() {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(PIN_KEY);
  return row ? row.value : null;
}

function hasPin() { return !!readHash(); }

function validPin(pin) { return typeof pin === 'string' && /^\d{4,8}$/.test(pin); }

function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pin, salt, 32);
  return 'scrypt$' + salt.toString('hex') + '$' + key.toString('hex');
}

function checkPin(pin) {
  const stored = readHash();
  if (!stored || typeof pin !== 'string') return false;
  const [, saltHex, keyHex] = stored.split('$');
  const key = crypto.scryptSync(pin, Buffer.from(saltHex, 'hex'), 32);
  const want = Buffer.from(keyHex, 'hex');
  return want.length === key.length && crypto.timingSafeEqual(want, key);
}

function setPin(pin) {
  if (!validPin(pin)) throw Object.assign(new Error('The PIN must be 4 to 8 digits.'), { statusCode: 400 });
  getDb().prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(PIN_KEY, hashPin(pin));
  sessions.clear();   // a new PIN signs every other browser out
}

function newSession() {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, Date.now() + SESSION_MS);
  return token;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAdmin(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return false;
  const exp = sessions.get(token);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(token); return false; }
  return true;
}

function isLoopback(req) {
  const ip = req.ip || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function allowTry(ip) {
  const now = Date.now();
  const list = (tries.get(ip) || []).filter((t) => now - t < TRY_WINDOW_MS);
  tries.set(ip, list);
  if (list.length >= MAX_TRIES) return false;
  list.push(now);
  return true;
}

function cookieHeader(token, maxAgeMs) {
  return COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + Math.floor(maxAgeMs / 1000);
}

/* Writes a guest may make without the PIN. */
const GUEST_CONTROL = new Set(['next', 'prev', 'previous', 'pause', 'resume', 'toggle-pause']);
function guestAllowed(method, url) {
  const p = url.split('?')[0];
  if (method === 'POST' && p === '/api/upload') return true;
  if (method === 'POST' && (p === '/api/activity' || p === '/api/metrics/frames')) return true;
  if (method === 'POST' && p.startsWith('/api/admin/')) return true;
  const m = /^\/api\/control\/([^/]+)$/.exec(p);
  if (method === 'POST' && m && GUEST_CONTROL.has(m[1].toLowerCase())) return true;
  return false;
}

/* Fastify onRequest hook. */
async function guard(req, reply) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
  if (!req.url.startsWith('/api/')) return;
  if (isLoopback(req) || isAdmin(req)) return;
  if (guestAllowed(req.method, req.url)) return;
  return reply.code(401).send({
    error: hasPin() ? 'Enter the admin PIN to do that.' : 'Set an admin PIN first.',
    code: hasPin() ? 'needs_admin' : 'needs_pin_setup',
  });
}

function _resetForTests() { sessions.clear(); tries.clear(); }

module.exports = {
  guard, isAdmin, isLoopback, hasPin, setPin, checkPin, validPin, newSession,
  allowTry, cookieHeader, guestAllowed, SESSION_MS, COOKIE, _resetForTests,
};
