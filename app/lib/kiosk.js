'use strict';
/**
 * Control of the on-screen Chromium kiosk.
 *
 * The kiosk is a systemd unit, deliberately separate from this server. That
 * separation is the whole reason "Exit to Desktop" is safe: Chromium goes away,
 * the server keeps running, and http://<pi> stays reachable from a phone so the
 * kiosk can be brought back. Stopping a unit (rather than killing a process)
 * also tells systemd the exit was intentional, so its restart-on-crash policy
 * does not immediately undo it.
 */
const { execFile } = require('child_process');
const cfg = require('./config');

const UNIT = cfg.KIOSK_UNIT;

function run(args, timeout) {
  return new Promise((resolve) => {
    execFile('sudo', ['-n', '/usr/bin/systemctl', ...args], { timeout: timeout || 15000 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (err.code === undefined ? 1 : err.code) : 0,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
        });
      });
  });
}

async function isActive() {
  const r = await run(['is-active', UNIT], 8000);
  return r.stdout === 'active';
}

async function status() {
  const [active, enabled] = await Promise.all([
    run(['is-active', UNIT], 8000),
    run(['is-enabled', UNIT], 8000),
  ]);
  return {
    unit: UNIT,
    active: active.stdout || 'unknown',
    enabled: enabled.stdout || 'unknown',
    running: active.stdout === 'active',
  };
}

async function stop() {
  const r = await run(['stop', UNIT]);
  return { ok: r.ok, message: r.ok ? 'Kiosk stopped' : (r.stderr || 'systemctl stop failed') };
}

async function start() {
  const r = await run(['start', UNIT]);
  return { ok: r.ok, message: r.ok ? 'Kiosk started' : (r.stderr || 'systemctl start failed') };
}

async function restart() {
  const r = await run(['restart', UNIT]);
  return { ok: r.ok, message: r.ok ? 'Kiosk restarted' : (r.stderr || 'systemctl restart failed') };
}

module.exports = { UNIT, isActive, status, stop, start, restart };
