'use strict';
/**
 * Garbage and recycling days for this house, from Miami-Dade County's own data.
 *
 * Set up once, from the Garbage tab: an address goes in, the US Census geocoder
 * turns it into a point, and the county's route layers say which garbage and
 * recycling route that point is on. The answer is saved in data/home.json and
 * re-checked weekly (routes do get redrawn). Nothing else about the address is
 * kept or sent anywhere.
 *
 * Garbage is twice a week on fixed weekdays. Recycling is every other week, and
 * which week is "yours" is worked out EXACTLY as the county's own lookup map
 * does it (its Arcade expression, copied below): each A/B route has a base
 * date, pickups repeat every 14 days from it, and one that lands on Christmas
 * moves two days later. Matching the county's arithmetic means this screen and
 * miamidade.gov can never disagree.
 */
const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const FILE = path.join(cfg.DATA, 'home.json');
const TIMEOUT_MS = 15000;
const RECHECK_MS = 7 * 24 * 60 * 60 * 1000;
const UA = 'photoframe-pi/1.0 (home pickup reminder)';
const LAYERS = 'https://gisweb.miamidade.gov/arcgis/rest/services/CommunityServices/MD_GarbageRecycle/MapServer';
const GEOCODER = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress';

// From the county's "Recycle Pick up Days" expression. Months are 1-12 here.
const RECYCLE_BASE = {
  A: { 1: '2008-06-30', 2: '2008-07-15', 3: '2009-01-14', 4: '2008-07-17', 5: '2008-08-01' },
  B: { 1: '2008-08-18', 2: '2008-08-19', 3: '2021-12-22', 4: '2008-09-04', 5: '2008-09-05' },
  C: { 3: '2009-02-25', 5: '2009-02-27' },
};
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

let home = null;
let timer = null;

function load() {
  try { home = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { home = null; }
  return home;
}

function save(h) {
  home = h;
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(h, null, 2));
  fs.renameSync(tmp, FILE);
}

async function getJson(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctl.signal });
    if (!r.ok) throw new Error(url.split('?')[0] + ' answered HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

async function geocode(address) {
  const q = new URLSearchParams({ address, benchmark: 'Public_AR_Current', format: 'json' });
  const r = await getJson(GEOCODER + '?' + q);
  const m = r && r.result && r.result.addressMatches && r.result.addressMatches[0];
  if (!m) throw new Error('That address could not be found. Try it as "1234 SW 56th St, Miami, FL 33155".');
  return { matched: m.matchedAddress, lat: m.coordinates.y, lon: m.coordinates.x };
}

async function routeAt(layer, pt) {
  const q = new URLSearchParams({
    geometry: JSON.stringify({ x: pt.lon, y: pt.lat, spatialReference: { wkid: 4326 } }),
    geometryType: 'esriGeometryPoint',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: '*',
    returnGeometry: 'false',
    f: 'json',
  });
  const r = await getJson(LAYERS + '/' + layer + '/query?' + q);
  if (r.error) throw new Error('The county map service refused the lookup: ' + (r.error.message || 'unknown error'));
  return r.features && r.features[0] ? r.features[0].attributes : null;
}

/** Look up (or re-check) the routes for an address, and save them. */
async function setAddress(address) {
  const addr = String(address || '').trim().slice(0, 200);
  if (addr.length < 6) throw new Error('Type the full street address.');
  const pt = await geocode(addr);
  const [g, r] = await Promise.all([routeAt(1, pt), routeAt(2, pt)]);
  if (!g && !r) {
    throw new Error('That address is not on a Miami-Dade County collection route. ' +
      'Cities like Miami or Coral Gables run their own pickup and are not covered here.');
  }
  const garbageDays = g && g.WEEKDAYS ? String(g.WEEKDAYS).split(/\s+/).filter((d) => DAYS.includes(d)) : [];
  save({
    address: addr,
    matched: pt.matched,
    lat: pt.lat,
    lon: pt.lon,
    garbage: g ? { route: g.ROUTE, days: garbageDays } : null,
    recycling: r ? { route: r.ROUTE, week: r.PICKUPWEEK, dayId: String(r.DAYID), day: r.WEEKDAY } : null,
    checkedAt: Date.now(),
  });
  return home;
}

function clearAddress() {
  home = null;
  try { fs.unlinkSync(FILE); } catch { /* already gone */ }
}

// ------------------------------------------------------------------ dates

/** Local midnight for a Date or YYYY-MM-DD. */
function day(d) {
  if (typeof d === 'string') { const [y, m, dd] = d.split('-').map(Number); return new Date(y, m - 1, dd); }
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return day(x); }
function daysBetween(a, b) { return Math.round((day(b) - day(a)) / 86400000); }
function ymd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }

