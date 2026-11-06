'use strict';
/**
 * Weather for the frame by the front door: what it is now, what the next few
 * hours will do, and whether the National Weather Service has anything to say.
 *
 * Fetched HERE, once every fifteen minutes, rather than by each browser. The
 * kiosk and any phone showing the Weather tab then share one cached answer, the
 * upstream services see one request per quarter hour whatever is open, and a
 * page never has to know three URLs or their response shapes.
 *
 * Sources, all free and keyless:
 *   Open-Meteo forecast     current, hourly, 7-day
 *   Open-Meteo air quality  US AQI
 *   api.weather.gov         active watches and warnings for the point
 *
 * A failed refresh keeps the last good answer and says how old it is. After
 * STALE_HIDE_MS it stops serving numbers at all: yesterday's forecast shown as
 * today's is worse than no forecast, on a screen people glance at on the way out.
 */

const LOCATION = {
  label: 'Westchester, FL 33155',
  lat: 25.73,
  lon: -80.32,
  timezone: 'America/New_York',
};

const REFRESH_MS = 15 * 60 * 1000;
const RETRY_MS = 2 * 60 * 1000;
const STALE_HIDE_MS = 2 * 60 * 60 * 1000;
const TIMEOUT_MS = 12000;
// api.weather.gov refuses requests without a User-Agent naming the application.
const UA = 'photoframe-pi/1.0 (home weather display)';

// WMO weather interpretation codes, as Open-Meteo reports them. `icon` names an
// icon drawn by the page; `wet` marks codes that mean it is precipitating.
const WMO = {
  0: { text: 'Clear', icon: 'clear' },
  1: { text: 'Mostly clear', icon: 'clear' },
  2: { text: 'Partly cloudy', icon: 'partly' },
  3: { text: 'Cloudy', icon: 'cloudy' },
  45: { text: 'Fog', icon: 'fog' },
  48: { text: 'Fog', icon: 'fog' },
  51: { text: 'Light drizzle', icon: 'drizzle', wet: true },
  53: { text: 'Drizzle', icon: 'drizzle', wet: true },
  55: { text: 'Heavy drizzle', icon: 'drizzle', wet: true },
  56: { text: 'Freezing drizzle', icon: 'drizzle', wet: true },
  57: { text: 'Freezing drizzle', icon: 'drizzle', wet: true },
  61: { text: 'Light rain', icon: 'rain', wet: true },
  63: { text: 'Rain', icon: 'rain', wet: true },
  65: { text: 'Heavy rain', icon: 'rain', wet: true },
  66: { text: 'Freezing rain', icon: 'rain', wet: true },
  67: { text: 'Freezing rain', icon: 'rain', wet: true },
  71: { text: 'Light snow', icon: 'snow', wet: true },
  73: { text: 'Snow', icon: 'snow', wet: true },
  75: { text: 'Heavy snow', icon: 'snow', wet: true },
  77: { text: 'Snow grains', icon: 'snow', wet: true },
  80: { text: 'Showers', icon: 'rain', wet: true },
  81: { text: 'Showers', icon: 'rain', wet: true },
  82: { text: 'Violent showers', icon: 'rain', wet: true },
  85: { text: 'Snow showers', icon: 'snow', wet: true },
  86: { text: 'Snow showers', icon: 'snow', wet: true },
  95: { text: 'Thunderstorms', icon: 'storm', wet: true },
  96: { text: 'Thunderstorms, hail', icon: 'storm', wet: true },
  99: { text: 'Thunderstorms, hail', icon: 'storm', wet: true },
};

function describe(code) { return WMO[code] || { text: 'Unknown', icon: 'cloudy' }; }

const cache = {
  data: null,        // the normalised answer
  at: 0,             // when it was fetched
  error: null,
  fetching: null,    // the in-flight promise, so callers share one refresh
};
let timer = null;

