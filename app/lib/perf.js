'use strict';
const fs = require('fs');
const os = require('os');

// How the Pi itself is doing, for the panel under Storage.
//
// Every figure here is a plain file read. vcgencmd is the idiomatic way to ask
// a Pi for its temperature and clock, but it costs a fork per poll and this is
// polled on a timer while somebody watches the Settings tab. /sys and /proc
// carry the same numbers for free.

function readText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

function readInt(p) {
  const t = readText(p);
  if (t === null) return null;
  const n = parseInt(t.trim(), 10);
  return Number.isFinite(n) ? n : null;
}

// CPU busy-ness is a difference between two samples, never a single reading.
let prev = null;
let cached = null;
let cachedAt = 0;

function cpuSample() {
  const line = (readText('/proc/stat') || '').split('\n')[0];
  const p = line.trim().split(/\s+/).slice(1).map(Number);
  if (p.length < 4 || p.some((n) => !Number.isFinite(n))) return null;
  return { idle: p[3] + (p[4] || 0), total: p.reduce((a, b) => a + b, 0) };
}

function meminfo() {
  // Parsed by hand rather than with a regex: the values are fixed-format and
  // this keeps the file free of escaping that a deploy step could mangle.
  //
  // MemAvailable, not MemFree: buff/cache is reclaimable, and counting it as
  // used would report this Pi at 90% while it is perfectly comfortable.
  const out = { total: null, available: null };
  for (const line of (readText('/proc/meminfo') || '').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon);
    if (key !== 'MemTotal' && key !== 'MemAvailable') continue;
    const kb = parseInt(line.slice(colon + 1).trim(), 10);
    if (!Number.isFinite(kb)) continue;
    if (key === 'MemTotal') out.total = kb * 1024;
    else out.available = kb * 1024;
  }
  return out;
}

// Primed at load so the first poll after a restart has something to subtract
// from and does not have to return a dash.
prev = cpuSample();

function snapshot() {
  const now = Date.now();
  // Two browsers polling at once must not halve each other's sample window.
  if (cached && now - cachedAt < 900) return cached;

  let cpuPct = null;
  const s = cpuSample();
  if (s && prev && s.total > prev.total) {
    const dTotal = s.total - prev.total;
    const dIdle = s.idle - prev.idle;
    cpuPct = Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100));
  }
  if (s) prev = s;

  const mem = meminfo();
  const memUsed = (mem.total !== null && mem.available !== null) ? mem.total - mem.available : null;
  const milliC = readInt('/sys/class/thermal/thermal_zone0/temp');
  const kHz = readInt('/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq');
  const load = (readText('/proc/loadavg') || '').trim().split(/\s+/);
  const up = parseFloat((readText('/proc/uptime') || '').split(' ')[0]);

  // A null means this Pi did not expose that figure. The UI shows a dash for
  // one rather than inventing a zero, which would read as good news.
  cached = {
    cpuPct: cpuPct === null ? null : Math.round(cpuPct),
    load1: load[0] !== undefined && load[0] !== '' ? Number(load[0]) : null,
    cores: os.cpus().length,
    memTotal: mem.total,
    memUsed,
    memPct: (mem.total && memUsed !== null) ? Math.round((memUsed / mem.total) * 100) : null,
    tempC: milliC === null ? null : Math.round(milliC / 100) / 10,
    freqMhz: kHz === null ? null : Math.round(kHz / 1000),
    uptimeSec: Number.isFinite(up) ? Math.round(up) : null,
  };
  cachedAt = now;
  return cached;
}

module.exports = { snapshot };