/** The county's rule: 14-day cycles from the route's base date, Christmas +2 days. */
function recyclingDates(rec, from, count) {
  const base = RECYCLE_BASE[rec.week] && RECYCLE_BASE[rec.week][rec.dayId];
  if (!base) return [];
  const cycle = rec.week === 'C' ? 7 : 14;
  const start = day(base);
  const today = day(from);
  const passed = Math.floor(daysBetween(start, today) / cycle);
  let d = addDays(start, passed * cycle);
  if (d < today) d = addDays(d, cycle);
  const out = [];
  for (let i = 0; i < count; i++) {
    let p = addDays(d, i * cycle);
    let note = null;
    if (p.getMonth() === 11 && p.getDate() === 25) { p = addDays(p, 2); note = 'moved for Christmas'; }
    out.push({ date: ymd(p), note });
  }
  return out;
}

function garbageDates(days, from, count) {
  const out = [];
  let d = day(from);
  for (let i = 0; out.length < count && i < 60; i++, d = addDays(d, 1)) {
    if (days.includes(DAYS[d.getDay()])) out.push({ date: ymd(d), note: null });
  }
  return out;
}

/**
 * Upcoming pickups merged by date, and the reminder for the slideshow.
 *
 * The reminder runs from 4pm the evening before to 10am on the day: long enough
 * to catch whoever is taking the bins out, gone before it is just noise.
 */
function schedule(now) {
  const h = home || load();
  if (!h) return { configured: false };
  const t = now || new Date();
  const g = h.garbage ? garbageDates(h.garbage.days, t, 8) : [];
  const r = h.recycling ? recyclingDates(h.recycling, t, 4) : [];

  const byDate = {};
  for (const x of g) (byDate[x.date] = byDate[x.date] || { date: x.date, garbage: false, recycling: false, notes: [] }).garbage = true;
  for (const x of r) {
    const e = (byDate[x.date] = byDate[x.date] || { date: x.date, garbage: false, recycling: false, notes: [] });
    e.recycling = true;
    if (x.note) e.notes.push('Recycling ' + x.note);
  }
  const upcoming = Object.values(byDate).sort((a, b) => a.date.localeCompare(b.date))
    .map((e) => Object.assign(e, { weekday: DAYS[day(e.date).getDay()], inDays: daysBetween(t, e.date) }));

  let reminder = null;
  const hour = t.getHours();
  const todayE = upcoming.find((e) => e.inDays === 0);
  const tomorrowE = upcoming.find((e) => e.inDays === 1);
  const what = (e) => [e.garbage && 'garbage', e.recycling && 'recycling'].filter(Boolean).join(' + ');
  if (todayE && hour < 10) reminder = { when: 'today', text: cap(what(todayE)) + ' pickup today', recycling: todayE.recycling };
  else if (tomorrowE && hour >= 16) reminder = { when: 'tomorrow', text: 'Bins out tonight — ' + what(tomorrowE) + ' tomorrow', recycling: tomorrowE.recycling };

  return {
    configured: true,
    address: h.matched || h.address,
    garbageDays: h.garbage ? h.garbage.days : [],
    recycling: h.recycling ? { day: DAYS.find((d) => d.toUpperCase() === String(h.recycling.day).toUpperCase()) || h.recycling.day,
      every: h.recycling.week === 'C' ? 'week' : 'other week', week: h.recycling.week } : null,
    nextGarbage: g[0] ? g[0].date : null,
    nextRecycling: r[0] ? r[0].date : null,
    upcoming: upcoming.slice(0, 8),
    reminder,
    checkedAt: h.checkedAt || null,
  };
}

function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

/** Weekly re-check of the routes, so a redrawn route does not go unnoticed. */
function start() {
  load();
  const tick = async () => {
    if (home && home.address && Date.now() - (home.checkedAt || 0) > RECHECK_MS) {
      try { await setAddress(home.address); } catch { /* keep the last good answer */ }
    }
  };
  tick();
  timer = setInterval(tick, 6 * 60 * 60 * 1000);
  if (timer.unref) timer.unref();
}

function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = { start, stop, setAddress, clearAddress, schedule, _recyclingDates: recyclingDates, _garbageDates: garbageDates };