async function getJson(url, headers) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: Object.assign({ 'User-Agent': UA }, headers || {}), signal: ctl.signal });
    if (!r.ok) throw new Error(url.split('?')[0] + ' answered HTTP ' + r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

function forecastUrl() {
  const q = new URLSearchParams({
    latitude: LOCATION.lat,
    longitude: LOCATION.lon,
    current: 'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_gusts_10m,is_day,uv_index,precipitation',
    hourly: 'temperature_2m,precipitation_probability,weather_code,is_day',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,sunrise,sunset,uv_index_max',
    temperature_unit: 'fahrenheit',
    wind_speed_unit: 'mph',
    precipitation_unit: 'inch',
    timezone: LOCATION.timezone,
    forecast_days: '7',
  });
  return 'https://api.open-meteo.com/v1/forecast?' + q;
}

function aqiUrl() {
  const q = new URLSearchParams({ latitude: LOCATION.lat, longitude: LOCATION.lon, current: 'us_aqi' });
  return 'https://air-quality-api.open-meteo.com/v1/air-quality?' + q;
}

function alertsUrl() {
  return 'https://api.weather.gov/alerts/active?point=' + LOCATION.lat + ',' + LOCATION.lon;
}

/** "2026-09-27T15:00" -> "3pm". Local wall-clock strings, no Date parsing. */
function hourLabel(iso) {
  const h = parseInt(String(iso).slice(11, 13), 10);
  if (!Number.isFinite(h)) return '';
  if (h === 0) return '12am';
  if (h === 12) return '12pm';
  return h < 12 ? h + 'am' : (h - 12) + 'pm';
}

function aqiCategory(v) {
  if (v === null || v === undefined) return null;
  if (v <= 50) return 'Good';
  if (v <= 100) return 'Moderate';
  if (v <= 150) return 'Unhealthy for sensitive groups';
  if (v <= 200) return 'Unhealthy';
  if (v <= 300) return 'Very unhealthy';
  return 'Hazardous';
}

/**
 * The one line somebody reads on the way out the door.
 *
 * Built from the next twelve hours, and ordered by what changes what you do:
 * rain first (umbrella), then dangerous heat, then the all-clear. `important`
 * is what makes the slideshow card stand out; it is set only for things that
 * are close enough to matter before you get back.
 */
function outlook(hours, current) {
  const next = hours.slice(0, 12);
  if (!next.length) return { text: '', important: false };

  const nowWet = describe(current.code).wet || (next[0].rain || 0) >= 60;
  if (nowWet) {
    const dry = next.findIndex((h, i) => i > 0 && (h.rain || 0) < 30);
    return {
      text: dry > 0 ? ('Rain now, easing around ' + hourLabel(next[dry].time)) : 'Rain now and on and off for hours',
      important: true,
    };
  }

  const likely = next.findIndex((h) => (h.rain || 0) >= 50);
  if (likely >= 0) {
    const h = next[likely];
    return {
      text: 'Rain likely from ' + hourLabel(h.time) + ' (' + h.rain + '%) — take an umbrella',
      important: likely <= 4,
    };
  }

  let peak = null;
  for (const h of next) if (!peak || (h.rain || 0) > (peak.rain || 0)) peak = h;
  if (peak && (peak.rain || 0) >= 30) {
    return { text: 'Chance of a shower around ' + hourLabel(peak.time) + ' (' + peak.rain + '%)', important: false };
  }

  let hot = null;
  for (const h of next) if (!hot || h.temp > hot.temp) hot = h;
  if (current.feels >= 105) return { text: 'Heat index ' + Math.round(current.feels) + '° — dangerous heat', important: true };
  if (hot && hot.temp >= 95) return { text: 'Hot — ' + Math.round(hot.temp) + '° by ' + hourLabel(hot.time), important: false };

  return { text: 'Dry for the next 12 hours', important: false };
}

function normalise(fc, aq, al) {
  const c = fc.current || {};
  const current = {
    time: c.time,
    temp: c.temperature_2m,
    feels: c.apparent_temperature,
    humidity: c.relative_humidity_2m,
    code: c.weather_code,
    wind: c.wind_speed_10m,
    gusts: c.wind_gusts_10m,
    uv: c.uv_index,
    isDay: c.is_day === 1,
    precip: c.precipitation,
  };
  Object.assign(current, describe(current.code));

  // Hourly from the current hour onward. Matched on the wall-clock prefix
  // ("2026-09-27T21") so no time-zone arithmetic is involved anywhere.
  const H = fc.hourly || {};
  const nowHour = String(c.time || '').slice(0, 13);
  let start = (H.time || []).findIndex((t) => String(t).slice(0, 13) === nowHour);
  if (start < 0) start = 0;
  const hours = [];
  for (let i = start; i < Math.min((H.time || []).length, start + 24); i++) {
    const d = describe(H.weather_code[i]);
    hours.push({
      time: H.time[i],
      label: i === start ? 'Now' : hourLabel(H.time[i]),
      temp: H.temperature_2m[i],
      rain: H.precipitation_probability[i],
      code: H.weather_code[i],
      icon: d.icon,
      isDay: H.is_day ? H.is_day[i] === 1 : true,
    });
  }

  const D = fc.daily || {};
  const days = (D.time || []).map((t, i) => {
    const d = describe(D.weather_code[i]);
    return {
      date: t,
      code: D.weather_code[i],
      text: d.text,
      icon: d.icon,
      hi: D.temperature_2m_max[i],
      lo: D.temperature_2m_min[i],
      rain: D.precipitation_probability_max[i],
      rainIn: D.precipitation_sum[i],
      sunrise: D.sunrise[i],
      sunset: D.sunset[i],
      uvMax: D.uv_index_max[i],
    };
  });

  const aqi = aq && aq.current && typeof aq.current.us_aqi === 'number' ? aq.current.us_aqi : null;

  const alerts = ((al && al.features) || []).map((f) => {
    const p = f.properties || {};
    return {
      event: p.event,
      headline: p.headline,
      severity: p.severity,
      ends: p.ends || p.expires || null,
      instruction: p.instruction ? String(p.instruction).slice(0, 600) : null,
    };
  });

  return {
    location: LOCATION.label,
    current,
    today: days[0] || null,
    hours,
    days,
    aqi: aqi === null ? null : { value: aqi, category: aqiCategory(aqi) },
    alerts,
    outlook: outlook(hours, current),
  };
}

async function refresh() {
  if (cache.fetching) return cache.fetching;
  cache.fetching = (async () => {
    try {
      // The forecast is required; air quality and alerts are extras, and one of
      // them being down must not cost the whole card.
      const [fc, aq, al] = await Promise.all([
        getJson(forecastUrl()),
        getJson(aqiUrl()).catch(() => null),
        getJson(alertsUrl(), { Accept: 'application/geo+json' }).catch(() => null),
      ]);
      cache.data = normalise(fc, aq, al);
      cache.at = Date.now();
      cache.error = null;
    } catch (e) {
      cache.error = String((e && e.message) || e);
    } finally {
      cache.fetching = null;
    }
  })();
  return cache.fetching;
}

function schedule() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(async () => { await refresh(); schedule(); }, cache.error ? RETRY_MS : REFRESH_MS);
  if (timer.unref) timer.unref();
}

function start() {
  refresh().then(schedule);
}

function stop() { if (timer) { clearTimeout(timer); timer = null; } }

/** What the pages get. `data` is null rather than stale past STALE_HIDE_MS. */
async function get() {
  if (!cache.data && !cache.fetching) await refresh();
  else if (cache.fetching && !cache.data) await cache.fetching;
  const age = cache.at ? Date.now() - cache.at : null;
  const usable = cache.data && age !== null && age < STALE_HIDE_MS;
  return {
    ok: !!usable,
    data: usable ? cache.data : null,
    fetchedAt: cache.at || null,
    ageMs: age,
    error: cache.error,
  };
}

module.exports = { start, stop, get, refresh, _normalise: normalise, _outlook: outlook, _hourLabel: hourLabel };
