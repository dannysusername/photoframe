/* The management UI. Same markup on a phone and on the frame's own monitor. */
(function (w) {
  'use strict';

  var Admin = {};
  var el = function (id) { return document.getElementById(id); };

  var state = null;
  var settings = null;
  var albums = [];
  var photos = [];
  var photoIds = new Set();    // every id currently rendered; the dedupe key
  var totalPhotos = 0;
  var cursor = null;           // keyset cursor for the NEXT page
  var hasMore = false;
  var loadingPage = false;     // one page request in flight at a time
  var pageToken = 0;           // a reset invalidates any append still in flight
  var pendingNew = 0;          // photos that arrived but are deliberately not shown yet
  var PAGE = 120;
  // The one filter the grid is showing. The same shape the server stores as the
  // slideshow's play_filter, so "Start Slideshow" is a straight hand-off.
  var filter = {};
  var sortKey = 'taken';
  var sortDir = 'desc';
  var facets = { albums: [], years: [], months: [], locations: [] };
  var selected = new Set();
  var lastTapped = null;       // anchor for shift-tap range selection
  var uploading = false;
  var activeBatchId = null;

  var VIDEO_EXT = /\.(mp4|mov|m4v|avi|mkv|webm|3gp|3g2|hevc|mpg|mpeg|wmv|flv|mts|m2ts|ts|vob|ogv|asf|rm|rmvb|divx|qt)$/i;

  // ------------------------------------------------------------------- init

  Admin.init = function () {
    // Tabs
    document.querySelectorAll('.tabs button').forEach(function (b) {
      b.addEventListener('click', function () {
        document.querySelectorAll('.tabs button').forEach(function (x) {
          x.setAttribute('aria-selected', String(x === b));
        });
        document.querySelectorAll('.panel').forEach(function (p) {
          p.classList.toggle('active', p.id === 'panel-' + b.dataset.tab);
        });
        if (b.dataset.tab === 'settings') { Admin.loadDisk(); Admin.startPerf(); }
        else Admin.stopPerf();
        // The export must reflect the filter as it is now, not as it was when
        // the page loaded.
        if (b.dataset.tab === 'metadata') Admin.loadMetadata();
        Admin.ping();
      });
    });

    // Start plays what is on screen. Filter and start travel in one request so
    // the playlist cannot be built from the previous selection.
    el('btn-start').addEventListener('click', function () {
      PF.post('/api/control/start', { filter: filter })
        .then(function () { return Admin.loadSettings(); })
        .catch(function (e) { PF.toast(e.message, 'err'); });
      Admin.ping();
    });
    el('btn-stop').addEventListener('click', function () { PF.control('stop'); Admin.ping(); });
    el('btn-next').addEventListener('click', function () { PF.control('next'); Admin.ping(); });
    el('btn-prev').addEventListener('click', function () { PF.control('prev'); Admin.ping(); });
    el('btn-pause').addEventListener('click', function () { PF.control('toggle-pause'); Admin.ping(); });

    el('btn-exit-desktop').addEventListener('click', function () { w.PFApp.confirmExitToDesktop(); });
    [el('btn-relaunch'), el('btn-relaunch-2')].forEach(function (b) {
      b.addEventListener('click', function () { Admin.relaunch(); });
    });

    Admin.initUpload();
    Admin.initAlbums();
    Admin.initSettings();
    Admin.initFilters();
    Admin.initMetadata();

    // Any interaction at all pushes back the idle auto-return.
    ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (ev) {
      document.getElementById('admin-view').addEventListener(ev, function () { Admin.pingThrottled(); }, { passive: true });
    });

    el('btn-more').addEventListener('click', function () { Admin.loadPhotos(true); });
    el('sel-all-matching').addEventListener('click', Admin.selectAllMatching);
    el('sel-none').addEventListener('click', function () {
      selected.clear();
      lastTapped = null;
      Admin.syncTileSelection();
    });
    el('sel-json').addEventListener('click', function () {
      Admin.showDetails(Array.from(selected));
    });
    el('grid-new').addEventListener('click', function () {
      pendingNew = 0;
      Admin.loadPhotos(false);
      Admin.ping();
    });
    el('sel-delete').addEventListener('click', Admin.deleteSelected);
    el('sel-assign').addEventListener('click', Admin.assignSelected);
    el('sel-remove').addEventListener('click', Admin.removeFromAlbum);
  };

  // --------------------------------------------------------------- activity

  var lastPing = 0;
  Admin.ping = function () {
    lastPing = Date.now();
    PF.post('/api/activity').catch(function () {});
  };
  Admin.pingThrottled = function () {
    if (Date.now() - lastPing > 5000) Admin.ping();
  };

  // ------------------------------------------------------------------ state

  Admin.applyState = function (s) {
    state = s;
    var playing = s.view === 'slideshow';
    el('btn-start').classList.toggle('hidden', playing);
    el('nowplaying').classList.toggle('hidden', !playing);
    if (playing) {
      el('np-sub').textContent = s.count
        ? ('Photo ' + (s.index + 1) + ' of ' + s.count + (s.paused ? ' · paused' : ''))
        : 'No photos in the library yet';
      el('btn-pause').innerHTML = s.paused ? '&#9654; Resume' : '&#10074;&#10074; Pause';
    }
    el('btn-start').disabled = false;
    var lib = (typeof s.libraryCount === 'number') ? s.libraryCount : totalPhotos;
    el('count-pill').textContent = PF.plural(lib || 0, 'photo');
    if (s.addresses) Admin.renderAddresses(s.addresses);
  };

  /**
   * The two ways in, on the Settings tab.
   *
   * Worth existing at all because the frame has answered to a name since the
   * day it was set up and nothing ever said so - the address was only ever
   * shown as a number, on the one screen that appears when the library is
   * empty.
   */
  Admin.renderAddresses = function (a) {
    [['addr-name', a.name], ['addr-ip', a.ip]].forEach(function (pair) {
      var node = el(pair[0]);
      if (!node) return;
      var url = pair[1];
      node.classList.toggle('hidden', !url);
      if (!url) return;
      node.textContent = url;
      if (node.dataset.wired) return;
      node.dataset.wired = '1';
      node.addEventListener('click', function () {
        copyText(node.textContent).then(function () {
          PF.toast('Copied ' + node.textContent, 'ok');
        }).catch(function () {
          // Plain http on a LAN is not a secure context, so there may be no
          // clipboard at all. Select it instead of claiming success.
          var r = document.createRange();
          r.selectNodeContents(node);
          var sel = w.getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
          PF.toast('Could not reach the clipboard — the address is selected.', 'err', 6000);
        });
      });
    });
  };

  Admin.setConnected = function (on) {
    var pill = el('conn-pill');
    pill.classList.toggle('offline', !on);
    el('conn-text').textContent = on ? 'Connected' : 'Reconnecting…';
  };

  // ----------------------------------------------------------------- photos

  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
                'July', 'August', 'September', 'October', 'November', 'December'];

  /** The filter as URL parameters. One spelling, used for requests and the address bar. */
  function filterParams() {
    var p = [];
    if (filter.unassigned) p.push(['album', 'none']);
    else if (filter.albums && filter.albums.length) p.push(['album', filter.albums.join(',')]);
    if (filter.year) p.push(['year', filter.year]);
    if (filter.month) p.push(['month', filter.month]);
    if (filter.from) p.push(['from', filter.from]);
    if (filter.to) p.push(['to', filter.to]);
    if (filter.location) p.push(['location', filter.location]);
    if (filter.q) p.push(['q', filter.q]);
    return p;
  }

  /** The query string for the current filter and sort. */
  function photoQuery(extra) {
    var parts = ['limit=' + PAGE, 'sort=' + sortKey, 'dir=' + sortDir];
    filterParams().forEach(function (kv) {
      parts.push(kv[0] + '=' + encodeURIComponent(kv[1]));
    });
    if (extra) parts.push(extra);
    return '/api/photos?' + parts.join('&');
  }

  /** How many filters are active, counted the way the chips below display them. */
  function filterCount() {
    var n = 0;
    if (filter.unassigned || (filter.albums && filter.albums.length)) n++;
    if (filter.year) n++;                 // a month only ever narrows its year
    if (filter.from || filter.to) n++;
    if (filter.location) n++;
    if (filter.q) n++;
    return n;
  }

  function albumName(id) {
    for (var i = 0; i < facets.albums.length; i++) {
      if (facets.albums[i].id === id) return facets.albums[i].name;
    }
    return 'album ' + id;
  }

  // ------------------------------------------------------------ URL round-trip

  /**
   * The filter lives in the address bar, so a refresh - or the frame rebooting
   * with the page still open on a phone - comes back to the same view.
   */
  function readFilterFromUrl() {
    var p = new URLSearchParams(location.search);
    var f = {};
    var album = p.get('album');
    if (album === 'none') f.unassigned = true;
    else if (album) {
      var ids = album.split(',').map(Number).filter(function (n) { return n > 0; });
      if (ids.length) f.albums = ids;
    }
    ['year', 'month'].forEach(function (k) {
      var v = parseInt(p.get(k), 10);
      if (v) f[k] = v;
    });
    ['from', 'to', 'location', 'q'].forEach(function (k) {
      var v = p.get(k);
      if (v) f[k] = v;
    });
    if (f.month && !f.year) delete f.month;
    filter = f;
    if (p.get('sort')) sortKey = p.get('sort');
    if (p.get('dir')) sortDir = p.get('dir');
  }

  function writeFilterToUrl() {
    var p = new URLSearchParams(location.search);
    ['album', 'year', 'month', 'from', 'to', 'location', 'q', 'sort', 'dir']
      .forEach(function (k) { p.delete(k); });
    filterParams().forEach(function (kv) { p.set(kv[0], kv[1]); });
    if (sortKey !== 'taken') p.set('sort', sortKey);
    if (sortDir !== 'desc') p.set('dir', sortDir);
    var qs = p.toString();
    // replaceState, not pushState: filtering is not a place in history, and a
    // Back button that walks every keystroke of a filename search is a trap.
    history.replaceState(null, '', location.pathname + (qs ? '?' + qs : ''));
  }

  // ------------------------------------------------------------ filter panel

  Admin.initFilters = function () {
    el('filter-toggle').addEventListener('click', function () {
      var open = el('filterpanel').hidden;
      Admin.setFilterPanel(open);
      try { localStorage.setItem('pf.filters.open', open ? '1' : '0'); } catch (e) {}
      Admin.ping();
    });

    el('f-album').addEventListener('change', function () {
      var v = this.value;
      delete filter.albums; delete filter.unassigned;
      if (v === 'none') filter.unassigned = true;
      else if (v) filter.albums = [parseInt(v, 10)];
      Admin.applyFilter();
    });
    el('f-year').addEventListener('change', function () {
      var v = parseInt(this.value, 10);
      if (v) filter.year = v; else { delete filter.year; delete filter.month; }
      Admin.applyFilter();
    });
    el('f-month').addEventListener('change', function () {
      var v = parseInt(this.value, 10);
      if (v) filter.month = v; else delete filter.month;
      // A month on its own has no meaning; the server drops it, so say so here.
      if (filter.month && !filter.year) delete filter.month;
      Admin.applyFilter();
    });
    el('f-location').addEventListener('change', function () {
      if (this.value) filter.location = this.value; else delete filter.location;
      Admin.applyFilter();
    });
    el('f-from').addEventListener('change', function () {
      if (this.value) filter.from = this.value; else delete filter.from;
      Admin.applyFilter();
    });
    el('f-to').addEventListener('change', function () {
      if (this.value) filter.to = this.value; else delete filter.to;
      Admin.applyFilter();
    });

    // Typing a filename should not fire a request per keystroke.
    var qTimer = null;
    el('f-q').addEventListener('input', function () {
      var v = this.value.trim();
      if (qTimer) clearTimeout(qTimer);
      qTimer = setTimeout(function () {
        qTimer = null;
        if (v) filter.q = v; else delete filter.q;
        Admin.applyFilter();
      }, 300);
    });

    el('f-sort').addEventListener('change', function () { sortKey = this.value; Admin.applyFilter(); });
    el('f-dir').addEventListener('change', function () { sortDir = this.value; Admin.applyFilter(); });
    el('f-clear').addEventListener('click', function () { Admin.clearFilters(); });

    el('btn-play-all').addEventListener('click', function () {
      Admin.choosePlayback({});
    });

    var open = true;
    try {
      var stored = localStorage.getItem('pf.filters.open');
      open = stored === null ? w.matchMedia('(min-width: 700px)').matches : stored === '1';
    } catch (e) { open = w.matchMedia('(min-width: 700px)').matches; }
    Admin.setFilterPanel(open);
  };

  Admin.setFilterPanel = function (open) {
    el('filterpanel').hidden = !open;
    el('filter-toggle').setAttribute('aria-expanded', String(!!open));
  };

  Admin.clearFilters = function () {
    filter = {};
    return Admin.applyFilter();
  };

  /** A filter change always starts paging again from the top. */
  Admin.applyFilter = function () {
    selected.clear();
    pendingNew = 0;
    cursor = null;
    writeFilterToUrl();
    Admin.renderFilterControls();
    Admin.ping();
    return Admin.loadPhotos(false);
  };

  Admin.loadFacets = function () {
    return PF.get('/api/facets').then(function (f) {
      facets = f;
      albums = f.albums || [];
      Admin.renderAlbums();
      Admin.renderFilterControls();
      Admin.renderPlaySelection();
    }).catch(function () {});
  };

  /** Repopulate the pickers with what the library actually contains. */
  Admin.renderFilterControls = function () {
    function fill(sel, options, value) {
      var keep = options.slice();
      sel.textContent = '';
      keep.forEach(function (o) {
        sel.appendChild(PF.el('option', { value: o.value, text: o.label }));
      });
      sel.value = value === null || value === undefined ? '' : String(value);
      // A stored value the library no longer offers (an album that was deleted,
      // a year whose last photo was removed) must not silently select item one.
      if (sel.value !== (value === null || value === undefined ? '' : String(value))) sel.value = '';
    }

    fill(el('f-album'),
      [{ value: '', label: 'All albums' }, { value: 'none', label: 'Not in an album' }]
        .concat((facets.albums || []).map(function (a) {
          return { value: String(a.id), label: a.name + ' (' + a.count + ')' };
        })),
      filter.unassigned ? 'none' : (filter.albums && filter.albums.length ? filter.albums[0] : ''));

    fill(el('f-year'),
      [{ value: '', label: 'Any year' }].concat((facets.years || []).map(function (y) {
        return { value: String(y.year), label: y.year + ' (' + y.count + ')' };
      })),
      filter.year);

    // Months are those present in the chosen year, so the picker never offers a
    // month that would come back empty.
    var monthsFor = (facets.months || []).filter(function (m) {
      return !filter.year || m.year === filter.year;
    });
    var seen = {};
    var monthOpts = [{ value: '', label: 'Any month' }];
    monthsFor.forEach(function (m) {
      if (seen[m.month]) return;
      seen[m.month] = true;
      monthOpts.push({ value: String(m.month), label: MONTHS[m.month - 1] });
    });
    monthOpts = monthOpts.slice(0, 1).concat(monthOpts.slice(1).sort(function (a, b) {
      return Number(a.value) - Number(b.value);
    }));
    fill(el('f-month'), monthOpts, filter.month);
    el('f-month').disabled = !filter.year;

    fill(el('f-location'),
      [{ value: '', label: 'Anywhere' }].concat((facets.locations || []).map(function (l) {
        return { value: l.name, label: l.name + ' (' + l.count + ')' };
      })),
      filter.location);
    el('f-location').disabled = !(facets.locations || []).length;

    el('f-from').value = filter.from || '';
    el('f-to').value = filter.to || '';
    if (el('f-q').value.trim() !== (filter.q || '')) el('f-q').value = filter.q || '';
    el('f-sort').value = sortKey;
    el('f-dir').value = sortDir;

    var n = filterCount();
    el('filter-badge').textContent = String(n);
    el('filter-badge').classList.toggle('hidden', n === 0);

    Admin.renderActiveFilters();
  };

  /** The chips that say, in words, what is currently narrowing the grid. */
  Admin.renderActiveFilters = function () {
    var host = el('active-filters');
    host.textContent = '';
    var chips = [];

    function chip(label, clear) {
      chips.push(PF.el('button', {
        class: 'afchip', type: 'button', title: 'Remove this filter',
        onclick: function () { clear(); return Admin.applyFilter(); },
      }, [document.createTextNode(label), PF.el('span', { class: 'x', text: '\u00d7' })]));
    }

    if (filter.unassigned) chip('Not in an album', function () { delete filter.unassigned; });
    else if (filter.albums && filter.albums.length) {
      chip(filter.albums.map(albumName).join(', '), function () { delete filter.albums; });
    }
    if (filter.year) {
      chip(filter.month ? MONTHS[filter.month - 1] + ' ' + filter.year : String(filter.year),
        function () { delete filter.year; delete filter.month; });
    }
    if (filter.from || filter.to) {
      chip((filter.from || 'any') + ' \u2192 ' + (filter.to || 'any'),
        function () { delete filter.from; delete filter.to; });
    }
    if (filter.location) chip(filter.location, function () { delete filter.location; });
    if (filter.q) chip('name contains "' + filter.q + '"', function () { delete filter.q; });

    host.classList.toggle('hidden', chips.length === 0);
    if (!chips.length) return;
    host.appendChild(PF.el('span', { class: 'lead', text: 'Showing only:' }));
    chips.forEach(function (c) { host.appendChild(c); });
    host.appendChild(PF.el('button', {
      class: 'afclear', type: 'button', text: 'Clear all',
      onclick: function () { Admin.clearFilters(); },
    }));
  };

  /** Plain words for whatever the slideshow is set to play. */
  Admin.describeFilter = function (f) {
    if (!f) return 'Everything in the library';
    var bits = [];
    if (f.unassigned) bits.push('photos in no album');
    else if (f.albums && f.albums.length) bits.push(f.albums.map(albumName).join(', '));
    if (f.year) bits.push(f.month ? MONTHS[f.month - 1] + ' ' + f.year : String(f.year));
    if (f.from || f.to) bits.push((f.from || 'the beginning') + ' to ' + (f.to || 'now'));
    if (f.location) bits.push(f.location);
    if (f.q) bits.push('filenames containing "' + f.q + '"');
    return bits.length ? bits.join(' \u00b7 ') : 'Everything in the library';
  };

  Admin.renderPlaySelection = function () {
    var host = el('play-selection');
    if (!host || !settings) return;
    host.textContent = Admin.describeFilter(settings.play_filter);
    var current = settings.play_filter || {};
    var all = !Object.keys(current).length;
    el('btn-play-all').setAttribute('aria-pressed', String(all));
    el('btn-play-all').classList.toggle('primary', all);
    var choices = el('play-albums');
    choices.textContent = '';
    albums.forEach(function (a) {
      var chosen = Object.keys(current).length === 1 && current.albums &&
        current.albums.length === 1 && current.albums[0] === a.id;
      choices.appendChild(PF.el('button', {
        type: 'button', class: 'btn' + (chosen ? ' primary' : ''),
        'aria-pressed': String(!!chosen),
        text: a.name + ' (' + a.count + ')',
        onclick: function () { Admin.choosePlayback({ albums: [a.id] }); },
      }));
    });
  };

  Admin.choosePlayback = function (next) {
    Admin.ping();
    return PF.patch('/api/settings', { play_filter: next }).then(function (s) {
      settings = s;
      Admin.renderSettings();
      Admin.renderPlaySelection();
      // Start uses the Photos filter. Keep it aligned with this explicit choice.
      filter = next;
      return Admin.applyFilter();
    }).then(function () {
      PF.toast('What plays: ' + Admin.describeFilter(next), 'ok');
    }).catch(function (e) { PF.toast(e.message, 'err'); });
  };

  /**
   * Load a page.
   *
   *   loadPhotos(false)  start again from the top (filter changed, user asked)
   *   loadPhotos(true)   append the next page at the cursor
   *
   * Guarded three ways, because all three actually happen while photos are
   * uploading: only one request is ever in flight (rapid Load More taps
   * collapse into one), a reset invalidates any append still on the wire, and
   * every id is deduped on append so a photo can never be rendered twice.
   */
  Admin.loadPhotos = function (append, depth) {
    if (loadingPage) return Promise.resolve();
    if (append && !hasMore) return Promise.resolve();
    if (!append) { cursor = null; pageToken++; }
    var myToken = pageToken;

    loadingPage = true;
    setMoreBusy(true);
    var url = photoQuery(append && cursor ? 'cursor=' + encodeURIComponent(cursor) : null);

    return PF.get(url).then(function (r) {
      // A reset landed while this page was in flight: its rows belong to a
      // filter the user has already moved on from.
      if (myToken !== pageToken) return;

      if (!append) { photos = []; photoIds = new Set(); pendingNew = 0; }
      var from = photos.length;
      r.photos.forEach(function (p) {
        if (photoIds.has(p.id)) return;
        photoIds.add(p.id);
        photos.push(p);
      });
      totalPhotos = r.total;
      cursor = r.nextCursor;
      hasMore = !!r.hasMore;

      if (append) Admin.appendTiles(from); else Admin.renderGrid();
      Admin.renderGridMeta();

      // Every row on that page was already on screen. That should not happen
      // with a keyset cursor, but if it ever does, Load More must still make
      // progress rather than looking dead.
      if (append && photos.length === from && hasMore && (depth || 0) < 3) {
        loadingPage = false;
        setMoreBusy(false);
        return Admin.loadPhotos(true, (depth || 0) + 1);
      }
    }).catch(function (e) {
      if (myToken !== pageToken) return;
      if (e.code === 'stale_cursor' || e.code === 'bad_cursor') {
        // The set moved under us. Start clean rather than showing a mix.
        cursor = null;
        loadingPage = false;
        return Admin.loadPhotos(false);
      }
      PF.toast(e.message, 'err');
    }).then(function (r) {
      loadingPage = false;
      setMoreBusy(false);
      return r;
    });
  };

  function setMoreBusy(busy) {
    var b = el('btn-more');
    b.disabled = !!busy;
    b.textContent = busy ? 'Loading…' : 'Load more';
  }

  /** Build one grid tile. */
  /**
   * The tooltip on a tile. For a corrected photo it names both dates, so the
   * correction can be checked against what the camera actually recorded
   * without opening anything.
   */
  function tileTitle(p) {
    var lines = [p.original_name || 'Photo'];
    if (p.effective_date) lines.push('Shown: ' + p.effective_date.slice(0, 10));
    if (p.date_source === 'corrected') {
      lines.push('Camera said: ' + (p.taken_at ? p.taken_at.slice(0, 10) : 'nothing'));
    }
    if (p.display_location) lines.push(p.display_location);
    return lines.join('\n');
  }

  /**
   * Extend the selection from the last photo tapped to this one.
   *
   * Anchored on the last tap rather than on the lowest selected id, because
   * that is what "shift-click" means everywhere else, and because the grid's
   * order is the user's order - date, name, whatever they sorted by - not id
   * order.
   */
  function selectRangeTo(id) {
    var from = photos.findIndex(function (x) { return x.id === lastTapped; });
    var to = photos.findIndex(function (x) { return x.id === id; });
    if (from < 0 || to < 0) { selected.add(id); return; }
    if (from > to) { var t = from; from = to; to = t; }
    for (var i = from; i <= to; i++) selected.add(photos[i].id);
  }

  function makeTile(p) {
    var img = PF.el('img', {
      src: '/img/thumb/' + p.id + '.jpg',
      alt: p.original_name || 'Photo',
      loading: 'lazy',
      decoding: 'async',
      width: 400, height: 400,
    });
    var tile = PF.el('button', {
      class: 'tile',
      type: 'button',
      'data-id': String(p.id),
      'aria-pressed': String(selected.has(p.id)),
      title: tileTitle(p),
      onclick: function (e) {
        // Shift extends from the last photo tapped. Selecting forty photos one
        // tap at a time was the thing that made filing a trip a chore.
        if (e.shiftKey && lastTapped !== null && lastTapped !== p.id) {
          selectRangeTo(p.id);
          Admin.syncTileSelection();
        } else {
          if (selected.has(p.id)) selected.delete(p.id); else selected.add(p.id);
          tile.setAttribute('aria-pressed', String(selected.has(p.id)));
          Admin.renderSelbar();
        }
        lastTapped = p.id;
      },
    }, [
      img,
      // A thumbnail that will not load (deleted mid-page, or a bad derivative)
      // becomes a labelled placeholder. The tile keeps its reserved square, so
      // one missing image never reflows the grid around it.
      PF.el('span', { class: 'broken', 'aria-hidden': 'true' }, [
        PF.el('span', { class: 'ico', text: '\u2298' }),
        PF.el('span', { class: 'nm', text: p.original_name || 'Photo' }),
      ]),
      PF.el('span', { class: 'mark', text: selected.has(p.id) ? '\u2713' : '' }),
      // A corrected date is worth being able to spot at a glance: a wrong
      // correction is otherwise invisible, because the corrected date is the
      // one shown everywhere.
      p.date_source === 'corrected'
        ? PF.el('span', { class: 'fixed', 'aria-hidden': 'true', text: 'date fixed' })
        : null,
    ]);
    img.addEventListener('error', function () { tile.classList.add('is-broken'); });

    // Opening a photo and selecting it are different intentions, so they are
    // different targets. A button inside a button is not valid markup, which is
    // why the tile lives in a cell alongside this one rather than inside it.
    var peek = PF.el('button', {
      class: 'peek',
      type: 'button',
      title: 'Open ' + (p.original_name || 'this photo'),
      'aria-label': 'Open ' + (p.original_name || 'this photo'),
      text: '\u2922',
      onclick: function (e) {
        e.stopPropagation();
        Admin.openPhoto(p.id);
      },
    });

    return PF.el('div', { class: 'cell' }, [tile, peek]);
  }

  Admin.renderGrid = function () {
    var grid = el('photogrid');
    grid.textContent = '';
    Admin.appendTiles(0);
    Admin.renderSelbar();
  };

  /** Append tiles for photos[from..] without touching the ones already drawn. */
  Admin.appendTiles = function (from) {
    var grid = el('photogrid');
    var frag = document.createDocumentFragment();
    for (var i = from; i < photos.length; i++) frag.appendChild(makeTile(photos[i]));
    grid.appendChild(frag);
  };


  /** Counters, empty state and the Load More button. */
  Admin.renderGridMeta = function () {
    var filtered = filterCount() > 0;
    el('grid-empty').classList.toggle('hidden', photos.length > 0);
    if (filtered) {
      el('grid-empty').querySelector('.big').textContent = 'No photos match these filters';
      el('grid-empty').querySelector('div:last-child').textContent =
        'Try removing one of the filters above, or clear them all.';
    } else {
      el('grid-empty').querySelector('.big').textContent = 'No photos here yet';
      el('grid-empty').querySelector('div:last-child').textContent =
        'Add some with the button above and they will appear in seconds.';
    }
    el('grid-count').textContent = totalPhotos
      ? ((filtered ? PF.plural(totalPhotos, 'photo') + ' match \u00b7 showing ' + photos.length
                   : 'Showing ' + photos.length + ' of ' + PF.plural(totalPhotos, 'photo')))
      : (filtered ? '0 photos match' : '');
    el('btn-more').classList.toggle('hidden', !hasMore);
    Admin.renderNewBanner();
  };

  /**
   * Photos that arrived after the grid was drawn are announced, never spliced
   * in. Re-sorting a grid the user is scrolling through - or shifting the rows
   * under a half-made selection - is exactly the behaviour this replaces.
   */
  Admin.renderNewBanner = function () {
    var b = el('grid-new');
    if (!b) return;
    b.classList.toggle('hidden', pendingNew <= 0);
    if (pendingNew > 0) {
      b.textContent = pendingNew === 1
        ? '1 new photo \u2014 tap to show it'
        : pendingNew + ' new photos \u2014 tap to show them';
    }
  };

  /**
   * Something changed the library (an upload finished, another phone deleted
   * something). Refresh the cheap things immediately, and count what is new at
   * the head of the current view without disturbing the grid.
   */
  Admin.checkForNew = function () {
    var myToken = pageToken;
    return PF.get(photoQuery(null)).then(function (r) {
      if (myToken !== pageToken) return;
      var unseen = 0;
      r.photos.forEach(function (p) { if (!photoIds.has(p.id)) unseen++; });
      // Photos can also land at the tail (oldest-first ordering), where the head
      // page cannot see them; the total catches those.
      pendingNew = Math.max(unseen, Math.max(0, r.total - totalPhotos));
      totalPhotos = r.total;
      if (!photos.length && r.photos.length) {
        // Nothing on screen yet: there is no scroll position to protect, so
        // just show them.
        pendingNew = 0;
        return Admin.loadPhotos(false);
      }
      Admin.renderGridMeta();
    }).catch(function () {});
  };

  Admin.renderSelbar = function () {
    var n = selected.size;
    el('selbar').classList.toggle('hidden', n === 0);
    el('sel-count').textContent = n + ' selected';
    // Hidden once everything the filter matches is already selected, so it is
    // never a button that does nothing.
    el('sel-all-matching').classList.toggle('hidden', n >= totalPhotos);
    el('sel-all-matching').textContent = 'Select all ' + totalPhotos;
    // "Remove from this album" only makes sense while looking at exactly one.
    var one = soleAlbum();
    el('sel-remove').classList.toggle('hidden', one === null);
    if (one !== null) el('sel-remove').textContent = 'Remove from ' + albumName(one);
    document.querySelectorAll('.tile').forEach(function (t) {
      var mark = t.querySelector('.mark');
      if (mark) mark.textContent = t.getAttribute('aria-pressed') === 'true' ? '\u2713' : '';
    });
  };

  /** Push the selection set onto the tiles already drawn, without redrawing. */
  Admin.syncTileSelection = function () {
    document.querySelectorAll('.tile').forEach(function (t) {
      var on = selected.has(parseInt(t.getAttribute('data-id'), 10));
      t.setAttribute('aria-pressed', String(on));
    });
    Admin.renderSelbar();
  };

  /** The single album the grid is filtered to, or null. */
  function soleAlbum() {
    if (filter.unassigned) return null;
    if (filter.albums && filter.albums.length === 1) return filter.albums[0];
    return null;
  }

  Admin.deleteSelected = function () {
    var ids = Array.from(selected);
    if (!ids.length) return;
    PF.confirm({
      title: 'Delete ' + PF.plural(ids.length, 'photo') + '?',
      body: 'This removes the ' + (ids.length === 1 ? 'photo' : 'photos') +
            ' from the frame for good, including the original file. This cannot be undone.',
      confirmLabel: 'Delete',
      danger: true,
    }).then(function (yes) {
      if (!yes) return;
      PF.del('/api/photos', { ids: ids }).then(function (r) {
        PF.toast(PF.plural(r.deleted, 'photo') + ' deleted', 'ok');
        selected.clear();
        Admin.refreshNow();
      }).catch(function (e) { PF.toast(e.message, 'err'); });
    });
  };

  Admin.assignSelected = function () {
    var ids = Array.from(selected);
    if (!ids.length) return;
    chooseAlbum({
      title: 'Add ' + PF.plural(ids.length, 'photo') + ' to which album?',
      ids: ids,
    }).then(function (albumId) {
      if (!albumId || albumId === 'none') return;
      return PF.post('/api/albums/' + albumId + '/photos', { ids: ids, mode: 'add' })
        .then(function (r) {
          PF.toast(addedMessage(r, albumName(albumId)), r.changed ? 'ok' : null, 6000);
          selected.clear();
          Admin.refreshNow();
        });
    }).catch(function (e) { PF.toast(e.message, 'err'); });
  };

  /**
   * What actually happened, in words. Saying "Added to album" after adding
   * nothing is what made it look as though the same photos could go in twice.
   */
  function addedMessage(r, name) {
    var parts = [];
    if (r.changed) parts.push(PF.plural(r.changed, 'photo') + ' added to ' + name);
    if (r.already) {
      parts.push((r.changed ? r.already : r.already + ' of them') +
                 ' ' + (r.already === 1 ? 'was' : 'were') + ' already there');
    }
    if (r.missing) parts.push(r.missing + ' no longer in the library');
    return parts.join(' · ') || 'Nothing to add';
  }

  /**
   * Select every photo the current filter matches, not just the page on screen.
   * Selecting 786 photos by paging to the end of the grid is not a workflow.
   */
  Admin.selectAllMatching = function () {
    var parts = [];
    filterParams().forEach(function (kv) {
      parts.push(kv[0] + '=' + encodeURIComponent(kv[1]));
    });
    PF.get('/api/photos/ids' + (parts.length ? '?' + parts.join('&') : ''))
      .then(function (r) {
        r.ids.forEach(function (id) { selected.add(id); });
        Admin.syncTileSelection();
        PF.toast(PF.plural(selected.size, 'photo') + ' selected', 'ok');
      })
      .catch(function (e) { PF.toast(e.message, 'err'); });
  };

  Admin.removeFromAlbum = function () {
    var ids = Array.from(selected);
    var one = soleAlbum();
    if (!ids.length || one === null) return;
    PF.confirm({
      title: 'Remove ' + PF.plural(ids.length, 'photo') + ' from "' + albumName(one) + '"?',
      body: 'The ' + (ids.length === 1 ? 'photo stays' : 'photos stay') +
            ' in your library. Only the album grouping is removed.',
      confirmLabel: 'Remove from album',
    }).then(function (yes) {
      if (!yes) return;
      return PF.post('/api/albums/' + one + '/photos', { ids: ids, mode: 'remove' })
        .then(function () {
          PF.toast('Removed from the album', 'ok');
          selected.clear();
          Admin.refreshNow();
        });
    }).catch(function (e) { PF.toast(e.message, 'err'); });
  };

  // ------------------------------------------------------- one photo, up close

  /**
   * Everything the frame knows about one photo, laid out for a person.
   *
   * The server decides what a photo's date and place ARE - this only says which
   * of them is on screen and where it came from, so "why does it say August
   * 15th?" has an answer without opening a terminal.
   */
  function factRows(r) {
    var rows = [
      ['Shown as', r.date_shown, sourceWord(r.date_source)],
      ['Place', r.location_shown || '—', placeWord(r.location_source)],
      ['Camera said', r.camera_date, null],
      ['GPS clock said', r.gps_date, null],
      ['File dated', r.file_date, null],
      ['Added', r.added_to_library, null],
      ['Camera', cameraName(r.exif), null],
      ['Lens', r.exif.lens_model, null],
      ['Exposure', exposureLine(r.exif), null],
      ['Coordinates', r.gps.latitude === null ? null
        : r.gps.latitude.toFixed(6) + ', ' + r.gps.longitude.toFixed(6),
        r.gps.accuracy_m ? '±' + Math.round(r.gps.accuracy_m) + 'm' : null],
      ['Nearest place', r.place.label,
        r.place.distance_km === null ? null : r.place.distance_km + 'km away'],
      ['Timezone', r.place.timezone, null],
      ['File', r.filename, r.format ? r.format.toUpperCase() + ' · ' + PF.bytes(r.bytes) : null],
      ['Size', r.original_width ? r.original_width + ' × ' + r.original_height : null, null],
      ['Albums', (r.albums || []).join(', ') || null, null],
    ];
    return rows.filter(function (row) { return row[1]; });
  }

  /** "Canon PowerShot V1", not "Canon Canon PowerShot V1". */
  function cameraName(x) {
    var make = String(x.make || '').trim();
    var model = String(x.model || '').trim();
    if (!model) return make || null;
    if (!make || model.toLowerCase().indexOf(make.toLowerCase()) === 0) return model;
    return make + ' ' + model;
  }

  function sourceWord(src) {
    return {
      corrected: 'corrected by hand',
      exif: 'from the camera',
      gps: 'from the GPS clock',
      file: 'from the file date',
      uploaded: 'when it was added',
    }[src] || null;
  }

  /** The same idea for a place, where "from the GPS clock" would be nonsense. */
  function placeWord(src) {
    return { corrected: 'typed in by hand', gps: 'from the photo’s coordinates' }[src] || null;
  }

  function exposureLine(x) {
    var bits = [];
    if (x.exposure_time) {
      bits.push(x.exposure_time >= 1 ? x.exposure_time + 's'
                                     : '1/' + Math.round(1 / x.exposure_time) + 's');
    }
    if (x.f_number) bits.push('f/' + x.f_number);
    if (x.iso) bits.push('ISO ' + x.iso);
    if (x.focal_length) bits.push(x.focal_length + 'mm');
    return bits.join('  ·  ') || null;
  }

  /**
   * "The coordinates say somewhere else." Shown only when a photo that knows
   * exactly where it was is displaying a place somebody typed instead - the
   * day-level itinerary label over a photo that knows it was in Berlin.
   */
  function placeNotice(r, onFixed) {
    if (r.location_source !== 'corrected' || !r.place.label) return null;
    if (r.location_shown === r.place.label) return null;
    return PF.el('div', { class: 'notice' }, [
      PF.el('div', {
        text: 'This photo’s own coordinates put it in ' + r.place.label +
              ', ' + r.place.distance_km + 'km from the middle of it. ' +
              'The place shown was typed in.',
      }),
      PF.el('button', {
        class: 'btn small primary', type: 'button', text: 'Use the coordinates',
        onclick: function () {
          PF.post('/api/photos/use-gps-place', { ids: [r.id] }).then(function (res) {
            PF.toast(res.updated ? 'Place taken from the coordinates. Undo it on the Metadata tab.'
                                 : 'Nothing to change.', 'ok', 6000);
            Admin.refreshNow();
            if (onFixed) onFixed();
          }).catch(function (e) { PF.toast(e.message, 'err'); });
        },
      }),
    ]);
  }

  /** The "this camera's clock is wrong" notice, and the one tap that fixes it. */
  function clockNotice(r, onFixed) {
    if (!r.clock_looks_wrong) return null;
    var hours = Math.round(Math.abs(r.clock_offset_minutes) / 60);
    var dir = r.clock_offset_minutes < 0 ? 'behind' : 'ahead of';
    return PF.el('div', { class: 'notice' }, [
      PF.el('div', {
        text: 'The camera clock was about ' + PF.plural(hours, 'hour') + ' ' + dir +
              ' the satellite clock when this was taken. The GPS says ' + r.gps_date + '.',
      }),
      PF.el('button', {
        class: 'btn small primary', type: 'button', text: 'Use the GPS time',
        onclick: function () {
          PF.post('/api/photos/use-gps-date', { ids: [r.id] }).then(function (res) {
            PF.toast(res.updated ? 'Date taken from the GPS clock. Undo it on the Metadata tab.'
                                 : 'Nothing to change.', 'ok', 6000);
            Admin.refreshNow();
            if (onFixed) onFixed();
          }).catch(function (e) { PF.toast(e.message, 'err'); });
        },
      }),
    ]);
  }

  function recordBox(text) {
    var pre = PF.el('pre', { class: 'recordbox', text: text });
    var copy = PF.el('button', {
      class: 'btn small', type: 'button', text: 'Copy JSON',
      onclick: function () {
        copyText(text).then(function () { PF.toast('JSON copied.', 'ok'); })
          .catch(function () {
            // http:// on the LAN is not a secure context, so the clipboard is
            // not available; selecting the text is the honest fallback.
            var range = document.createRange();
            range.selectNodeContents(pre);
            var sel = w.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            PF.toast('Could not reach the clipboard — the JSON is selected, copy it with Ctrl+C.',
                     'err', 7000);
          });
      },
    });
    return { pre: pre, copy: copy };
  }

  /** A modal shell: title, body, and a row of actions. Returns a close(). */
  function sheet(opts) {
    var back = PF.el('div', { class: 'modal-back' });
    var box = PF.el('div', {
      class: 'modal ' + (opts.wide ? 'wide' : ''), role: 'dialog', 'aria-modal': 'true',
    });
    var head = PF.el('div', { class: 'sheet-head' }, [
      PF.el('h3', { text: opts.title }),
      PF.el('button', { class: 'btn small', type: 'button', text: 'Close', onclick: close }),
    ]);
    box.appendChild(head);
    box.appendChild(opts.body);
    if (opts.actions) box.appendChild(opts.actions);
    back.appendChild(box);
    document.getElementById('modal-root').appendChild(back);

    var answered = false;
    function close(wasAnswered) {
      if (back.parentNode) back.parentNode.removeChild(back);
      document.removeEventListener('keydown', onKey);
      // Close, Escape and a tap on the backdrop all mean "I did not choose".
      // A caller waiting on an answer has to hear about that, or it waits for
      // one that is never coming.
      if (wasAnswered === true) answered = true;
      if (!answered && opts.onDismiss) opts.onDismiss();
    }
    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (opts.onKey) opts.onKey(e, close);
    }
    back.addEventListener('click', function (e) { if (e.target === back) close(); });
    document.addEventListener('keydown', onKey);
    return close;
  }

  /**
   * The lightbox. Opening a photo never changes what is selected: the two are
   * different intentions, and losing a half-made selection to a mis-tap is
   * exactly the kind of thing this rework exists to stop.
   */
  Admin.openPhoto = function (id) {
    var at = photos.findIndex(function (p) { return p.id === id; });
    if (at < 0) return;

    var img = PF.el('img', { class: 'lb-img', alt: '' });
    var caption = PF.el('div', { class: 'lb-cap' });
    var facts = PF.el('div', { class: 'facts' });
    var counter = PF.el('span', { class: 'sub' });
    var body = PF.el('div', { class: 'lightbox' }, [
      PF.el('div', { class: 'lb-stage' }, [
        PF.el('button', { class: 'lb-nav prev', type: 'button', 'aria-label': 'Previous photo',
                          text: '‹', onclick: function () { step(-1); } }),
        img,
        PF.el('button', { class: 'lb-nav next', type: 'button', 'aria-label': 'Next photo',
                          text: '›', onclick: function () { step(1); } }),
      ]),
      caption,
      facts,
    ]);

    var close = sheet({
      title: 'Photo',
      wide: true,
      body: body,
      actions: PF.el('div', { class: 'modal-actions' }, [counter]),
      onKey: function (e) {
        if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
      },
    });

    function step(by) {
      var next = at + by;
      if (next < 0 || next >= photos.length) return;
      at = next;
      show();
    }

    function show() {
      var p = photos[at];
      // The derived copy, never the original: a 40MP JPEG would take the Pi's
      // Chromium down with it, and this page also runs on the frame itself.
      img.src = '/img/derived/' + p.id + '.jpg';
      img.alt = p.original_name || 'Photo';
      caption.textContent = p.original_name || 'Photo';
      counter.textContent = (at + 1) + ' of ' + photos.length +
                            (hasMore ? ' loaded' : '');
      facts.textContent = 'Loading…';
      PF.get('/api/photos/' + p.id + '/metadata').then(function (r) {
        if (photos[at] !== p) return;             // moved on while loading
        facts.textContent = '';
        [clockNotice(r, function () { close(); }), placeNotice(r, function () { close(); })]
          .forEach(function (n) { if (n) facts.appendChild(n); });
        factRows(r).forEach(function (row) {
          // The note lives inside the value, so it always flows on from it
          // instead of landing on a line of its own when the value is long.
          facts.appendChild(PF.el('div', { class: 'fact' }, [
            PF.el('span', { class: 'k', text: row[0] }),
            PF.el('span', { class: 'v' }, [
              String(row[1]),
              row[2] ? PF.el('span', { class: 'note', text: '  ' + row[2] }) : null,
            ]),
          ]));
        });
        facts.appendChild(PF.el('div', { class: 'row', style: 'margin-top:0.6rem' }, [
          PF.el('button', {
            class: 'btn small', type: 'button', text: 'View all its data',
            onclick: function () { Admin.showDetails([p.id]); },
          }),
        ]));
      }).catch(function (e) { facts.textContent = e.message; });
    }

    show();
  };

  /**
   * The raw record for one photo or for a whole selection: every field the app
   * holds, present whether or not the file had anything to say for it.
   */
  Admin.showDetails = function (ids) {
    if (!ids.length) return;
    var body = PF.el('div', { class: 'modal-body', text: 'Loading…' });
    var actions = PF.el('div', { class: 'modal-actions' });
    sheet({
      title: ids.length === 1 ? 'Everything about this photo'
                              : 'Everything about ' + PF.plural(ids.length, 'photo'),
      wide: true, body: body, actions: actions,
    });

    var req = ids.length === 1
      ? PF.get('/api/photos/' + ids[0] + '/metadata').then(function (r) { return [r]; })
      : PF.post('/api/photos/metadata', { ids: ids }).then(function (r) { return r.photos; });

    req.then(function (records) {
      var text = JSON.stringify(records.length === 1 ? records[0] : records, null, 2);
      body.textContent = '';
      if (records.length > 1) {
        body.appendChild(PF.el('p', { class: 'sub', text:
          PF.plural(records.length, 'photo') + ', every one with the same fields in the ' +
          'same order — empty where the file said nothing.' }));
      }
      var box = recordBox(text);
      body.appendChild(box.pre);
      actions.textContent = '';
      actions.appendChild(box.copy);
    }).catch(function (e) { body.textContent = e.message; });
  };

  // ------------------------------------------------------------ album picker

  /**
   * Choose an album for a set of photos, with the one fact that was missing
   * before: how many of them each album already holds. "Add to album" was
   * previously a decision made blind, which is why the same photos could be
   * sent to the same album twice and look like it had worked both times.
   */
  function chooseAlbum(opts) {
    var ids = opts.ids || [];
    var counts = {};
    var loaded = ids.length
      ? PF.post('/api/albums/membership', { ids: ids })
          .then(function (r) { counts = r.membership || {}; })
          .catch(function () {})
      : Promise.resolve();

    return loaded.then(function () {
      return new Promise(function (resolve) {
        var body = PF.el('div', { class: 'modal-body pickers' });
        var close = sheet({
          title: opts.title,
          body: body,
          // Dismissing the dialog is not the same as choosing "no album": one
          // means "not this, thanks", the other means "go ahead without one".
          onDismiss: function () { resolve(null); },
          actions: PF.el('div', { class: 'modal-actions' }, [
            opts.allowNone
              ? PF.el('button', { class: 'btn', type: 'button', text: opts.noneLabel || 'No album',
                                  onclick: function () { close(true); resolve('none'); } })
              : null,
          ]),
        });

        albums.forEach(function (a) {
          var have = counts[a.id] || 0;
          var note = ids.length && have
            ? (have === ids.length ? 'all of them are already here'
                                   : have + ' of these are already here')
            : PF.plural(a.count, 'photo');
          body.appendChild(PF.el('button', {
            class: 'btn wide pick' + (have === ids.length && ids.length ? ' spent' : ''),
            type: 'button',
            onclick: function () { close(true); resolve(a.id); },
          }, [
            PF.el('span', { class: 'nm', text: a.name }),
            PF.el('span', { class: 'note', text: note }),
          ]));
        });

        // Creating an album is part of filing photos, so it lives here rather
        // than only on a tab the user has to go and find first.
        body.appendChild(PF.el('button', {
          class: 'btn wide pick new', type: 'button',
          onclick: function () {
            PF.prompt({
              title: 'New album',
              body: 'The photos you have chosen go straight into it.',
              placeholder: 'e.g. Germany 2026',
              confirmLabel: 'Create',
            }).then(function (name) {
              if (name === null || !String(name).trim()) return;
              return PF.post('/api/albums', { name: String(name).trim() }).then(function (a) {
                close(true);
                return Admin.loadAlbums().catch(function () {}).then(function () { resolve(a.id); });
              });
            }).catch(function (e) { PF.toast(e.message, 'err'); });
          },
        }, [
          PF.el('span', { class: 'nm', text: '+  New album…' }),
          PF.el('span', { class: 'note', text: 'create one and file these in it' }),
        ]));

        if (!albums.length) {
          body.insertBefore(PF.el('p', { class: 'sub', text:
            'You have no albums yet. Make the first one below.' }), body.firstChild);
        }
      });
    });
  }

  /** Immediate refresh, for a change the user just made themselves. */
  Admin.refreshNow = function () {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    pendingNew = 0;
    return Promise.all([Admin.loadAlbums(), Admin.loadPhotos(false), Admin.loadDisk()])
      .catch(function () {});
  };

  // ----------------------------------------------------------------- albums

  Admin.initAlbums = function () {
    el('btn-add-album').addEventListener('click', function () {
      var name = el('new-album').value.trim();
      if (!name) { PF.toast('Type a name for the album first.', 'err'); return; }
      PF.post('/api/albums', { name: name }).then(function () {
        el('new-album').value = '';
        PF.toast('Album created', 'ok');
        Admin.refreshNow();
      }).catch(function (e) { PF.toast(e.message, 'err'); });
    });
    el('new-album').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') el('btn-add-album').click();
    });
  };

  Admin.loadAlbums = function () {
    // Albums arrive with the rest of the facets, so the album list and the
    // filter pickers can never disagree about what exists.
    return Admin.loadFacets();
  };

  Admin.renderAlbums = function () {
    var host = el('album-list');
    host.textContent = '';
    if (!albums.length) {
      host.appendChild(PF.el('p', { class: 'sub', text: 'No albums yet. Create one above.' }));
      return;
    }
    albums.forEach(function (a) {
      host.appendChild(PF.el('div', { class: 'albumrow' }, [
        PF.el('span', { class: 'nm', text: a.name }),
        PF.el('span', { class: 'ct', text: PF.plural(a.count, 'photo') }),
        PF.el('button', {
          class: 'btn small', type: 'button', text: 'Rename',
          onclick: function () {
            PF.prompt({ title: 'Rename album', value: a.name }).then(function (v) {
              if (v === null) return;
              PF.patch('/api/albums/' + a.id, { name: v })
                .then(function () { PF.toast('Renamed', 'ok'); Admin.refreshNow(); })
                .catch(function (e) { PF.toast(e.message, 'err'); });
            });
          },
        }),
        PF.el('button', {
          class: 'btn small danger', type: 'button', text: 'Delete',
          onclick: function () {
            PF.confirm({
              title: 'Delete the album "' + a.name + '"?',
              body: 'The album grouping is removed. The ' + PF.plural(a.count, 'photo') +
                    ' inside it stay in your library and are not deleted.',
              confirmLabel: 'Delete album',
              danger: true,
            }).then(function (yes) {
              if (!yes) return;
              PF.del('/api/albums/' + a.id)
                .then(function () { PF.toast('Album deleted', 'ok'); Admin.refreshNow(); })
                .catch(function (e) { PF.toast(e.message, 'err'); });
            });
          },
        }),
      ]));
    });
  };

  // --------------------------------------------------------------- settings

  Admin.initSettings = function () {
    el('set-dwell').addEventListener('input', function () {
      el('out-dwell').textContent = fmtSeconds(this.value * 1000);
    });
    el('set-dwell').addEventListener('change', function () {
      Admin.saveSettings({ dwell_ms: this.value * 1000 });
    });
    el('set-transition').addEventListener('input', function () {
      el('out-transition').textContent = this.value === '0' ? 'None' : (this.value / 1000).toFixed(1) + ' s';
    });
    el('set-transition').addEventListener('change', function () {
      Admin.saveSettings({ transition_ms: this.value });
    });
    el('set-shuffle').addEventListener('change', function () {
      Admin.saveSettings({ shuffle: this.checked });
    });
    el('set-fit').addEventListener('change', function () { Admin.saveSettings({ fit_mode: this.value }); });
    el('set-cap-on').addEventListener('change', function () {
      Admin.saveSettings({ caption_enabled: this.checked });
    });
    el('set-cap-date').addEventListener('change', function () {
      Admin.saveSettings({ caption_show_date: this.checked });
    });
    el('set-cap-loc').addEventListener('change', function () {
      Admin.saveSettings({ caption_show_location: this.checked });
    });
    el('set-cap-mode').addEventListener('change', function () {
      Admin.saveSettings({ caption_sequential_mode: this.value });
    });
    el('set-boot').addEventListener('change', function () { Admin.saveSettings({ boot_view: this.value }); });
    el('set-idle').addEventListener('change', function () {
      Admin.saveSettings({ admin_idle_timeout_ms: this.value });
    });
  };

  function fmtSeconds(ms) {
    var s = Math.round(ms / 1000);
    if (s < 60) return s + ' s';
    var m = Math.floor(s / 60), r = s % 60;
    return r ? m + ' m ' + r + ' s' : m + ' min';
  }

  Admin.loadSettings = function () {
    return PF.get('/api/settings').then(function (s) {
      settings = s;
      Admin.renderSettings();
      Admin.renderPlaySelection();
    });
  };

  /** Exposed for the on-hardware tests. */
  Admin._filter = function () { return { filter: filter, sort: sortKey, dir: sortDir }; };
  Admin._setFilter = function (f, sort, dir) {
    filter = f || {};
    if (sort) sortKey = sort;
    if (dir) sortDir = dir;
    return Admin.applyFilter();
  };

  Admin.renderSettings = function () {
    el('set-dwell').value = Math.round(settings.dwell_ms / 1000);
    el('out-dwell').textContent = fmtSeconds(settings.dwell_ms);
    el('set-transition').value = settings.transition_ms;
    el('out-transition').textContent = settings.transition_ms === 0
      ? 'None' : (settings.transition_ms / 1000).toFixed(1) + ' s';
    el('set-shuffle').checked = !!settings.shuffle;
    el('set-fit').value = settings.fit_mode;
    el('set-boot').value = settings.boot_view;
    el('set-idle').value = String(settings.admin_idle_timeout_ms);

    el('set-cap-on').checked = !!settings.caption_enabled;
    el('set-cap-date').checked = !!settings.caption_show_date;
    el('set-cap-loc').checked = !!settings.caption_show_location;
    el('set-cap-mode').value = settings.caption_sequential_mode;
    // The field controls keep their values while captions are off - they are
    // dimmed rather than reset, so turning captions back on restores the
    // choice that was already made.
    el('cap-fields').classList.toggle('disabled', !settings.caption_enabled);
  };

  Admin.saveSettings = function (patch) {
    Admin.ping();
    return PF.patch('/api/settings', patch).then(function (s) {
      settings = s;
      Admin.renderSettings();
      Admin.renderPlaySelection();
    }).catch(function (e) { PF.toast(e.message, 'err'); });
  };

  // --------------------------------------------------------------- metadata
  /**
   * The JSON round-trip. Its whole reason for existing is that camera clocks
   * are wrong and the user has no way to fix a thousand photos by hand.
   *
   * The rule the UI enforces is that nothing is ever applied on paste. What
   * comes back from an AI is a guess about someone's holiday, and a wrong date
   * on a photo frame is worse than no date at all - so the only path to a write
   * runs through a diff the user has actually looked at.
   */

  var exported = [];        // the last export, for Copy and Download
  var exportedText = '';    // the same thing as JSON, kept OUT of the DOM
  var shown = false;        // whether the user has asked to look at it

  /**
   * The export box, filled only when somebody wants to read it.
   *
   * 704 records is about 200KB of JSON, and a <textarea> holding that is enough
   * to make this Pi's browser stutter for a second every time the Metadata tab
   * is opened - the box is laid out, scrolled and repainted whether or not
   * anyone ever looks at it. Nothing else here needs it: Copy and Download work
   * from exportedText, and the count above the box says what was exported. So
   * the text reaches the DOM on request and leaves it again on the next tap.
   */
  function showExport(on) {
    shown = !!on;
    var box = el('meta-out');
    box.value = shown ? exportedText : '';
    box.classList.toggle('hidden', !shown);
    var b = el('meta-view');
    b.textContent = shown ? 'Hide the JSON' : 'View the JSON';
    b.setAttribute('aria-expanded', shown ? 'true' : 'false');
  }

  Admin.initMetadata = function () {
    el('meta-refresh').addEventListener('click', function () { Admin.loadMetadata(); });
    el('meta-view').addEventListener('click', function () { showExport(!shown); });

    el('meta-copy').addEventListener('click', function () {
      if (!exportedText) return;
      copyText(exportedText).then(function () {
        PF.toast(PF.plural(exported.length, 'record') + ' copied.', 'ok');
      }).catch(function () {
        // Nothing could reach the clipboard. Showing the text and selecting it
        // is then the honest fallback - it is the only way left to copy it.
        showExport(true);
        el('meta-out').focus();
        el('meta-out').select();
        PF.toast('Could not reach the clipboard. The text is selected - copy it with Ctrl+C.', 'err', 7000);
      });
    });

    el('meta-download').addEventListener('click', function () {
      var blob = new Blob([exportedText], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = PF.el('a', { href: url, download: 'photos.json' });
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    });

    el('meta-pick').addEventListener('click', function () { el('meta-file').click(); });
    el('meta-file').addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (!f) return;
      f.text().then(function (t) {
        el('meta-in').value = t;
        el('meta-file').value = '';
        Admin.previewImport();
      });
    });

    el('meta-empty').addEventListener('click', function () {
      el('meta-in').value = '';
      el('meta-preview').classList.add('hidden');
      el('meta-preview').textContent = '';
    });

    el('meta-check').addEventListener('click', function () { Admin.previewImport(); });
    el('meta-clear-all').addEventListener('click', Admin.clearAllCorrections);
  };

  /**
   * Copy, on a frame reached at http://photoframe.local.
   *
   * navigator.clipboard does not exist outside a secure context, and a plain
   * http:// LAN address is not one - so on the machine this actually runs on,
   * the modern path is never taken. execCommand('copy') still works there, and
   * it needs a selection in the document: the text goes into an off-screen box
   * for the length of one call rather than into the visible one, which is the
   * whole thing this tab is trying to avoid doing.
   */
  function copyText(text) {
    if (navigator.clipboard && w.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-2000px;left:-2000px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);   // iOS ignores select() on its own
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) resolve(); else reject(new Error('no clipboard'));
    });
  }

  /** Load the export for whatever the Photos tab is currently filtered to. */
  Admin.loadMetadata = function () {
    var parts = [];
    filterParams().forEach(function (kv) {
      parts.push(kv[0] + '=' + encodeURIComponent(kv[1]));
    });
    var url = '/api/metadata/export' + (parts.length ? '?' + parts.join('&') : '');
    return Promise.all([PF.get(url), Admin.loadHistory()]).then(function (r) {
      exported = r[0].records;
      exportedText = JSON.stringify(exported, null, 2);
      // Refresh keeps whatever the user was doing: open stays open with the new
      // text in it, closed stays closed and costs the browser nothing.
      showExport(shown);
      el('meta-count').textContent = '';
      el('meta-count').appendChild(
        PF.el('b', { text: PF.plural(r[0].count, 'record') }));
      el('meta-scope').textContent = filterCount()
        ? 'from: ' + Admin.describeFilter(filter)
        : 'the whole library';
    }).catch(function (e) { PF.toast(e.message, 'err'); });
  };

  Admin.loadHistory = function () {
    return PF.get('/api/metadata/imports').then(function (r) {
      var host = el('meta-history');
      host.textContent = '';
      host.className = 'mhist';
      if (!r.imports.length) {
        host.appendChild(PF.el('div', { class: 'count', text: 'Nothing has been imported yet.' }));
        return;
      }
      r.imports.forEach(function (imp) {
        var label = imp.source === 'clear-all' ? 'Cleared corrections' : 'Import';
        host.appendChild(PF.el('div', { class: 'h' + (imp.undone ? ' undone' : '') }, [
          PF.el('div', { class: 'grow' }, [
            PF.el('div', { text: label + ' · ' + PF.plural(imp.updated, 'photo') }),
            PF.el('div', { class: 'when', text: imp.at + (imp.undone ? ' · undone' : '') }),
          ]),
          imp.undone ? null : PF.el('button', {
            class: 'btn small', type: 'button', text: 'Undo',
            onclick: function () { Admin.undoImport(imp.id); },
          }),
        ]));
      });
    }).catch(function () {});
  };

  Admin.previewImport = function () {
    var text = el('meta-in').value.trim();
    var host = el('meta-preview');
    if (!text) {
      host.classList.remove('hidden');
      host.textContent = '';
      host.appendChild(PF.el('div', { class: 'mproblem', text: 'There is nothing to import - the box is empty.' }));
      return;
    }
    Admin.ping();
    return PF.post('/api/metadata/preview', { json: text })
      .then(function (p) { renderPreview(p, text); })
      .catch(function (e) {
        host.classList.remove('hidden');
        host.textContent = '';
        host.appendChild(PF.el('div', { class: 'mproblem' }, [
          PF.el('div', { text: e.message }),
        ]));
      });
  };

  function valueText(v) { return v === null || v === undefined ? '(none)' : String(v); }

  function renderPreview(p, text) {
    var host = el('meta-preview');
    host.className = 'mpreview';
    host.classList.remove('hidden');
    host.textContent = '';

    var head = PF.el('div', { class: 'head' }, [
      PF.el('span', {}, [PF.el('b', { class: p.willUpdate ? 'ok' : '', text: String(p.willUpdate) }),
                         ' to update']),
      PF.el('span', {}, [PF.el('b', { text: String(p.unchanged) }), ' already correct']),
      PF.el('span', {}, [
        PF.el('b', { class: p.unmatchedCount ? 'warn' : '', text: String(p.unmatchedCount) }),
        ' matched nothing',
      ]),
      PF.el('span', { class: 'count', text: 'out of ' + PF.plural(p.total, 'record') }),
    ]);
    host.appendChild(head);

    p.problems.forEach(function (pr) {
      host.appendChild(PF.el('div', { class: 'mproblem' }, [
        PF.el('div', { text: pr.message }),
        PF.el('div', { class: 'vals', text: pr.values.join('\n') +
          (pr.more ? '\n… and ' + pr.more + ' more' : '') }),
      ]));
    });

    if (p.unmatchedCount) {
      host.appendChild(PF.el('div', { class: 'mproblem' }, [
        PF.el('div', { text: PF.plural(p.unmatchedCount, 'record') +
          ' named a photo this library does not have. They will be skipped.' }),
        PF.el('div', { class: 'vals', text: p.unmatched.join('\n') +
          (p.unmatchedMore ? '\n… and ' + p.unmatchedMore + ' more' : '') }),
      ]));
    }

    if (p.updates.length) {
      var diff = PF.el('div', { class: 'mdiff' });
      p.updates.forEach(function (u) {
        var rows = [PF.el('div', { class: 'nm', text: u.filename })];
        [['display_date', 'date'], ['display_location', 'place']].forEach(function (pair) {
          var c = u.changes[pair[0]];
          if (!c) return;
          rows.push(PF.el('div', { class: 'f' }, [
            PF.el('span', { class: 'k', text: pair[1] }),
            PF.el('span', { class: 'from', text: valueText(c.from) }),
            PF.el('span', { class: 'arrow', text: '→' }),
            PF.el('span', { class: 'to', text: valueText(c.to) }),
          ]));
        });
        diff.appendChild(PF.el('div', { class: 'r' }, rows));
      });
      if (p.updatesMore) {
        diff.appendChild(PF.el('div', { class: 'more',
          text: '… and ' + p.updatesMore + ' more, not listed here.' }));
      }
      host.appendChild(diff);
    }

    var actions = PF.el('div', { class: 'row', style: 'margin-top:0.8rem' });
    if (p.blocked) {
      actions.appendChild(PF.el('div', { class: 'count',
        text: 'Fix the problems above and check again. Nothing has been changed.' }));
    } else if (!p.willUpdate) {
      actions.appendChild(PF.el('div', { class: 'count',
        text: 'There is nothing to apply - every record already matches the library.' }));
    } else {
      actions.appendChild(PF.el('button', {
        class: 'btn primary', type: 'button',
        text: 'Apply to ' + PF.plural(p.willUpdate, 'photo'),
        onclick: function () { Admin.applyImport(text); },
      }));
    }
    host.appendChild(actions);
  }

  Admin.applyImport = function (text) {
    Admin.ping();
    return PF.post('/api/metadata/import', { json: text }).then(function (r) {
      PF.toast(PF.plural(r.updated, 'photo') + ' updated. You can undo this below.', 'ok', 7000);
      el('meta-preview').classList.add('hidden');
      el('meta-preview').textContent = '';
      return afterCorrections();
    }).catch(function (e) { PF.toast(e.message, 'err', 7000); });
  };

  Admin.undoImport = function (id) {
    return PF.post('/api/metadata/undo', { importId: id }).then(function (r) {
      PF.toast(PF.plural(r.restored, 'photo') + ' put back.', 'ok');
      return afterCorrections();
    }).catch(function (e) { PF.toast(e.message, 'err'); });
  };

  Admin.clearAllCorrections = function () {
    PF.confirm({
      title: 'Remove every correction?',
      body: 'Every photo goes back to the date its camera recorded, and every place is removed. ' +
            'Your photo files are not touched, and this can be undone from the list above.',
      confirmLabel: 'Clear all corrections',
      danger: true,
    }).then(function (yes) {
      if (!yes) return null;
      return PF.post('/api/metadata/clear', {}).then(function (r) {
        PF.toast(r.updated
          ? PF.plural(r.updated, 'correction') + ' removed.'
          : 'There were no corrections to remove.', 'ok');
        return afterCorrections();
      });
    }).catch(function (e) { PF.toast(e.message, 'err'); });
  };

  /** Dates changed, so the grid, the filter values and the export all move. */
  function afterCorrections() {
    return Promise.all([
      Admin.loadMetadata(),
      Admin.loadFacets().then(function () { Admin.renderFilterControls(); }),
      Admin.loadPhotos(false),
    ]).catch(function () {});
  }

  // ------------------------------------------------------------------- disk

  Admin.loadDisk = function () {
    return PF.get('/api/disk').then(function (d) {
      var pct = d.diskTotal ? Math.min(100, Math.round((d.diskUsed / d.diskTotal) * 100)) : 0;
      var fill = el('disk-fill');
      fill.style.width = pct + '%';
      fill.className = pct > 92 ? 'full' : pct > 80 ? 'high' : '';
      el('disk-sub').textContent = pct + '% of the SD card is in use.';
      el('disk-left').textContent = PF.bytes(d.diskFree) + ' free';
      el('disk-lib').textContent = PF.plural(d.photoCount, 'photo') + ' · ' + PF.bytes(d.libraryBytes);
    }).catch(function () {});
  };

  // ------------------------------------------------------------ performance

  var perfTimer = null;

  function fmtUptime(s) {
    var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d) return d + 'd ' + h + 'h';
    if (h) return h + 'h ' + m + 'm';
    return m + 'm';
  }

  Admin.loadPerf = function () {
    return PF.get('/api/perf').then(function (p) {
      var pct = typeof p.cpuPct === 'number' ? p.cpuPct : 0;
      var fill = el('perf-fill');
      fill.style.width = pct + '%';
      fill.className = pct > 90 ? 'full' : pct > 70 ? 'high' : '';
      el('perf-sub').textContent =
        (p.cpuPct === null ? 'CPU unavailable' : 'CPU ' + p.cpuPct + '% in use') +
        (p.freqMhz === null ? '' : ' at ' + p.freqMhz + ' MHz');
      el('perf-mem').textContent = (p.memUsed === null || p.memTotal === null)
        ? 'memory unavailable'
        : PF.bytes(p.memUsed) + ' of ' + PF.bytes(p.memTotal) + ' memory';
      el('perf-temp').textContent = p.tempC === null ? '-' : p.tempC.toFixed(1);
      el('perf-load').textContent = p.load1 === null
        ? '-' : 'load ' + p.load1.toFixed(2) + ' of ' + p.cores + ' cores';
      el('perf-up').textContent = p.uptimeSec === null ? '-' : 'up ' + fmtUptime(p.uptimeSec);
    }).catch(function () {});
  };

  // Polled only while Settings is the open tab, and stopped the moment it is
  // not. A monitor that keeps sampling behind a hidden panel is exactly the
  // invisible work that made this frame slow to begin with.
  Admin.startPerf = function () {
    Admin.loadPerf();
    if (perfTimer) return;
    perfTimer = setInterval(function () {
      if (document.hidden) return;
      Admin.loadPerf();
    }, 3000);
  };

  Admin.stopPerf = function () {
    if (perfTimer) { clearInterval(perfTimer); perfTimer = null; }
  };

  // ----------------------------------------------------------------- upload

  Admin.initUpload = function () {
    var dz = el('dropzone');
    var input = el('file-input');
    var folder = el('folder-input');

    el('btn-pick').addEventListener('click', function () { input.click(); });
    el('btn-pick-folder').addEventListener('click', function () { folder.click(); });
    input.addEventListener('change', function () { Admin.upload(Array.from(input.files)); input.value = ''; });
    folder.addEventListener('change', function () { Admin.upload(Array.from(folder.files)); folder.value = ''; });

    ['dragenter', 'dragover'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); if (ev === 'drop' || e.target === dz) dz.classList.remove('drag'); });
    });
    dz.addEventListener('drop', function (e) {
      e.preventDefault();
      collectDropped(e.dataTransfer).then(function (files) { Admin.upload(files); });
    });
    // Dropping anywhere else must not navigate the page away from the app.
    ['dragover', 'drop'].forEach(function (ev) {
      w.addEventListener(ev, function (e) { e.preventDefault(); });
    });
  };

  /** Walk a dropped folder tree; falls back to the flat file list. */
  function collectDropped(dt) {
    var items = dt.items;
    if (!items || !items.length || !items[0].webkitGetAsEntry) {
      return Promise.resolve(Array.from(dt.files || []));
    }
    var entries = [];
    for (var i = 0; i < items.length; i++) {
      var e = items[i].webkitGetAsEntry && items[i].webkitGetAsEntry();
      if (e) entries.push(e);
    }
    if (!entries.length) return Promise.resolve(Array.from(dt.files || []));

    var out = [];
    function walk(entry, depth) {
      if (depth > 8) return Promise.resolve();
      if (entry.isFile) {
        return new Promise(function (res) {
          entry.file(function (f) { out.push(f); res(); }, function () { res(); });
        });
      }
      if (entry.isDirectory) {
        var reader = entry.createReader();
        return new Promise(function (res) {
          var acc = [];
          (function readMore() {
            reader.readEntries(function (batch) {
              if (!batch.length) {
                Promise.all(acc.map(function (c) { return walk(c, depth + 1); })).then(res);
                return;
              }
              acc = acc.concat(Array.from(batch));
              readMore();
            }, function () { res(); });
          })();
        });
      }
      return Promise.resolve();
    }
    return Promise.all(entries.map(function (e) { return walk(e, 0); })).then(function () { return out; });
  }

  var CHUNK_FILES = 12;
  var CHUNK_BYTES = 40 * 1024 * 1024;

  Admin.upload = function (files) {
    if (uploading) { PF.toast('An upload is already running.', 'err'); return; }
    files = (files || []).filter(function (f) { return f && f.size !== undefined; });
    if (!files.length) return;

    // Live Photo companions never leave the phone: skipping them here saves
    // uploading gigabytes of video the server would only throw away.
    var localSkipped = 0;
    var send = files.filter(function (f) {
      if (VIDEO_EXT.test(f.name || '')) { localSkipped++; return false; }
      return true;
    });

    if (!send.length) {
      showSummary(PF.plural(localSkipped, 'video file') + ' skipped — no photos to add.', false);
      return;
    }

    // Ask before a single byte leaves the phone. Filing on the way in is the
    // difference between "upload, then find them again in a grid of 800 and
    // select them" and just having them where they belong.
    chooseAlbum({
      title: 'Put ' + PF.plural(send.length, 'photo') + ' in an album?',
      ids: [],
      allowNone: true,
      noneLabel: 'Just add them',
    }).then(function (choice) {
      if (choice === null) {
        // Dismissed. Saying nothing here would look exactly like an upload
        // that silently failed.
        showSummary('Upload cancelled — nothing was sent.', false);
        return;
      }
      Admin.sendFiles(send, localSkipped, choice === 'none' ? null : choice);
    }).catch(function () {
      Admin.sendFiles(send, localSkipped, null);
    });
  };

  /**
   * The upload itself. Split from the prompt above so the album travels with
   * the request rather than being applied by the browser afterwards: the phone
   * can lock, or leave wi-fi, the moment the last byte is sent.
   */
  Admin.sendFiles = function (send, localSkipped, albumId) {
    uploading = true;
    el('upload-progress').classList.remove('hidden');
    el('upload-bar').parentNode.classList.remove('hidden');
    el('upload-text').classList.remove('hidden');
    el('upload-summary').classList.add('hidden');
    el('upload-files').classList.remove('hidden');
    el('upload-files').textContent = '';
    // Rows are keyed by upload index, not by name: dropping two folders that
    // each contain IMG_0001.jpg must not collapse into one row.
    var fileRows = {};
    send.forEach(function (f, i) {
      var label = f.webkitRelativePath || f.name;
      var row = PF.el('div', {}, [
        PF.el('span', { class: 'name', text: label, title: label }),
        PF.el('span', { class: 'st', text: 'waiting' }),
      ]);
      f.__pfKey = 'f' + i;
      fileRows[f.__pfKey] = row.querySelector('.st');
      el('upload-files').appendChild(row);
    });
    // Server-side batch entries come back keyed by the name we sent, so keep a
    // name -> [rows] index for the rows a status update should touch.
    var rowsByName = {};
    send.forEach(function (f) {
      (rowsByName[f.name] = rowsByName[f.name] || []).push(fileRows[f.__pfKey]);
    });

    // Split into chunks so a wi-fi blip costs one chunk, not the whole batch.
    var chunks = [];
    var cur = [], curBytes = 0;
    send.forEach(function (f) {
      if (cur.length >= CHUNK_FILES || (curBytes + f.size > CHUNK_BYTES && cur.length)) {
        chunks.push(cur); cur = []; curBytes = 0;
      }
      cur.push(f); curBytes += f.size;
    });
    if (cur.length) chunks.push(cur);

    var totals = { added: 0, duplicates: 0, skippedVideos: localSkipped, localSkipped: localSkipped,
                   rejected: [], clientFailed: [], sent: 0, total: send.length };
    var batchIds = [];

    setProgress(0, 'Preparing…');

    function sendChunk(i, attempt) {
      if (i >= chunks.length) return Promise.resolve();
      return postChunk(chunks[i], function (loaded, total) {
        var frac = (totals.sent + (chunks[i].length * (loaded / Math.max(total, 1)))) / send.length;
        setProgress(frac * 100, 'Sending ' + Math.min(send.length, Math.round(frac * send.length)) + ' of ' + send.length + '…');
      }, albumId).then(function (res) {
        totals.sent += chunks[i].length;
        if (res && res.batchId) { batchIds.push(res.batchId); activeBatchId = res.batchId; }
        chunks[i].forEach(function (f) {
          var st = fileRows[f.__pfKey];
          if (st) st.textContent = 'processing';
        });
        return sendChunk(i + 1, 0);
      }).catch(function (err) {
        if (attempt < 2) {
          PF.toast('Connection hiccup — retrying…', null, 2500);
          return new Promise(function (r) { setTimeout(r, 1200 * (attempt + 1)); })
            .then(function () { return sendChunk(i, attempt + 1); });
        }
        chunks[i].forEach(function (f) {
          // Kept separately: waitForBatches rebuilds the server-derived counters
          // on every poll, so anything recorded in totals.rejected there would
          // be wiped and the files would vanish from the summary entirely.
          totals.clientFailed.push({ name: f.name, reason: 'Upload failed: ' + err.message });
          var st = fileRows[f.__pfKey];
          if (st) { st.textContent = 'failed to send'; st.className = 'st rejected'; }
        });
        totals.sent += chunks[i].length;
        return sendChunk(i + 1, 0);
      });
    }

    Admin._uploadRows = rowsByName;
    Admin._uploadTotals = totals;
    Admin._uploadBatchIds = batchIds;

    sendChunk(0, 0).then(function () {
      setProgress(100, 'Processing on the frame…');
      return waitForBatches(batchIds);
    }).then(function () {
      uploading = false;
      var bad = totals.rejected.concat(totals.clientFailed);
      var parts = [];
      parts.push(PF.plural(totals.added, 'photo') + ' added');
      if (albumId) parts.push('filed in ' + albumName(albumId));
      if (totals.duplicates) parts.push(totals.duplicates + ' already in the library');
      if (totals.skippedVideos) parts.push(PF.plural(totals.skippedVideos, 'video file') + ' skipped');
      if (bad.length) parts.push(bad.length + ' could not be added');
      showSummary(parts.join(', '), totals.added > 0 && bad.length === 0);
      // Hide the bar, but leave the per-file list up when something went wrong
      // so the failed filenames are still readable.
      el('upload-bar').parentNode.classList.add('hidden');
      el('upload-text').classList.add('hidden');
      if (!bad.length) el('upload-progress').classList.add('hidden');
      Admin.refreshAll();
    }).catch(function (e) {
      uploading = false;
      showSummary('Upload problem: ' + e.message, false);
      Admin.refreshAll();
    });
  };

  function postChunk(files, onProgress, albumId) {
    return new Promise(function (resolve, reject) {
      var fd = new FormData();
      // Before the files, so the server has it while the first one is still
      // arriving.
      if (albumId) fd.append('album', String(albumId));
      files.forEach(function (f, i) {
        // Sent BEFORE the file it describes: multipart preserves order, and the
        // server reads the pair that way. It is the only date a photo with no
        // EXIF at all - a screenshot, a scan, a download - will ever have.
        if (f.lastModified) fd.append('mtime' + i, String(f.lastModified));
        fd.append('file' + i, f, f.name);
      });
      var xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/upload');
      xhr.timeout = 15 * 60 * 1000;
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable && onProgress) onProgress(e.loaded, e.total);
      };
      xhr.onload = function () {
        var data = null;
        try { data = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new Error((data && data.error) || ('server said ' + xhr.status)));
      };
      xhr.onerror = function () { reject(new Error('network error')); };
      xhr.ontimeout = function () { reject(new Error('timed out')); };
      xhr.send(fd);
    });
  }

  /** Poll batch state until every chunk has finished processing server-side. */
  function waitForBatches(ids) {
    if (!ids.length) return Promise.resolve();
    var deadline = Date.now() + 30 * 60 * 1000;
    return new Promise(function (resolve) {
      (function poll() {
        Promise.all(ids.map(function (id) {
          return PF.get('/api/upload/' + id).catch(function () {
            // A batch the server no longer remembers: treat it as finished with
            // unknown counts rather than as a zero-count success.
            return { finished: true, total: 0, done: 0, unknown: true };
          });
        })).then(function (batches) {
          var done = 0, total = 0, allDone = true;
          var t = Admin._uploadTotals;
          t.added = 0; t.duplicates = 0; t.rejected = [];
          var serverSkipped = 0;
          batches.forEach(function (b) {
            done += b.done || 0; total += b.total || 0;
            if (!b.finished) allDone = false;
            t.added += b.added || 0;
            t.duplicates += b.duplicates || 0;
            serverSkipped += b.skippedVideos || 0;
            (b.rejected || []).forEach(function (r) { t.rejected.push(r); });
            (b.files || []).forEach(function (f) {
              (Admin._uploadRows[f.name] || []).forEach(function (st) {
                st.textContent = labelFor(f.status);
                st.className = 'st ' + f.status;
              });
            });
          });
          // Videos filtered in the browser plus any the server caught by content.
          t.skippedVideos = t.localSkipped + serverSkipped;
          if (total) setProgress((done / total) * 100, 'Processing ' + done + ' of ' + total + '…');
          if (allDone || Date.now() > deadline) resolve();
          else setTimeout(poll, 700);
        });
      })();
    });
  }

  function labelFor(status) {
    return { added: 'added', duplicate: 'already there', 'skipped-video': 'video — skipped',
             rejected: 'not added', processing: 'processing', queued: 'waiting' }[status] || status;
  }

  function setProgress(pct, text) {
    el('upload-bar').style.width = Math.max(0, Math.min(100, pct)) + '%';
    el('upload-text').textContent = text;
  }

  function showSummary(text, good) {
    var s = el('upload-summary');
    s.textContent = text;
    s.className = 'summary ' + (good ? 'good' : '');
    s.classList.remove('hidden');
  }

  /** A batch update arrived over the live channel while an upload is running. */
  Admin.onUploadEvent = function (batch) {
    if (!uploading || !Admin._uploadRows) return;
    (batch.files || []).forEach(function (f) {
      (Admin._uploadRows[f.name] || []).forEach(function (st) {
        st.textContent = labelFor(f.status);
        st.className = 'st ' + f.status;
      });
    });
  };

  // ------------------------------------------------------------------ kiosk

  Admin.relaunch = function () {
    PF.toast('Restarting the display…');
    PF.control('relaunch-kiosk').then(function () {
      PF.toast('The frame is coming back up.', 'ok');
    }).catch(function (e) { PF.toast(e.message, 'err'); });
  };

  // ---------------------------------------------------------------- refresh

  var refreshTimer = null;
  Admin.refreshAll = function () {
    // Trailing debounce, and a long one: ingesting 200 photos emits 200 library
    // events, and reacting to each would make the Photos tab unusable for the
    // whole import. One pass 1.5s after the last event is plenty.
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () {
      refreshTimer = null;
      // Album counts and disk usage can update freely - they are not what the
      // user is scrolling through. The grid only gets a "there are N new
      // photos" banner; it is never re-sorted or rebuilt underneath them.
      Promise.all([Admin.loadFacets(), Admin.checkForNew(), Admin.loadDisk()])
        .catch(function () {});
    }, 1500);
  };

  Admin.boot = function () {
    readFilterFromUrl();
    return Promise.all([Admin.loadSettings(), Admin.loadFacets()])
      .then(function () {
        Admin.renderFilterControls();
        return Admin.loadPhotos(false);
      })
      .then(function () { return Admin.loadDisk(); });
  };

  /** Exposed for the on-hardware tests. */
  Admin._debug = function () {
    return { ids: photos.map(function (p) { return p.id; }), total: totalPhotos,
             hasMore: hasMore, pendingNew: pendingNew, cursor: cursor };
  };

  Admin.show = function () { el('admin-view').classList.remove('hidden'); };
  Admin.hide = function () { el('admin-view').classList.add('hidden'); };

  w.PFAdmin = Admin;
})(window);
