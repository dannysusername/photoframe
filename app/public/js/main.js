/* Bootstraps whichever role this browser is playing.
 *
 *   role=display  -> the Pi's own Chromium: renders the admin UI *and* the
 *                    slideshow, switching between them as the server says.
 *   role=remote   -> a phone: renders the admin UI and issues commands. It
 *                    never renders the slideshow; that lives on the frame.
 */
(function (w) {
  'use strict';

  var App = {};
  var params = new URLSearchParams(location.search);
  var isDisplay = params.get('role') === 'display' || location.pathname === '/display';
  var live = null;
  var lastView = null;

  App.isDisplay = isDisplay;

  function applyState(s) {
    PFAdmin.applyState(s);
    if (!isDisplay) {
      // A phone always shows the management UI.
      PFAdmin.show();
      PFSlideshow.hide();
      lastView = 'admin';
      return;
    }
    if (s.view === 'slideshow') {
      PFAdmin.hide();
      PFSlideshow.show();
      PFSlideshow.apply(s);
    } else {
      PFSlideshow.hide();
      PFAdmin.show();
      if (lastView === 'slideshow') PFAdmin.refreshAll();
    }
    lastView = s.view;
  }

  App.confirmExitToDesktop = function () {
    PF.confirm({
      title: 'Exit to the Raspberry Pi desktop?',
      body: 'This closes the photo frame display and returns to the Raspberry Pi desktop. ' +
            'You can bring it back from your phone, or by double-clicking the Photo Frame icon on the desktop.\n' +
            'Your photos and settings are untouched, and this page stays reachable from your phone the whole time.',
      confirmLabel: 'Exit to Desktop',
      cancelLabel: 'Stay here',
      danger: true,
    }).then(function (yes) {
      if (!yes) return;
      PF.control('exit-to-desktop').then(function () {
        PF.toast('The frame has returned to the desktop. Use "Restart the display" to bring it back.', 'ok', 9000);
      }).catch(function (e) { PF.toast(e.message, 'err'); });
    });
  };

  function onEvent(ev) {
    switch (ev.type) {
      case 'state':
        applyState(ev.state);
        break;
      case 'settings':
        PFAdmin.loadSettings();
        break;
      case 'library':
        PFAdmin.refreshAll();
        break;
      case 'upload':
        PFAdmin.onUploadEvent(ev.batch);
        if (ev.libraryChanged) PFAdmin.refreshAll();
        break;
      case 'kiosk':
        break;
      case 'backfill':
        // Dates filled in by the background pass change what the year and month
        // pickers should offer, and can reorder the grid.
        if (ev.finished) PFAdmin.refreshAll();
        break;
      case 'reload':
        if (isDisplay) location.reload();
        break;
      default:
        break;
    }
  }

  function onStatus(connected) {
    PFAdmin.setConnected(connected);
    if (isDisplay) PFSlideshow.setOffline(!connected);
    if (connected) {
      // Re-sync after any gap: the server is the source of truth.
      PF.get('/api/state').then(applyState).catch(function () {});
    }
  }

  // Keyboard shortcuts, for the day a keyboard is plugged in.
  function keys(e) {
    if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      PF.control(lastView === 'slideshow' ? 'stop' : 'start');
    } else if (e.key === ' ') {
      if (lastView === 'slideshow') { e.preventDefault(); PF.control('toggle-pause'); }
    } else if (e.key === 'ArrowRight') {
      if (lastView === 'slideshow') { e.preventDefault(); PF.control('next'); }
    } else if (e.key === 'ArrowLeft') {
      if (lastView === 'slideshow') { e.preventDefault(); PF.control('prev'); }
    }
  }

  function start() {
    PFSlideshow.init();
    PFAdmin.init();
    document.addEventListener('keydown', keys);

    if (!isDisplay) PFSlideshow.hide();

    PFAdmin.boot()
      .catch(function (e) { PF.toast('Could not load the library: ' + e.message, 'err'); })
      .then(function () {
        return PF.get('/api/state').then(function (s) {
          if (s.addresses || s.lanUrl) PFSlideshow.setEmptyUrl(s.addresses || s.lanUrl);
          applyState(s);
        });
      })
      .catch(function () {})
      .then(function () {
        live = new PF.Live({ onEvent: onEvent, onStatus: onStatus });
        live.start();
      });

    // A long-lived kiosk page can drift if it ever misses an event entirely;
    // a cheap reconcile every 30s costs nothing and guarantees convergence.
    setInterval(function () {
      PF.get('/api/state').then(function (s) {
        if (!live || !live.connected) return;
        applyState(s);
      }).catch(function () {});
    }, 30000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();

  w.PFApp = App;
})(window);
