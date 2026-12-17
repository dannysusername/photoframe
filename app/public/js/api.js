/* Shared plumbing: REST helpers plus the live channel that keeps the monitor
   and every phone in step. No framework, no build step. */
(function (w) {
  'use strict';

  var API = {};

  // ------------------------------------------------------------------ fetch

  // Admin actions (deleting, settings, albums) need the frame's admin PIN.
  // When the server says so, ask for it once, unlock this browser, and retry.
  function unlock(code) {
    var setup = code === 'needs_pin_setup';
    var pin = w.prompt(setup
      ? 'Set an admin PIN for this frame (4 to 8 digits). You will need it to delete photos or change settings.'
      : 'Enter the frame\'s admin PIN');
    if (pin === null) return Promise.reject(new Error('Admin PIN needed for that.'));
    if (setup) {
      var again = w.prompt('Type the same PIN again');
      if (again !== pin) return Promise.reject(new Error('The two PINs did not match.'));
    }
    return request('POST', setup ? '/api/admin/setup' : '/api/admin/login', { pin: pin }, { noUnlock: true });
  }

  function request(method, url, body, opts) {
    var o = opts || {};
    return rawRequest(method, url, body, o).catch(function (err) {
      if (o.noUnlock || err.status !== 401 || (err.code !== 'needs_admin' && err.code !== 'needs_pin_setup')) throw err;
      return unlock(err.code).then(function () { return rawRequest(method, url, body, o); });
    });
  }

  function rawRequest(method, url, body, opts) {
    var o = opts || {};
    var init = { method: method, headers: {} };
    if (body !== undefined && body !== null) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (o.signal) init.signal = o.signal;
    init.credentials = 'same-origin';
    return fetch(url, init).then(function (res) {
      var ct = res.headers.get('content-type') || '';
      var parse = ct.indexOf('application/json') >= 0 ? res.json() : res.text();
      return parse.then(function (data) {
        if (!res.ok) {
          var msg = (data && data.error) || (typeof data === 'string' && data) || ('Request failed (' + res.status + ')');
          var err = new Error(msg);
          err.status = res.status;
          // Servers name recoverable conditions (a stale page cursor, say) with
          // a code; callers act on that rather than matching on the message.
          if (data && data.code) err.code = data.code;
          throw err;
        }
        return data;
      });
    });
  }

  API.get    = function (u, o) { return request('GET', u, null, o); };
  API.post   = function (u, b) { return request('POST', u, b); };
  API.patch  = function (u, b) { return request('PATCH', u, b); };
  API.del    = function (u, b) { return request('DELETE', u, b); };

  API.control = function (cmd) { return API.post('/api/control/' + cmd); };

  // ------------------------------------------------------------ live channel

  /**
   * EventSource with an explicit watchdog.
   *
   * EventSource reconnects on a clean close, but a wi-fi drop can leave a
   * socket that is open and silent. The server sends a heartbeat every 15s as a
   * real data frame (an SSE *comment* would keep the socket warm but never
   * reach onmessage, so the watchdog below would kill healthy connections); if
   * 40s pass with nothing at all we tear the connection down and build a new
   * one rather than sitting on a dead pipe. That is what keeps "the connection
   * must reconnect on its own after wi-fi blips" true in practice.
   */
  function Live(handlers) {
    this.h = handlers || {};
    this.es = null;
    this.lastMessage = 0;
    this.watchdog = null;
    this.connected = false;
    this.backoff = 500;
  }

  Live.prototype.start = function () {
    var self = this;
    this.stop();
    try {
      this.es = new EventSource('/api/events');
    } catch (e) {
      setTimeout(function () { self.start(); }, 2000);
      return;
    }
    this.lastMessage = Date.now();

    this.es.onopen = function () {
      self.backoff = 500;
      // A fresh connection is never stale, even if no data has arrived yet.
      self.lastMessage = Date.now();
      if (!self.connected) { self.connected = true; if (self.h.onStatus) self.h.onStatus(true); }
    };

    this.es.onmessage = function (ev) {
      self.lastMessage = Date.now();
      if (!self.connected) { self.connected = true; if (self.h.onStatus) self.h.onStatus(true); }
      var data;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      if (self.h.onEvent) self.h.onEvent(data);
    };

    this.es.onerror = function () {
      if (self.connected) { self.connected = false; if (self.h.onStatus) self.h.onStatus(false); }
      // Let EventSource do its own retry first; the watchdog handles the case
      // where it thinks it is fine and it is not.
    };

    this.watchdog = setInterval(function () {
      if (Date.now() - self.lastMessage > 40000) {
        if (self.connected) { self.connected = false; if (self.h.onStatus) self.h.onStatus(false); }
        self.backoff = Math.min(self.backoff * 2, 10000);
        setTimeout(function () { self.start(); }, self.backoff);
      }
    }, 5000);
  };

  Live.prototype.stop = function () {
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
    if (this.es) { try { this.es.close(); } catch (e) {} this.es = null; }
  };

  API.Live = Live;

  // ------------------------------------------------------------------ utils

  API.bytes = function (n) {
    if (n === null || n === undefined || isNaN(n)) return '—';
    var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0, v = Number(n);
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return (v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)) + ' ' + u[i];
  };

  API.plural = function (n, one, many) {
    return n + ' ' + (n === 1 ? one : (many || one + 's'));
  };

  API.el = function (tag, attrs, children) {
    var e = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (k === 'class') e.className = attrs[k];
        else if (k === 'text') e.textContent = attrs[k];
        else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2).toLowerCase(), attrs[k]);
        else if (attrs[k] !== null && attrs[k] !== undefined) e.setAttribute(k, attrs[k]);
      }
    }
    (children || []).forEach(function (c) {
      if (c === null || c === undefined) return;
      e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return e;
  };

  API.toast = function (message, kind, ms) {
    var host = document.getElementById('toasts');
    if (!host) return;
    var t = API.el('div', { class: 'toast ' + (kind || ''), text: message });
    host.appendChild(t);
    setTimeout(function () {
      t.style.transition = 'opacity .25s';
      t.style.opacity = '0';
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 260);
    }, ms || 4200);
  };

  /**
   * Plain-language confirmation dialog. Returns a promise resolving true/false.
   * Used for anything the user cannot trivially undo from where they are
   * standing - which, with no keyboard on the Pi, is most of it.
   */
  API.confirm = function (opts) {
    return new Promise(function (resolve) {
      var root = document.getElementById('modal-root');
      var back = API.el('div', { class: 'modal-back' });
      var box = API.el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' });
      box.appendChild(API.el('h3', { text: opts.title }));
      var body = API.el('div', { class: 'modal-body' });
      (opts.body || '').split('\n').forEach(function (line) {
        body.appendChild(API.el('p', { text: line }));
      });
      box.appendChild(body);
      var actions = API.el('div', { class: 'modal-actions' });
      var cancel = API.el('button', { class: 'btn', type: 'button', text: opts.cancelLabel || 'Cancel' });
      var ok = API.el('button', {
        class: 'btn ' + (opts.danger ? 'solid-danger' : 'primary'),
        type: 'button', text: opts.confirmLabel || 'Continue',
      });
      actions.appendChild(cancel); actions.appendChild(ok);
      box.appendChild(actions);
      back.appendChild(box);
      root.appendChild(back);

      function done(v) { if (back.parentNode) back.parentNode.removeChild(back); resolve(v); }
      cancel.addEventListener('click', function () { done(false); });
      ok.addEventListener('click', function () { done(true); });
      back.addEventListener('click', function (e) { if (e.target === back) done(false); });
      document.addEventListener('keydown', function esc(e) {
        if (e.key === 'Escape') { document.removeEventListener('keydown', esc); done(false); }
      });
      setTimeout(function () { ok.focus(); }, 30);
    });
  };

  API.prompt = function (opts) {
    return new Promise(function (resolve) {
      var root = document.getElementById('modal-root');
      var back = API.el('div', { class: 'modal-back' });
      var box = API.el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' });
      box.appendChild(API.el('h3', { text: opts.title }));
      if (opts.body) box.appendChild(API.el('p', { text: opts.body }));
      var input = API.el('input', { type: 'text', value: opts.value || '', placeholder: opts.placeholder || '' });
      box.appendChild(input);
      var actions = API.el('div', { class: 'modal-actions' });
      var cancel = API.el('button', { class: 'btn', type: 'button', text: 'Cancel' });
      var ok = API.el('button', { class: 'btn primary', type: 'button', text: opts.confirmLabel || 'Save' });
      actions.appendChild(cancel); actions.appendChild(ok);
      box.appendChild(actions);
      back.appendChild(box);
      root.appendChild(back);
      function done(v) { if (back.parentNode) back.parentNode.removeChild(back); resolve(v); }
      cancel.addEventListener('click', function () { done(null); });
      ok.addEventListener('click', function () { done(input.value); });
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') done(input.value); });
      back.addEventListener('click', function (e) { if (e.target === back) done(null); });
      setTimeout(function () { input.focus(); input.select(); }, 30);
    });
  };

  /** Pick from a list. Resolves to the chosen value, or null. */
  API.choose = function (opts) {
    return new Promise(function (resolve) {
      var root = document.getElementById('modal-root');
      var back = API.el('div', { class: 'modal-back' });
      var box = API.el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' });
      box.appendChild(API.el('h3', { text: opts.title }));
      if (opts.body) box.appendChild(API.el('p', { text: opts.body }));
      function done(v) { if (back.parentNode) back.parentNode.removeChild(back); resolve(v); }
      var list = API.el('div', { class: 'row modal-body', style: 'flex-direction:column;margin-bottom:1rem' });
      (opts.options || []).forEach(function (o) {
        list.appendChild(API.el('button', {
          class: 'btn wide', type: 'button', text: o.label,
          onclick: function () { done(o.value); },
        }));
      });
      box.appendChild(list);
      var actions = API.el('div', { class: 'modal-actions' });
      actions.appendChild(API.el('button', {
        class: 'btn', type: 'button', text: 'Cancel', onclick: function () { done(null); },
      }));
      box.appendChild(actions);
      back.appendChild(box);
      root.appendChild(back);
      back.addEventListener('click', function (e) { if (e.target === back) done(null); });
    });
  };

  w.PF = API;
})(window);
