/* The fullscreen picture view. Runs only on the display client (the Pi). */
(function (w) {
  'use strict';

  var Slideshow = {};

  var view, layerA, layerB, imgA, imgB, elEmpty, elCounter, elOverlay, elOffline, elOvPause;
  var current = null;          // the layer element currently showing
  var currentPhotoId = null;
  var preload = null;          // off-DOM Image holding the next photo
  var preloadId = null;
  var overlayTimer = null;
  var transitioning = false;
  var desiredPhotoId = null;   // what the server last told us to show
  var desiredCaption = null;   // and the caption that belongs with it
  var fadeToken = 0;           // invalidates a superseded decode callback
  var fadeMs = 1200;

  // ------------------------------------------------------------ frame timing

  // rAF deltas are sampled only across a transition: that is the window where
  // a dropped frame is actually visible as a stutter.
  var sampling = false;
  var samples = [];
  var sampleStop = 0;

  function startSampling(durationMs) {
    if (sampling) return;
    sampling = true;
    samples = [];
    sampleStop = performance.now() + durationMs + 250;
    var last = performance.now();
    function tick(now) {
      if (!sampling) return;
      samples.push(now - last);
      last = now;
      if (now >= sampleStop) { sampling = false; reportSamples(durationMs); return; }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  function reportSamples(durationMs) {
    if (samples.length < 4) return;
    var s = samples.slice(1).sort(function (a, b) { return a - b; });
    var sum = 0; for (var i = 0; i < s.length; i++) sum += s[i];
    var payload = {
      count: s.length,
      mean: sum / s.length,
      p50: s[Math.floor(s.length * 0.5)],
      p95: s[Math.floor(s.length * 0.95)],
      max: s[s.length - 1],
      // A 60Hz frame is 16.7ms; anything past 32ms means at least one skipped.
      dropped: s.filter(function (v) { return v > 32; }).length,
      transitionMs: durationMs,
      heap: (w.performance && performance.memory) ? performance.memory.usedJSHeapSize : null,
      at: Date.now(),
    };
    w.__pfFrameStats = payload;
    try {
      fetch('/api/metrics/frames', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
      }).catch(function () {});
    } catch (e) { /* metrics must never break the picture */ }
  }

  // ------------------------------------------------------------------- init

  Slideshow.init = function () {
    view = document.getElementById('slideshow-view');
    layerA = document.getElementById('layer-a');
    layerB = document.getElementById('layer-b');
    imgA = layerA.querySelector('img');
    imgB = layerB.querySelector('img');
    elEmpty = document.getElementById('ss-empty');
    elCounter = document.getElementById('ss-counter');
    elOverlay = document.getElementById('ss-overlay');
    elOffline = document.getElementById('ss-offline');
    elOvPause = document.getElementById('ov-pause');
    current = layerA;

    // Any deliberate input on the Pi (touch, click, key) reveals the controls.
    ['pointerdown', 'mousemove', 'keydown', 'touchstart', 'wheel'].forEach(function (ev) {
      view.addEventListener(ev, function () { Slideshow.showOverlay(); }, { passive: true });
    });

    document.getElementById('ov-prev').addEventListener('click', hit(function () { PF.control('prev'); }));
    document.getElementById('ov-next').addEventListener('click', hit(function () { PF.control('next'); }));
    document.getElementById('ov-pause').addEventListener('click', hit(function () { PF.control('toggle-pause'); }));
    document.getElementById('ov-manage').addEventListener('click', hit(function () { PF.control('stop'); }));
    document.getElementById('ov-exit').addEventListener('click', hit(function () {
      w.PFApp.confirmExitToDesktop();
    }));
  };

  function hit(fn) {
    return function (e) { e.stopPropagation(); Slideshow.showOverlay(); fn(); };
  }

  Slideshow.showOverlay = function () {
    if (!elOverlay) return;
    elOverlay.classList.add('show');
    elCounter.classList.add('show');
    if (overlayTimer) clearTimeout(overlayTimer);
    overlayTimer = setTimeout(function () {
      elOverlay.classList.remove('show');
      elCounter.classList.remove('show');
    }, 5000);
  };

  Slideshow.hideOverlay = function () {
    if (overlayTimer) clearTimeout(overlayTimer);
    if (elOverlay) { elOverlay.classList.remove('show'); elCounter.classList.remove('show'); }
  };

  Slideshow.setOffline = function (off) {
    if (elOffline) elOffline.classList.toggle('show', !!off);
  };

  Slideshow.show = function () { view.classList.remove('hidden'); };
  Slideshow.hide = function () { view.classList.add('hidden'); Slideshow.hideOverlay(); };

  // ------------------------------------------------------------------ render

  function url(id) { return '/img/derived/' + id + '.jpg'; }

  function otherLayer() { return current === layerA ? layerB : layerA; }

  /**
   * Write a caption into a layer. The server has already decided everything -
   * the wording, whether either field appears, and how loudly - so there is no
   * caption logic on this side to drift out of step with it.
   */
  function setCaption(layerEl, cap) {
    var box = layerEl.__cap || (layerEl.__cap = layerEl.querySelector('.caption'));
    if (!box) return;
    var dEl = box.__d || (box.__d = box.querySelector('.cap-date'));
    var lEl = box.__l || (box.__l = box.querySelector('.cap-loc'));
    if (!cap) {
      box.classList.add('cap-off');
      dEl.textContent = '';
      lEl.textContent = '';
      return;
    }
    dEl.textContent = cap.date || '';
    dEl.classList.toggle('hidden', !cap.date);
    lEl.textContent = cap.location || '';
    lEl.classList.toggle('hidden', !cap.location);
    box.classList.toggle('dim', cap.prominent === false);
    box.classList.remove('cap-off');
  }

  /**
   * Crossfade to a photo. Only opacity changes, on two pre-promoted layers,
   * so the compositor handles the whole animation.
   */
  function crossfade(photoId, immediate, cap) {
    // Claim the transition SYNCHRONOUSLY. Setting this inside the rAF that runs
    // after decode() left a window in which a second command started another
    // crossfade against the same layer; the two callbacks then raised and
    // lowered the same element and the screen went black until the next change.
    transitioning = true;
    var myToken = ++fadeToken;
    var next = otherLayer();
    var img = next.querySelector('img');
    // Set before the fade begins, so the caption rises with its own photo.
    setCaption(next, cap);

    var go = function () {
      // A newer crossfade superseded this one while we were decoding.
      if (myToken !== fadeToken) return;
      view.style.setProperty('--fade', (immediate ? 0 : fadeMs) + 'ms');
      if (!immediate && fadeMs > 0) startSampling(fadeMs);

      // Raise the incoming layer, drop the outgoing one in the same frame.
      requestAnimationFrame(function () {
        next.classList.add('show');
        current.classList.remove('show');
        var prev = current;
        current = next;
        currentPhotoId = photoId;
        transitioning = true;
        setTimeout(function () {
          if (myToken !== fadeToken) return;
          transitioning = false;
          // Release the off-screen bitmap so a long run does not accumulate
          // decoded images the compositor is still holding.
          var pimg = prev.querySelector('img');
          if (pimg && pimg.src && prev !== current) pimg.removeAttribute('src');
          // Converge on whatever the server last asked for. Comparing against a
          // single desired value (rather than a queue) means any number of
          // rapid Next taps collapse into one more crossfade to the right photo.
          if (desiredPhotoId !== null && desiredPhotoId !== currentPhotoId) {
            crossfade(desiredPhotoId, false, desiredCaption);
          } else {
            // The photo is already right, but a caption change may have arrived
            // while this fade was running. It could not be applied then -
            // `current` was still the outgoing layer, so writing to it would
            // have altered the picture being faded away from. Converge on it
            // now, the same way the photo itself converges.
            setCaption(current, desiredCaption);
          }
        }, (immediate ? 0 : fadeMs) + 60);
      });
    };

    img.src = url(photoId);
    if (img.decode) {
      img.decode().then(go).catch(go);      // .catch: a cache hit can reject spuriously
    } else if (img.complete) {
      go();
    } else {
      img.onload = go;
      img.onerror = go;
    }
  }

  function preloadNext(id) {
    if (!id || id === preloadId) return;
    preloadId = id;
    preload = new Image();
    preload.src = url(id);
    if (preload.decode) preload.decode().catch(function () {});
  }

  /** Apply a state snapshot from the server. */
  Slideshow.apply = function (s) {
    fadeMs = typeof s.transitionMs === 'number' ? s.transitionMs : 1200;
    view.classList.toggle('fill', s.fitMode === 'fill');

    // The transport button shows the action it will perform, not the state it
    // is in. Set from the server snapshot rather than toggled on click, so a
    // pause from the phone is reflected here too. Updated before the empty
    // -library return below, which must not leave a stale glyph behind.
    if (elOvPause) {
      elOvPause.innerHTML = s.paused ? '&#9654;' : '&#10074;&#10074;';
      elOvPause.setAttribute('aria-label', s.paused ? 'Resume' : 'Pause');
    }

    desiredPhotoId = s.photoId;
    desiredCaption = s.caption || null;

    if (!s.photoId) {
      fadeToken++;               // abandon any transition in flight
      transitioning = false;
      elEmpty.classList.remove('hidden');
      layerA.classList.remove('show');
      layerB.classList.remove('show');
      imgA.removeAttribute('src');
      imgB.removeAttribute('src');
      setCaption(layerA, null);
      setCaption(layerB, null);
      currentPhotoId = null;
      elCounter.textContent = '';
      return;
    }

    elEmpty.classList.add('hidden');
    elCounter.textContent = (s.index + 1) + ' / ' + s.count;

    if (s.photoId !== currentPhotoId && !transitioning) {
      // s.cut is set by the arrows: jump straight to the photo, no fade.
      crossfade(s.photoId, currentPhotoId === null || !!s.cut, desiredCaption);
    } else if (s.photoId === currentPhotoId && !transitioning) {
      // Same photo, possibly a different caption: switching captions off, or
      // changing the mode, or a date correction landing over the realtime
      // channel. It has to reach the picture already on screen rather than
      // waiting for the next one.
      setCaption(current, desiredCaption);
    }
    // If a transition is in flight, desiredPhotoId above is enough: the
    // completion handler converges on it.
    preloadNext(s.nextPhotoId);
  };

  /**
   * The address to type, on the screen someone reads while holding a phone.
   *
   * Both of them: the name is far easier to type and to remember, and the
   * number is the one that works on a device whose browser cannot resolve a
   * .local name. Showing only one would be wrong for somebody.
   */
  Slideshow.setEmptyUrl = function (a) {
    var main = document.getElementById('ss-empty-url');
    var alt = document.getElementById('ss-empty-url-alt');
    if (!main) return;
    var addr = (a && typeof a === 'object') ? a : { name: null, ip: String(a || '') };
    var first = addr.name || addr.ip;
    var second = addr.name && addr.ip ? addr.ip : null;
    if (first) main.textContent = first;
    if (alt) {
      alt.classList.toggle('hidden', !second);
      if (second) alt.textContent = 'or ' + second;
    }
  };

  Slideshow.currentPhotoId = function () { return currentPhotoId; };

  w.PFSlideshow = Slideshow;
})(window);
