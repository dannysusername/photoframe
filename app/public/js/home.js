/* Hurricanes and Garbage: two tabs, and the notices they put on the slideshow.
 *
 * The slideshow only hears about either when it matters at the door:
 *   - a hurricane or tropical storm whose forecast puts Miami at risk
 *     (the server decides that - see lib/hurricanes.js)
 *   - bins, from 4pm the evening before pickup until 10am on the day
 *     (also decided by the server - see lib/garbage.js)
 * Everything else lives on the tabs. Notices sit under the weather card in the
 * top-left stack, are solid (no blur, for the crossfade's sake) and a tap on
 * one opens its tab.
 */
(function (w, d) {
  'use strict';

  var POLL_MS = 5 * 60 * 1000;
  var storms = null;
  var bins = null;
  var editingAddress = false;

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function num(n) { return Number(n).toLocaleString('en-US'); }
  function when(ms) {
    return ms ? new Date(ms).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '';
  }
  function shortDate(ymd) {
    var p = String(ymd).split('-');
    return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  }
  function rel(n) { return n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : 'In ' + n + ' days'; }
  function openTab(name) {
    var b = d.querySelector('.tabs button[data-tab="' + name + '"]');
    if (b) b.click();
  }

  // Small inline icons; the Pi has no emoji font.
  var ICON = {
    storm: '<svg viewBox="0 0 64 64" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round">' +
      '<path d="M32 22a10 10 0 1 1 0 20 10 10 0 1 1 0-20z"/><path d="M40 12c-14-6-30 4-28 20"/><path d="M24 52c14 6 30-4 28-20"/></g></svg>',
    bin: '<svg viewBox="0 0 64 64" aria-hidden="true"><g fill="currentColor"><rect x="14" y="14" width="36" height="6" rx="2"/>' +
      '<rect x="26" y="8" width="12" height="6" rx="2"/><path d="M17 24h30l-3 30a4 4 0 0 1-4 4H24a4 4 0 0 1-4-4z"/></g></svg>',
  };

  // ------------------------------------------------------- slideshow notices

  function renderNotices() {
    var host = d.getElementById('ss-notices');
    if (!host) return;
    var html = '';
    var t = storms && storms.threat;
    if (t) {
      html += '<div class="ss-note storm ' + esc(t.level) + '" data-tab="hurricanes">' + ICON.storm +
        '<div><b>' + esc(t.title) + '</b><span>' + esc(t.detail) + '</span></div></div>';
    }
    var r = bins && bins.reminder;
    if (r) {
      html += '<div class="ss-note bins' + (r.recycling ? ' recycle' : '') + '" data-tab="garbage">' + ICON.bin +
        '<div><b>' + esc(r.text) + '</b></div></div>';
    }
    host.innerHTML = html;
  }

  // ------------------------------------------------------- hurricanes tab

  function stormCard(s) {
    var rows = [
      ['Wind', s.mph + ' mph' + (s.category ? ' · Category ' + s.category : '')],
      ['Where', num(s.milesAway) + ' mi ' + s.direction + ' of Miami'],
      ['Moving', s.movingTo ? s.movingTo + ' at ' + s.movingMph + ' mph' : 'Stationary'],
    ];
    if (s.basin === 'al') {
      rows.push(['Forecast cone', s.inCone ? 'Miami is INSIDE the cone' : 'Miami is outside the cone']);
      if (s.closest) rows.push(['Closest approach', num(s.closest.miles) + ' mi' + (s.closest.at ? ', ' + when(s.closest.at) : '')]);
    }
    if (s.pressure) rows.push(['Pressure', s.pressure + ' mb']);
    return '<div class="hx-storm' + (s.threat ? ' ' + s.threat : '') + (s.category ? ' hu' : '') + '">' +
      '<div class="hx-name"><b>' + esc(s.name) + '</b><span>' + esc(s.className) + '</span>' +
        (s.category ? '<i class="hx-cat">' + s.category + '</i>' : '') + '</div>' +
      '<div class="hx-rows">' + rows.map(function (r) {
        return '<div><span>' + r[0] + '</span><b>' + esc(r[1]) + '</b></div>';
      }).join('') + '</div>' +
      '<p class="hx-foot">Advisory ' + esc(s.advisory || '–') + ' · updated ' + esc(when(s.updated ? Date.parse(s.updated) : 0)) +
        (s.trackError ? ' · forecast track unavailable right now' : '') + '</p>' +
    '</div>';
  }

  function renderStorms() {
    var host = d.getElementById('hx-panel');
    if (!host) return;
    if (!storms || !storms.ok) {
      host.innerHTML = '<div class="card"><h2>Hurricanes</h2><p class="sub">The National Hurricane Center could not be reached' +
        (storms && storms.error ? ' (' + esc(storms.error) + ')' : '') + '. It will be tried again shortly.</p></div>';
      return;
    }
    var atl = storms.storms.filter(function (s) { return s.basin === 'al'; });
    var other = storms.storms.filter(function (s) { return s.basin !== 'al'; });
    var t = storms.threat;
    var html = '';

    html += t
      ? '<div class="hx-status ' + esc(t.level) + '"><b>' + esc(t.title) + '</b><span>' + esc(t.detail) + '</span></div>'
      : '<div class="hx-status clear"><b>No storms are headed for Miami</b><span>' +
          (atl.length ? atl.length + ' active in the Atlantic, none forecast to come near here.' : 'The Atlantic is quiet right now.') +
        '</span></div>';

    (storms.alerts || []).forEach(function (a) {
      html += '<div class="wx-alert"><b>' + esc(a.event) + '</b><span>' + esc(a.headline || '') + '</span>' +
        (a.instruction ? '<p>' + esc(a.instruction) + '</p>' : '') + '</div>';
    });

    html += '<div class="card"><h2>Atlantic</h2>' +
      (atl.length ? '<div class="hx-list">' + atl.map(stormCard).join('') + '</div>'
                  : '<p class="sub">No active storms. The season runs June 1 to November 30.</p>') + '</div>';

    if (other.length) {
      html += '<div class="card"><h2>Elsewhere</h2><p class="sub">Pacific storms. They cannot reach Miami, listed for completeness.</p>' +
        '<div class="hx-other">' + other.map(function (s) {
          return '<div><b>' + esc(s.name) + '</b><span>' + esc(s.className) + (s.category ? ' · Cat ' + s.category : '') +
            ' · ' + s.mph + ' mph · ' + esc(s.basinName) + '</span></div>';
        }).join('') + '</div></div>';
    }

    html += '<p class="wx-foot">Checked against Miami (33155) · updated ' + esc(when(storms.fetchedAt)) +
      ' · National Hurricane Center and National Weather Service</p>';
    host.innerHTML = html;
  }

  // ---------------------------------------------------------- garbage tab

  function addressForm(current, error) {
    return '<div class="card"><h2>' + (current ? 'Change address' : 'Set up pickup reminders') + '</h2>' +
      '<p class="sub">Your street address is looked up once on Miami-Dade County\'s collection map to find your ' +
      'garbage and recycling days. It stays on this frame.</p>' +
      '<form class="gb-form">' +
        '<input type="text" name="address" autocomplete="street-address" placeholder="1234 SW 56th St, Miami, FL 33155" value="' + esc(current || '') + '">' +
        '<button type="submit" class="btn primary">Look up</button>' +
        (current ? '<button type="button" class="btn gb-cancel">Cancel</button>' : '') +
      '</form>' +
      (error ? '<p class="gb-err">' + esc(error) + '</p>' : '') +
      '<p class="sub gb-tip">Easiest from your phone: open this page at http://photoframe.local on the same wi-fi.</p></div>';
  }

  function renderBins(error) {
    var host = d.getElementById('gb-panel');
    if (!host) return;
    if (!bins) { host.innerHTML = '<div class="card"><p class="sub">Loading…</p></div>'; return; }
    if (!bins.configured || editingAddress) {
      host.innerHTML = addressForm(bins.configured ? bins.address : '', error);
      wireForm(host);
      return;
    }
    var html = '';
    var r = bins.reminder;
    if (r) html += '<div class="gb-now' + (r.recycling ? ' recycle' : '') + '">' + ICON.bin + '<b>' + esc(r.text) + '</b></div>';

    function tile(label, ymd, cls) {
      if (!ymd) return '<div class="gb-tile ' + cls + '"><span>' + label + '</span><b>Not on a route</b></div>';
      var n = Math.round((new Date(ymd + 'T00:00') - new Date(new Date().toDateString())) / 86400000);
      return '<div class="gb-tile ' + cls + '"><span>' + label + '</span><b>' + rel(n) + '</b><i>' + shortDate(ymd) + '</i></div>';
    }
    html += '<div class="gb-tiles">' + tile('Next garbage', bins.nextGarbage, 'garbage') +
      tile('Next recycling', bins.nextRecycling, 'recycle') + '</div>';

    html += '<div class="card"><h2>Coming up</h2><p class="sub">Garbage every ' +
      esc((bins.garbageDays || []).join(' and ') || '–') +
      (bins.recycling ? ' · Recycling every ' + esc(bins.recycling.every) + ' ' + esc(bins.recycling.day) : '') +
      '</p><div class="gb-list">' + (bins.upcoming || []).map(function (e) {
        return '<div class="gb-row"><span class="gb-d">' + shortDate(e.date) + '</span>' +
          '<span class="gb-rel">' + rel(e.inDays) + '</span>' +
          '<span class="gb-tags">' + (e.garbage ? '<i class="garbage">Garbage</i>' : '') +
            (e.recycling ? '<i class="recycle">Recycling</i>' : '') + '</span>' +
          (e.notes.length ? '<span class="gb-note">' + esc(e.notes.join(', ')) + '</span>' : '') +
        '</div>';
      }).join('') + '</div></div>';

    html += '<p class="wx-foot">' + esc(bins.address) + ' · <a href="#" class="gb-change">Change address</a>' +
      ' · Miami-Dade County Department of Solid Waste Management. Holiday changes other than Christmas are not shown.</p>';
    host.innerHTML = html;
    var ch = host.querySelector('.gb-change');
    if (ch) ch.addEventListener('click', function (e) { e.preventDefault(); editingAddress = true; renderBins(); });
  }

  function wireForm(host) {
    var form = host.querySelector('.gb-form');
    if (!form) return;
    var cancel = host.querySelector('.gb-cancel');
    if (cancel) cancel.addEventListener('click', function () { editingAddress = false; renderBins(); });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var btn = form.querySelector('button[type=submit]');
      var address = form.address.value;
      btn.disabled = true; btn.textContent = 'Looking up…';
      PF.post('/api/garbage', { address: address }).then(function (s) {
        bins = s; editingAddress = false; renderBins(); renderNotices();
        PF.toast('Pickup days found', 'ok');
      }).catch(function (err) {
        renderBins(err.message);
        var input = d.querySelector('#gb-panel input[name=address]');
        if (input) input.value = address;
      });
    });
  }

  // ------------------------------------------------------------------ data

  function load() {
    PF.get('/api/hurricanes').then(function (s) { storms = s; renderStorms(); renderNotices(); }).catch(function () {});
    PF.get('/api/garbage').then(function (s) {
      bins = s;
      // Do not redraw over somebody typing an address.
      if (!editingAddress && !(d.activeElement && d.activeElement.name === 'address')) renderBins();
      renderNotices();
    }).catch(function () {});
  }

  function start() {
    var notes = d.getElementById('ss-notices');
    if (notes) {
      notes.addEventListener('click', function (e) {
        var n = e.target.closest && e.target.closest('.ss-note');
        if (!n) return;
        e.stopPropagation();
        openTab(n.getAttribute('data-tab'));
        PF.control('stop');
      });
    }
    ['hurricanes', 'garbage'].forEach(function (t) {
      var b = d.querySelector('.tabs button[data-tab="' + t + '"]');
      if (b) b.addEventListener('click', load);
    });
    load();
    setInterval(load, POLL_MS);
  }

  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', start);
  else start();
})(window, document);
