/* Weather: the Weather tab, and the small card on the slideshow.
 *
 * Both draw from /api/weather, which the server refreshes every fifteen
 * minutes; this page only re-reads that cache. Icons are inline SVG because the
 * Pi has no emoji font - an emoji here would be a hollow box on the frame.
 *
 * The slideshow card is a solid, static element with NO backdrop blur. It sits
 * over the crossfade, and a blur there was measured halving the frame rate
 * (see the note on #sec-badge in the security panel). It changes at most once
 * every few minutes, so it costs the compositor nothing between updates.
 */
(function (w, d) {
  'use strict';

  var POLL_MS = 5 * 60 * 1000;
  var data = null;
  var meta = null;

  // ------------------------------------------------------------------ icons

  var CLOUD = 'M19 48h28a11 11 0 0 0 1-22 15 15 0 0 0-28-4 12 12 0 0 0-1 26z';
  var SUN = '<circle cx="32" cy="32" r="11" fill="#ffc940"/>' +
    '<g stroke="#ffc940" stroke-width="4" stroke-linecap="round">' +
    '<path d="M32 8v6M32 50v6M8 32h6M50 32h6M15 15l4 4M45 45l4 4M15 49l4-4M45 19l4-4"/></g>';
  var MOON = '<path d="M40 10a22 22 0 1 0 14 34A18 18 0 0 1 40 10z" fill="#d7deea"/>';
  var SMALL_SUN = '<g transform="translate(-6 -8) scale(.75)">' + SUN + '</g>';
  var SMALL_MOON = '<g transform="translate(-4 -6) scale(.7)">' + MOON + '</g>';

  function cloud(fill) { return '<path d="' + CLOUD + '" fill="' + (fill || '#d3dae4') + '"/>'; }

  function iconSvg(name, isDay) {
    var body;
    switch (name) {
      case 'clear': body = isDay === false ? MOON : SUN; break;
      case 'partly': body = (isDay === false ? SMALL_MOON : SMALL_SUN) + '<g transform="translate(6 6) scale(.85)">' + cloud() + '</g>'; break;
      case 'cloudy': body = cloud(); break;
      case 'fog': body = '<g stroke="#b8c2cf" stroke-width="4" stroke-linecap="round"><path d="M12 24h40M8 34h44M14 44h36"/></g>'; break;
      case 'drizzle': body = '<g transform="translate(0 -8)">' + cloud() + '</g>' +
        '<g fill="#5aa9ff"><circle cx="24" cy="50" r="2.6"/><circle cx="34" cy="54" r="2.6"/><circle cx="44" cy="50" r="2.6"/></g>'; break;
      case 'rain': body = '<g transform="translate(0 -8)">' + cloud() + '</g>' +
        '<g stroke="#5aa9ff" stroke-width="4" stroke-linecap="round"><path d="M24 46l-3 8M34 46l-3 8M44 46l-3 8"/></g>'; break;
      case 'storm': body = '<g transform="translate(0 -8)">' + cloud('#9aa6b5') + '</g>' +
        '<path d="M34 38l-8 12h7l-4 10 12-15h-7l4-7z" fill="#ffd23f"/>'; break;
      case 'snow': body = '<g transform="translate(0 -8)">' + cloud() + '</g>' +
        '<g fill="#fff"><circle cx="24" cy="50" r="3"/><circle cx="34" cy="55" r="3"/><circle cx="44" cy="50" r="3"/></g>'; break;
      default: body = cloud();
    }
    return '<svg class="wx-ico" viewBox="0 0 64 64" aria-hidden="true">' + body + '</svg>';
  }

  // ---------------------------------------------------------------- helpers

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function deg(v) { return (v === null || v === undefined || !isFinite(v)) ? '–' : Math.round(v) + '°'; }
  function clock(iso) {
    // Wall-clock strings from the server ("2026-09-27T19:12"): read, not converted.
    var h = parseInt(String(iso).slice(11, 13), 10), m = String(iso).slice(14, 16);
    if (!isFinite(h)) return '';
    return (h % 12 || 12) + ':' + m + (h < 12 ? 'am' : 'pm');
  }
  function dayName(date, i) {
    if (i === 0) return 'Today';
    var p = String(date).split('-');
    return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString([], { weekday: 'short' });
  }
  function uvWord(v) {
    if (v === null || v === undefined) return '';
    if (v < 3) return 'Low';
    if (v < 6) return 'Moderate';
    if (v < 8) return 'High';
    if (v < 11) return 'Very high';
    return 'Extreme';
  }
  // Cool blue through amber to red across the Miami range, for the week bars.
  function tempColor(t) {
    var stops = [[60, [90, 169, 255]], [75, [120, 210, 170]], [85, [255, 201, 64]], [95, [255, 110, 60]]];
    if (t <= stops[0][0]) return 'rgb(' + stops[0][1] + ')';
    for (var i = 1; i < stops.length; i++) {
      if (t <= stops[i][0]) {
        var a = stops[i - 1], b = stops[i], f = (t - a[0]) / (b[0] - a[0]);
        return 'rgb(' + a[1].map(function (v, k) { return Math.round(v + (b[1][k] - v) * f); }).join(',') + ')';
      }
    }
    return 'rgb(' + stops[stops.length - 1][1] + ')';
  }

  // ------------------------------------------------------- the slideshow card

  function renderCard() {
    var el = d.getElementById('ss-weather');
    if (!el) return;
    if (!data) { el.classList.remove('on'); return; }
    var c = data.current;
    var alert = data.alerts && data.alerts[0];
    var line = alert ? alert.event : (data.outlook && data.outlook.text) || '';
    el.className = 'on' + (alert ? ' alert' : (data.outlook && data.outlook.important ? ' heads-up' : ''));
    el.innerHTML =
      '<div class="wx-c-now">' + iconSvg(c.icon, c.isDay) +
        '<span class="wx-c-temp">' + deg(c.temp) + '</span>' +
        '<span class="wx-c-text">' + esc(c.text) +
          (data.today ? '<small>H ' + deg(data.today.hi) + ' · L ' + deg(data.today.lo) + '</small>' : '') +
        '</span></div>' +
      (line ? '<div class="wx-c-line">' + esc(line) + '</div>' : '');
  }

  // ------------------------------------------------------------ the tab

  function renderPanel() {
    var host = d.getElementById('wx-panel');
    if (!host) return;
    if (!data) {
      host.innerHTML = '<div class="card"><h2>Weather</h2><p class="sub">The forecast is not available right now' +
        (meta && meta.error ? ' (' + esc(meta.error) + ')' : '') + '. It will be tried again in a couple of minutes.</p></div>';
      return;
    }
    var c = data.current, t = data.today || {};
    var html = '';

    (data.alerts || []).forEach(function (a) {
      html += '<div class="wx-alert"><b>' + esc(a.event) + '</b><span>' + esc(a.headline || '') + '</span>' +
        (a.instruction ? '<p>' + esc(a.instruction) + '</p>' : '') + '</div>';
    });

    var facts = [
      ['Feels like', deg(c.feels)],
      ['Humidity', Math.round(c.humidity) + '%'],
      ['Wind', Math.round(c.wind) + ' mph' + (c.gusts > c.wind + 5 ? ', gusts ' + Math.round(c.gusts) : '')],
      ['UV now', (c.uv === null || c.uv === undefined) ? '–' : Math.round(c.uv) + ' · ' + uvWord(c.uv)],
      ['UV peak', (t.uvMax === null || t.uvMax === undefined) ? '–' : Math.round(t.uvMax) + ' · ' + uvWord(t.uvMax)],
      ['Air quality', data.aqi ? data.aqi.value + ' · ' + data.aqi.category : '–'],
      ['Sunrise', t.sunrise ? clock(t.sunrise) : '–'],
      ['Sunset', t.sunset ? clock(t.sunset) : '–'],
      ['Rain today', (t.rainIn || 0).toFixed(2) + ' in'],
    ];

    html += '<div class="card wx-hero">' +
      '<div class="wx-now">' + iconSvg(c.icon, c.isDay) +
        '<div><div class="wx-temp">' + deg(c.temp) + '</div>' +
        '<div class="wx-cond">' + esc(c.text) + '</div>' +
        '<div class="wx-hl">High ' + deg(t.hi) + ' · Low ' + deg(t.lo) + '</div></div></div>' +
      '<div class="wx-facts">' + facts.map(function (f) {
        return '<div><span>' + f[0] + '</span><b>' + esc(f[1]) + '</b></div>';
      }).join('') + '</div>' +
      '</div>';

    if (data.outlook && data.outlook.text) {
      html += '<div class="wx-outlook' + (data.outlook.important ? ' heads-up' : '') + '">' + esc(data.outlook.text) + '</div>';
    }

    html += '<div class="card"><h2>Next 24 hours</h2><div class="wx-hours">' +
      data.hours.map(function (h) {
        return '<div class="wx-h' + (h.rain >= 30 ? ' wet' : '') + '">' +
          '<span class="wx-h-t">' + esc(h.label) + '</span>' + iconSvg(h.icon, h.isDay) +
          '<b>' + deg(h.temp) + '</b>' +
          '<span class="wx-h-r">' + (h.rain > 0 ? h.rain + '%' : '') + '</span>' +
          '<i style="height:' + Math.max(0, Math.min(100, h.rain || 0)) + '%"></i>' +
        '</div>';
      }).join('') + '</div></div>';

    var lo = Infinity, hi = -Infinity;
    data.days.forEach(function (x) { lo = Math.min(lo, x.lo); hi = Math.max(hi, x.hi); });
    var span = Math.max(1, hi - lo);
    html += '<div class="card"><h2>7 days</h2><div class="wx-days">' +
      data.days.map(function (x, i) {
        var left = ((x.lo - lo) / span) * 100, width = Math.max(4, ((x.hi - x.lo) / span) * 100);
        return '<div class="wx-d">' +
          '<span class="wx-d-n">' + dayName(x.date, i) + '</span>' + iconSvg(x.icon, true) +
          '<span class="wx-d-t">' + esc(x.text) + '</span>' +
          '<span class="wx-d-r' + (x.rain >= 30 ? ' wet' : '') + '">' + (x.rain > 0 ? x.rain + '%' : '') + '</span>' +
          '<span class="wx-d-lo">' + deg(x.lo) + '</span>' +
          '<span class="wx-bar"><i style="left:' + left + '%;width:' + width + '%;' +
            'background:linear-gradient(90deg,' + tempColor(x.lo) + ',' + tempColor(x.hi) + ')"></i></span>' +
          '<span class="wx-d-hi">' + deg(x.hi) + '</span>' +
        '</div>';
      }).join('') + '</div></div>';

    html += '<p class="wx-foot">' + esc(data.location) + ' · updated ' +
      (meta && meta.fetchedAt ? (function (t) {
        var h = t.getHours(), m = t.getMinutes();
        return (h % 12 || 12) + ':' + (m < 10 ? '0' : '') + m + (h < 12 ? 'am' : 'pm');
      })(new Date(meta.fetchedAt)) : '–') +
      ' · Open-Meteo and the National Weather Service</p>';

    host.innerHTML = html;
  }

  // -------------------------------------------------------------------- data

  function load() {
    return PF.get('/api/weather').then(function (r) {
      meta = r;
      data = r && r.ok ? r.data : null;
      renderCard();
      renderPanel();
    }).catch(function () { /* the next poll will try again; the card just stays as it was */ });
  }

  function openTab() {
    var b = d.querySelector('.tabs button[data-tab="weather"]');
    if (b) b.click();
  }

  function start() {
    var card = d.getElementById('ss-weather');
    if (card) {
      card.addEventListener('click', function (e) {
        // Tap the card on the frame: straight to the full forecast.
        e.stopPropagation();
        openTab();
        PF.control('stop');
      });
    }
    var tab = d.querySelector('.tabs button[data-tab="weather"]');
    if (tab) tab.addEventListener('click', load);
    load();
    setInterval(load, POLL_MS);
  }

  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', start);
  else start();
})(window, document);
