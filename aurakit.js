/*! AuraKit 1.0.0 — a framework for web pages running in Aura Browser and the AuraClip App Clip.
 *
 * One script, no dependencies, no build step. It wraps the native `window.Aura` bridge and adds:
 *   AuraKit.ready()       environment detection (Aura Browser, App Clip, iframe, simulator, plain browser)
 *   AuraKit.haptics       one-line haptics, presets, Morse, fallbacks
 *   AuraKit.link()        iPhone-to-iPhone link: automatic pairing, reconnection, typed messages,
 *                         request/answer, state sync, shared state, messages larger than 64 KB
 *   AuraKit.ble           Bluetooth LE devices with notifications and automatic reconnection
 *   AuraKit.proximity     proximity sensor
 *   AuraKit.flic          Flic 2 buttons: pairing, gestures, per-button actions, data-flic elements
 *   AuraKit.statusBar     show or hide the iOS status bar at any time
 *   AuraKit.orientation   lock the screen rotation
 *   AuraKit.systemGestures  edge swipes: the first one goes to the page, not to iOS
 *   AuraKit.volumeButtons the volume buttons as triggers
 *   AuraKit.keyboard      bar above the keyboard, text formatting, input bar glued to the keyboard
 *   AuraKit.experimental.glass   EXPERIMENTAL native Liquid Glass buttons over HTML elements
 *   AuraKit.camera        camera, torch, snapshots
 *   AuraKit.share         iOS share sheet: text, link, images (Save Image → Photos), files
 *   AuraKit.savePhoto()   saves an image straight to Photos (Aura Browser; share sheet in the App Clip)
 *   AuraKit.keepScreenAwake()  keeps the screen on while the page is on screen
 *   AuraKit.contact       contact card (virtual business card), ready to save
 *   AuraKit.device()      device identifiers
 *   AuraKit.registerDevice()  records the phone that opened the App Clip in devices_appcliped/ on the server
 *   AuraKit.checkDevice()     sends the phone to another page when its file there says "off"
 *   AuraKit.quitAppClip() closes the App Clip
 *   iframes               pages inside an iframe get the same API through their parent page
 *
 * Reference: docs/API.md. */
(function (root) {
  'use strict';
  if (root.AuraKit) return;

  var VERSION = '1.0.0';
  var TAG = '__aurakit';
  var params = new URLSearchParams(location.search);
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var uid = function () { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); };
  var inFrame = (function () { try { return window.self !== window.top; } catch (e) { return true; } })();
  var quiet = function (p) { if (p && typeof p.catch === 'function') p.catch(function () {}); return p; };

  // ------------------------------------------------------------------ Emitter
  class Emitter {
    constructor() { this._listeners = new Map(); }
    on(name, fn) {
      if (!this._listeners.has(name)) this._listeners.set(name, new Set());
      this._listeners.get(name).add(fn);
      return () => this.off(name, fn);
    }
    once(name, fn) { const off = this.on(name, (...a) => { off(); fn(...a); }); return off; }
    off(name, fn) { const set = this._listeners.get(name); if (set) set.delete(fn); }
    emit(name, ...args) {
      const set = this._listeners.get(name);
      if (!set) return;
      [...set].forEach((fn) => { try { fn(...args); } catch (e) { console.error('[AuraKit]', e); } });
    }
  }

  // Every native event, re-emitted here (works the same in iframes).
  var EVENTS = ['peer.connected', 'peer.message', 'peer.disconnected', 'bluetooth.discovered',
    'bluetooth.notification', 'bluetooth.state', 'bluetooth.disconnected', 'proximity', 'volumeButton', 'glass.tap',
    'keyboard.show', 'keyboard.hide', 'keyboard.change', 'keyboard.toolbar.tap', 'flic.press', 'flic.state'];
  var bus = new Emitter();
  var native = function () { return window.Aura || null; };
  (function subscribeNative() {
    var A = native();
    if (!A || typeof A.on !== 'function') return;
    EVENTS.forEach(function (name) { A.on(name, function (detail) { bus.emit(name, detail); }); });
  })();

  // ------------------------------------------------------------------ Calls (native or through the parent page)
  // Native functions an iframe may call through its parent page. The peer link goes through AuraKit.link() instead.
  var FRAME_CALLS = ['capabilities', 'deviceInfo', 'haptic', 'prepareHaptics', 'proximity.start', 'proximity.stop',
    'statusBar.set', 'statusBar.get', 'orientation.lock', 'orientation.unlock', 'orientation.get',
    'systemGestures.defer', 'systemGestures.allow', 'systemGestures.reset', 'systemGestures.get',
    'volumeButtons.start', 'volumeButtons.stop', 'contact.add',
    'bluetooth.state', 'bluetooth.requestDevice', 'bluetooth.scan', 'bluetooth.stopScan', 'bluetooth.connect',
    'bluetooth.disconnect', 'bluetooth.read', 'bluetooth.write', 'bluetooth.startNotifications', 'bluetooth.stopNotifications',
    'flic.start', 'flic.state', 'flic.pair', 'flic.cancelPairing', 'flic.arm', 'flic.mode', 'flic.connect', 'flic.disconnect', 'flic.forget',
    'torch.set', 'torch.get', 'share', 'photos.save'];

  function callNative(path, args) {
    var A = native();
    if (!A) return Promise.reject(new Error('Aura is not available on this page.'));
    var parts = path.split('.');
    var owner = A;
    for (var i = 0; i < parts.length - 1; i++) owner = owner && owner[parts[i]];
    var fn = owner && owner[parts[parts.length - 1]];
    if (typeof fn !== 'function') return Promise.reject(new Error('Aura.' + path + ' does not exist.'));
    try { return Promise.resolve(fn.apply(owner, args || [])); } catch (e) { return Promise.reject(e); }
  }

  var mode = 'none';           // 'native' | 'frame' | 'none' once ready() has run
  function call(path) {
    var args = Array.prototype.slice.call(arguments, 1);
    if (mode === 'frame') return frameChild.call(path, args);
    return callNative(path, args);
  }

  // ------------------------------------------------------------------ Environment
  var env = null;
  var readyPromise = null;
  var withTimeout = function (p, ms) {
    return Promise.race([p, new Promise(function (_, reject) { setTimeout(function () { reject(new Error('timeout')); }, ms); })]);
  };

  async function detect() {
    var e = { available: false, appClip: false, browser: false, caps: null, frame: inFrame, mock: false, reason: '', version: VERSION };
    var A = native();
    if (A) {
      try {
        e.caps = await withTimeout(callNative('capabilities'), 3000);
        e.available = true;
        e.mock = !!A.__mock;
        mode = 'native';
      } catch (err) {
        e.reason = err && err.message === 'timeout' ? 'Aura did not answer.' : (err && err.message) || String(err);
      }
    } else {
      e.reason = 'Not running in Aura (open the page in Aura Browser or the AuraClip App Clip, or add ?mock=host for the simulator).';
    }
    if (!e.available && inFrame) {
      var parentEnv = await frameChild.hello();
      if (parentEnv && parentEnv.available) {
        e.caps = parentEnv.caps;
        e.available = true;
        e.mock = parentEnv.mock;
        e.proxied = true;
        e.reason = '';
        mode = 'frame';
      }
    }
    if (e.available) {
      e.appClip = !!e.caps.appClip;
      e.browser = !e.appClip;
    } else if (location.protocol !== 'https:' && A) {
      e.reason += ' (the page must be served over HTTPS)';
    }
    env = e;
    return e;
  }

  function ready() { return readyPromise || (readyPromise = detect()); }

  // ------------------------------------------------------------------ iframe proxy: child side
  var frameChild = (function () {
    var pending = new Map();
    var parentOrigin = location.origin;
    var helloResolve = null;
    var linkListener = null;

    function post(msg) {
      msg[TAG] = 1;
      try { window.parent.postMessage(msg, parentOrigin === 'null' ? '*' : parentOrigin); } catch (e) { /* ignore */ }
    }
    if (inFrame) {
      window.addEventListener('message', function (ev) {
        var m = ev.data;
        if (!m || m[TAG] !== 1 || ev.source !== window.parent) return;
        if (parentOrigin !== '*' && ev.origin !== parentOrigin && parentOrigin !== 'null') return;
        switch (m.op) {
          case 'hello.ok': if (helloResolve) { helloResolve(m.env); helloResolve = null; } break;
          case 'result': {
            var p = pending.get(m.id);
            if (!p) return;
            pending.delete(m.id);
            if (m.ok) p.resolve(m.value); else p.reject(new Error(m.error));
            break;
          }
          case 'event': bus.emit(m.name, m.detail); break;
          default: if (m.op.indexOf('link.') === 0 && linkListener) linkListener(m);
        }
      });
    }
    return {
      setParentOrigin: function (o) { parentOrigin = o; },
      hello: function () {
        return new Promise(function (resolve) {
          helloResolve = resolve;
          post({ op: 'hello' });
          setTimeout(function () { if (helloResolve) { helloResolve(null); helloResolve = null; } }, 3500);
        });
      },
      // Request to the parent page, answered with op 'result'.
      rpc: function (msg, timeout) {
        return new Promise(function (resolve, reject) {
          var id = uid();
          msg.id = id;
          pending.set(id, { resolve: resolve, reject: reject });
          post(msg);
          setTimeout(function () {
            if (pending.has(id)) { pending.delete(id); reject(new Error('The parent page did not answer (' + (msg.path || msg.op) + ').')); }
          }, timeout || 10000);
        });
      },
      call: function (path, args) {
        return this.rpc({ op: 'call', path: path, args: args }, path.indexOf('bluetooth.') === 0 ? 60000 : 10000);
      },
      post: post,
      onLink: function (fn) { linkListener = fn; },
    };
  })();

  // ------------------------------------------------------------------ iframe proxy: parent side
  var frameHost = (function () {
    var allowed = [location.origin];      // origins whose frames may use Aura through this page
    var frames = new Map();               // source window -> origin
    var linked = new Map();               // source window -> origin, frames attached to the link

    function send(win, origin, msg) {
      msg[TAG] = 1;
      try { win.postMessage(msg, origin === 'null' ? '*' : origin); } catch (e) { frames.delete(win); linked.delete(win); }
    }
    function broadcast(map, msg) { map.forEach(function (origin, win) { send(win, origin, Object.assign({}, msg)); }); }

    window.addEventListener('message', async function (ev) {
      var m = ev.data;
      if (!m || m[TAG] !== 1 || !ev.source || ev.source === window) return;
      if (inFrame && ev.source === window.parent) return;      // answers from our own parent: handled by frameChild
      if (allowed.indexOf('*') < 0 && allowed.indexOf(ev.origin) < 0) return;
      var win = ev.source, origin = ev.origin;
      var e = await ready();
      if (mode !== 'native') {
        if (m.op === 'hello') send(win, origin, { op: 'hello.ok', env: null });
        return;
      }
      frames.set(win, origin);
      switch (m.op) {
        case 'hello': send(win, origin, { op: 'hello.ok', env: e }); break;
        case 'call':
          if (FRAME_CALLS.indexOf(m.path) < 0) { send(win, origin, { op: 'result', id: m.id, ok: false, error: 'Aura.' + m.path + ' is not available in an iframe.' }); return; }
          callNative(m.path, m.args).then(
            function (value) { send(win, origin, { op: 'result', id: m.id, ok: true, value: value }); },
            function (err) { send(win, origin, { op: 'result', id: m.id, ok: false, error: (err && err.message) || String(err) }); });
          break;
        case 'link.attach': {
          linked.set(win, origin);
          var l0 = link(m.options || {});      // the frame may be the first to ask for the link
          send(win, origin, { op: 'link.state', state: l0._snapshot() });
          break;
        }
        case 'link.send': {
          var l = mainLink;
          var ok = l ? await l._sendEnvelope({ t: m.t, d: m.d }, m.to) : false;
          // shared state changed in a frame: this page (and its other frames) see it too
          if (l && m.t === '~state') l._receive({ t: m.t, d: m.d }, 'frame');
          send(win, origin, { op: 'result', id: m.id, ok: true, value: ok });
          break;
        }
        case 'link.control': if (mainLink && typeof mainLink[m.action] === 'function' && ['start', 'stop', 'restart', 'setRoom'].indexOf(m.action) >= 0) mainLink[m.action].apply(mainLink, m.args || []); break;
      }
    });

    // Native events are forwarded to every frame that said hello (the peer link goes through link.* instead).
    EVENTS.forEach(function (name) {
      if (name.indexOf('peer.') === 0) return;
      bus.on(name, function (detail) { if (frames.size) broadcast(frames, { op: 'event', name: name, detail: detail }); });
    });

    return {
      allow: function (origins) { allowed = [].concat(origins || []); if (allowed.indexOf(location.origin) < 0) allowed.push(location.origin); },
      linkEvent: function (name, payload) { if (linked.size) broadcast(linked, { op: 'link.event', name: name, payload: payload }); },
    };
  })();

  // ------------------------------------------------------------------ Haptics
  var vibrate = function (pattern) { try { return !!(navigator.vibrate && navigator.vibrate(pattern)); } catch (e) { return false; } };
  var hapticsOn = function () { return env && env.available && env.caps && env.caps.haptics !== false; };

  function playNative() {
    var args = arguments;
    if (env) return hapticsOn() ? quiet(call.apply(null, ['haptic'].concat([].slice.call(args)))) : null;
    return ready().then(function () { return hapticsOn() ? quiet(call.apply(null, ['haptic'].concat([].slice.call(args)))) : null; });
  }

  var PRESETS = {
    tick: [{ time: 0, intensity: 0.6, sharpness: 1 }],
    double: [{ time: 0, intensity: 1, sharpness: 1 }, { time: 0.15, intensity: 1, sharpness: 1 }],
    triple: [{ time: 0, intensity: 1, sharpness: 1 }, { time: 0.13, intensity: 1, sharpness: 1 }, { time: 0.26, intensity: 1, sharpness: 1 }],
    heartbeat: [{ time: 0, intensity: 1, sharpness: 0.4 }, { time: 0.18, intensity: 0.7, sharpness: 0.3 }, { time: 0.9, intensity: 1, sharpness: 0.4 }, { time: 1.08, intensity: 0.7, sharpness: 0.3 }],
    knock: [{ time: 0, intensity: 1, sharpness: 0.2 }, { time: 0.25, intensity: 1, sharpness: 0.2 }, { time: 0.5, intensity: 1, sharpness: 0.2 }],
    alarm: [0, 0.25, 0.5, 0.75].map(function (t) { return { time: t, duration: 0.15, intensity: 1, sharpness: 0.8 }; }),
    ramp: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7].map(function (t, i) { return { time: t, intensity: 0.2 + i * 0.11, sharpness: 0.5 }; }),
    drumroll: Array.from({ length: 16 }, function (_, i) { return { time: i * 0.05, intensity: 0.4 + i * 0.035, sharpness: 0.9 }; }).concat([{ time: 1.0, intensity: 1, sharpness: 1 }]),
    buzz: [{ time: 0, duration: 0.5, intensity: 1, sharpness: 0.3 }],
  };

  var MORSE = { a: '.-', b: '-...', c: '-.-.', d: '-..', e: '.', f: '..-.', g: '--.', h: '....', i: '..', j: '.---', k: '-.-', l: '.-..',
    m: '--', n: '-.', o: '---', p: '.--.', q: '--.-', r: '.-.', s: '...', t: '-', u: '..-', v: '...-', w: '.--', x: '-..-', y: '-.--',
    z: '--..', 0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-', 5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.' };

  // Pattern → navigator.vibrate list (fallback outside Aura, e.g. Android browsers).
  function toVibrate(events) {
    var list = [], at = 0;
    events.slice().sort(function (a, b) { return a.time - b.time; }).forEach(function (ev) {
      var start = Math.round(ev.time * 1000), len = Math.max(15, Math.round((ev.duration || 0.03) * 1000));
      if (list.length) list.push(Math.max(0, start - at)); else if (start > 0) list.push(0, start);
      list.push(len);
      at = start + len;
    });
    return list;
  }

  var haptics = {
    /** Raw call, same arguments as Aura.haptic(). */
    play: function () { return playNative.apply(null, arguments); },
    impact: function (style, intensity) {
      var o = { style: style || 'medium' };
      if (intensity != null) o.intensity = intensity;
      if (env && !hapticsOn()) { vibrate(style === 'heavy' || style === 'rigid' ? 30 : 15); return null; }
      return playNative('impact', o);
    },
    tap: function (style, intensity) { return haptics.impact(style || 'medium', intensity); },
    light: function () { return haptics.impact('light'); },
    medium: function () { return haptics.impact('medium'); },
    heavy: function () { return haptics.impact('heavy'); },
    soft: function () { return haptics.impact('soft'); },
    rigid: function () { return haptics.impact('rigid'); },
    success: function () { if (env && !hapticsOn()) vibrate([20, 60, 30]); return playNative('notification', { style: 'success' }); },
    warning: function () { if (env && !hapticsOn()) vibrate([30, 80, 30]); return playNative('notification', { style: 'warning' }); },
    error: function () { if (env && !hapticsOn()) vibrate([40, 60, 40, 60, 40]); return playNative('notification', { style: 'error' }); },
    selection: function () { if (env && !hapticsOn()) vibrate(8); return playNative('selection'); },
    /** Core Haptics pattern: [{ time, intensity, sharpness, duration }], times in seconds. */
    pattern: function (events) {
      if (!Array.isArray(events) || !events.length) return null;
      var run = function () {
        if (!hapticsOn()) { vibrate(toVibrate(events)); return null; }
        if (env.caps.customHaptics === false) {            // old hardware: a sequence of taps
          events.forEach(function (ev) { setTimeout(function () { quiet(call('haptic', 'impact', { style: 'heavy', intensity: ev.intensity == null ? 1 : ev.intensity })); }, ev.time * 1000); });
          return null;
        }
        return quiet(call('haptic', { type: 'pattern', events: events }));
      };
      return env ? run() : ready().then(run);
    },
    /** Continuous buzz. */
    buzz: function (seconds, intensity, sharpness) {
      return haptics.pattern([{ time: 0, duration: seconds == null ? 0.4 : seconds, intensity: intensity == null ? 1 : intensity, sharpness: sharpness == null ? 0.3 : sharpness }]);
    },
    /** Named pattern: tick, double, triple, heartbeat, knock, alarm, ramp, drumroll, buzz. */
    preset: function (name) {
      var p = PRESETS[name];
      if (!p) throw new Error('Unknown haptic preset: ' + name + ' (available: ' + Object.keys(PRESETS).join(', ') + ')');
      return haptics.pattern(p);
    },
    presets: PRESETS,
    /** Morse code: '.' and '-' or plain text. Returns the duration in seconds. */
    morse: function (text, options) {
      var unit = (options && options.unit) || 0.08, t = 0, events = [];
      var code = /^[\s.\-/]+$/.test(text) ? text : String(text).toLowerCase().split('').map(function (c) { return c === ' ' ? '/' : (MORSE[c] || ''); }).join(' ');
      code.split('').forEach(function (c) {
        if (c === '.') { events.push({ time: t, duration: unit, intensity: 1, sharpness: 0.6 }); t += unit * 2; }
        else if (c === '-') { events.push({ time: t, duration: unit * 3, intensity: 1, sharpness: 0.6 }); t += unit * 4; }
        else if (c === ' ') t += unit * 2;
        else if (c === '/') t += unit * 4;
      });
      haptics.pattern(events);
      return t;
    },
    morseCode: function (text) { return String(text).toLowerCase().split('').map(function (c) { return c === ' ' ? '/' : (MORSE[c] || ''); }).join(' '); },
    /** navigator.vibrate (works in Aura, no-op in Safari). */
    vibrate: vibrate,
    /** Removes the small latency of the first haptic. Called automatically on the first touch. */
    prepare: function () { return ready().then(function () { if (hapticsOn()) return quiet(call('prepareHaptics')); }); },
  };
  (function autoPrepare() {
    var done = false;
    var go = function () { if (done) return; done = true; haptics.prepare(); window.removeEventListener('pointerdown', go, true); };
    window.addEventListener('pointerdown', go, true);
  })();

  // ------------------------------------------------------------------ Device
  /** Device, screen, appearance and locale info. Not cached: the theme, orientation or text size can change. */
  function device() {
    return ready().then(function (e) {
      if (!e.available || (e.caps && e.caps.deviceInfo === false)) return null;
      return call('deviceInfo').catch(function () { return null; });
    });
  }

  // ------------------------------------------------------------------ Device id and registration
  // Aura gives the App Clip no identifier of its own for the phone (vendorId is empty, userId is the tag's),
  // so AuraKit makes one: a random UUID kept in localStorage. It lasts until iOS deletes the App Clip's data.
  var DEVICE_ID_KEY = 'aurakit.deviceId';
  var memoryDeviceId = null;
  function newUuid() {
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    var b = new Uint8Array(16);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(b);
    else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return (x + 256).toString(16).slice(1); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  /** This phone's identifier for this site: a UUID made on the first call and kept in localStorage. */
  function deviceId() {
    var id = null;
    try { id = localStorage.getItem(DEVICE_ID_KEY); } catch (e) { /* storage blocked */ }
    if (id && UUID_RE.test(id)) return id.toLowerCase();
    if (memoryDeviceId) return memoryDeviceId;
    id = newUuid().toLowerCase();
    try { localStorage.setItem(DEVICE_ID_KEY, id); } catch (e) { memoryDeviceId = id; }
    return id;
  }

  /** Sends this phone's id and info to a script on the page's server (server/aurakit-devices.php), which
   * keeps one file per phone in devices_appcliped/. Only in the App Clip unless appClipOnly is false.
   * options: { url = 'aurakit-devices.php', appClipOnly = true, extra, timeout = 8000 }.
   * Resolves to { registered: true, id, launches, firstSeen, lastSeen, isNew } or { registered: false, id, reason }. */
  async function registerDevice(options) {
    var o = options || {};
    var e = await ready();
    var id = deviceId();
    if (o.appClipOnly !== false && !e.appClip) {
      return { registered: false, id: id, reason: e.available ? 'Not in the App Clip.' : e.reason };
    }
    var info = (await device()) || {};
    var screen = info.screen || {};
    var locale = info.locale || {};
    var body = {
      id: id,
      appClip: !!e.appClip,
      tag: info.userId || null,
      page: location.href.split('#')[0],
      model: info.model || null,
      modelIdentifier: info.modelIdentifier || null,
      modelName: info.modelName || null,
      systemName: info.systemName || null,
      systemVersion: info.systemVersion || null,
      language: locale.language || null,
      region: locale.region || null,
      timeZone: locale.timeZone || null,
      screen: screen.nativeWidth ? screen.nativeWidth + 'x' + screen.nativeHeight : null,
      extra: o.extra === undefined ? null : o.extra,
    };
    var url = new URL(o.url || 'aurakit-devices.php', location.href).href;
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, o.timeout || 8000) : null;
    var res;
    try {
      res = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        credentials: 'same-origin', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined,
      });
    } catch (err) {
      throw new Error('registerDevice: ' + (err && err.name === 'AbortError' ? 'the server did not answer.' : 'could not reach ' + url + '.'));
    } finally { if (timer) clearTimeout(timer); }
    var data = null;
    try { data = await res.json(); } catch (err) { /* not JSON */ }
    if (!res.ok || !data || !data.ok) {
      throw new Error('registerDevice: ' + ((data && data.error) || 'the server answered ' + res.status + ' (is ' + url + ' installed?).'));
    }
    return { registered: true, id: data.id, status: data.status || 'on', launches: data.launches, firstSeen: data.first_seen,
      lastSeen: data.last_seen, isNew: !!data.new };
  }

  /** Asks the server for this phone's status ("on" or "off" in its devices_appcliped/ file) and goes to
   * options.redirect when it is "off". Call it as early as possible: the page is hidden until it answers.
   * options: { redirect, url = 'aurakit-devices.php', appClipOnly = true, unknown = 'continue',
   *            onError = 'continue', hidePage = true, timeout = 5000 }.
   * Resolves to { status: 'on' | 'off' | 'unknown' | 'error' | 'skipped', id, redirected, reason }. */
  async function checkDevice(options) {
    var o = options || {};
    var html = document.documentElement;
    var hidden = o.hidePage !== false && !html.style.visibility;
    if (hidden) html.style.visibility = 'hidden';
    var show = function () { if (hidden) { html.style.visibility = ''; hidden = false; } };
    var id = deviceId();
    var result;
    try {
      var e = await ready();
      if (o.appClipOnly !== false && !e.appClip) {
        result = { status: 'skipped', id: id, redirected: false, reason: e.available ? 'Not in the App Clip.' : e.reason };
      } else {
        var url = new URL(o.url || 'aurakit-devices.php', location.href);
        url.searchParams.set('id', id);
        var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, o.timeout || 5000) : null;
        try {
          var res = await fetch(url.href, { credentials: 'same-origin', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
          var data = null;
          try { data = await res.json(); } catch (err) { /* not JSON */ }
          if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || 'the server answered ' + res.status + '.');
          result = { status: !data.found ? 'unknown' : data.status === 'off' ? 'off' : 'on', id: id, redirected: false };
        } catch (err) {
          result = { status: 'error', id: id, redirected: false,
            reason: err && err.name === 'AbortError' ? 'the server did not answer.' : (err && err.message) || String(err) };
        } finally { if (timer) clearTimeout(timer); }
      }
    } catch (err) {
      result = { status: 'error', id: id, redirected: false, reason: (err && err.message) || String(err) };
    }
    var go = result.status === 'off' || (result.status === 'unknown' && o.unknown === 'redirect') ||
      (result.status === 'error' && o.onError === 'redirect');
    if (go && o.redirect) {
      var target = new URL(o.redirect, location.href);
      if (target.href.split('#')[0] !== location.href.split('#')[0]) {
        result.redirected = true;
        location.replace(target.href);
        return result;            // the page stays hidden while the browser leaves it
      }
      result.reason = 'redirect points to this page.';
    }
    if (result.status === 'error') console.warn('[AuraKit] checkDevice:', result.reason);
    show();
    return result;
  }

  // ------------------------------------------------------------------ Proximity
  var proxWatchers = new Set();
  var proximity = {
    near: false,
    /** fn({ near }) on each change. Resolves to { supported, near, stop() }. */
    watch: async function (fn) {
      var e = await ready();
      if (!e.available || (e.caps && e.caps.proximity === false)) return { supported: false, near: false, stop: function () {} };
      var off = bus.on('proximity', function (d) { proximity.near = !!(d && d.near); fn(d); });
      proxWatchers.add(off);
      var r;
      try { r = await call('proximity.start'); } catch (err) { off(); proxWatchers.delete(off); throw err; }
      proximity.near = !!(r && r.near);
      return {
        supported: !!(r && r.supported), near: proximity.near,
        stop: function () {
          if (!proxWatchers.has(off)) return;
          off(); proxWatchers.delete(off);
          if (!proxWatchers.size) quiet(call('proximity.stop'));
        },
      };
    },
  };

  // ------------------------------------------------------------------ Status bar, rotation, volume buttons
  // These need Aura 1.9 or later: older versions do not list them in their capabilities.
  async function requireCap(cap, what) {
    var e = await ready();
    if (!e.available) throw new Error('Aura is not available on this page.');
    if (!e.caps || !e.caps[cap]) throw new Error(what + ' needs a newer version of Aura (update Aura Browser or the App Clip).');
  }

  var statusBar = {
    /** Last known state (null until the first call). */
    hidden: null,
    transparent: null,
    _apply: function (s) { if (s) { statusBar.hidden = !!s.hidden; statusBar.transparent = !!s.transparent; } return s; },
    /** { hidden, transparent }: both optional. Resolves to { hidden, transparent, fullScreen }. */
    set: async function (options) {
      await requireCap('statusBar', 'AuraKit.statusBar');
      var o = options || {}, args = {};
      if (typeof o.hidden === 'boolean') args.hidden = o.hidden;
      if (typeof o.transparent === 'boolean') args.transparent = o.transparent;
      return statusBar._apply(await call('statusBar.set', args));
    },
    hide: function () { return statusBar.set({ hidden: true }); },
    /** options: { transparent } — true: the page runs under the bar; false: the bar has its own band. */
    show: function (options) { return statusBar.set(Object.assign({}, options, { hidden: false })); },
    toggle: async function () { var s = await statusBar.get(); return statusBar.set({ hidden: !s.hidden }); },
    get: async function () { await requireCap('statusBar', 'AuraKit.statusBar'); return statusBar._apply(await call('statusBar.get')); },
  };

  var orientation = {
    /** Locked orientation, or null. */
    locked: null,
    _apply: function (s) { if (s) orientation.locked = s.locked || null; return s; },
    /** 'portrait' | 'landscape' | 'landscapeLeft' | 'landscapeRight' | 'current' (default). Resolves to { orientation, locked }. */
    lock: async function (name) {
      await requireCap('orientationLock', 'AuraKit.orientation');
      return orientation._apply(await call('orientation.lock', name || 'current'));
    },
    unlock: async function () { await requireCap('orientationLock', 'AuraKit.orientation'); return orientation._apply(await call('orientation.unlock')); },
    get: async function () { await requireCap('orientationLock', 'AuraKit.orientation'); return orientation._apply(await call('orientation.get')); },
  };

  var systemGestures = {
    /** Last known deferred edges (null until the first call). */
    deferred: null,
    _apply: function (s) { if (s) systemGestures.deferred = s.deferred || []; return s; },
    /** edges: 'all' (default) or some of 'top', 'bottom', 'left', 'right'. Resolves to { deferred, default }. */
    defer: async function (edges) {
      await requireCap('systemGestures', 'AuraKit.systemGestures');
      return systemGestures._apply(await call('systemGestures.defer', edges === undefined ? 'all' : edges));
    },
    /** One swipe runs the iOS gesture again on every edge. */
    allow: async function () { await requireCap('systemGestures', 'AuraKit.systemGestures'); return systemGestures._apply(await call('systemGestures.allow')); },
    /** Back to the default: every edge in the App Clip, none in Aura Browser. */
    reset: async function () { await requireCap('systemGestures', 'AuraKit.systemGestures'); return systemGestures._apply(await call('systemGestures.reset')); },
    get: async function () { await requireCap('systemGestures', 'AuraKit.systemGestures'); return systemGestures._apply(await call('systemGestures.get')); },
  };

  var volumeWatchers = new Set();
  var volumeOptions = null;
  var volumeButtons = {
    /** fn({ button: 'up' | 'down', volume }) on each press. options: { keepVolume = true } — the volume
     * stays where it is and iOS shows no volume indicator. Resolves to { volume, stop() }. */
    watch: async function (fn, options) {
      await requireCap('volumeButtons', 'AuraKit.volumeButtons');
      var keepVolume = !(options && options.keepVolume === false);
      var off = bus.on('volumeButton', fn);
      volumeWatchers.add(off);
      var r = null;
      try {
        // the native side runs once for every watcher: restart it only for the first one or a new option
        if (volumeWatchers.size === 1 || volumeOptions !== keepVolume) r = await call('volumeButtons.start', { keepVolume: keepVolume });
        volumeOptions = keepVolume;
      } catch (err) { off(); volumeWatchers.delete(off); throw err; }
      return {
        volume: r ? r.volume : null,
        stop: function () {
          if (!volumeWatchers.has(off)) return;
          off(); volumeWatchers.delete(off);
          if (!volumeWatchers.size) { volumeOptions = null; quiet(call('volumeButtons.stop')); }
        },
      };
    },
    /** fn(detail) when volume up is pressed. Same options and result as watch(). */
    onUp: function (fn, options) { return volumeButtons.watch(function (d) { if (d && d.button === 'up') fn(d); }, options); },
    /** fn(detail) when volume down is pressed. */
    onDown: function (fn, options) { return volumeButtons.watch(function (d) { if (d && d.button === 'down') fn(d); }, options); },
  };

  // ------------------------------------------------------------------ EXPERIMENTAL: Liquid Glass buttons
  // Aura draws a native button (real Liquid Glass on iOS 26, a blur before) over an HTML element, which is
  // made transparent. AuraKit keeps the native button on the element: it sends the element's frame in CSS
  // pixels, in document coordinates (Aura scrolls the button with the page) or, for position: fixed / sticky
  // elements, in viewport coordinates (sent again when they move). A tap on the native button clicks the element.
  // Outside Aura (or in an iframe), the element only gets the CSS class "ak-glass" (see aurakit-ui.css).
  var glassButtons = new Map();          // id -> GlassButton
  var glassSeq = 0;
  var glassTracking = false;
  var glassFrame = 0;
  var glassResize = typeof ResizeObserver === 'function' ? new ResizeObserver(function () { glassSchedule(); }) : null;
  var glassNative = function () { return mode === 'native' && !!(env && env.available && env.caps && env.caps.glass); };

  function glassIsFixed(el) {
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      var position = getComputedStyle(n).position;
      if (position === 'fixed' || position === 'sticky') return true;
    }
    return false;
  }

  function glassFrameOf(el) {
    var fixed = glassIsFixed(el);
    var r = el.getBoundingClientRect();
    var style = getComputedStyle(el);
    var hidden = !el.isConnected || (r.width === 0 && r.height === 0) || style.display === 'none' || style.visibility === 'hidden';
    return {
      x: Math.round((r.left + (fixed ? 0 : window.scrollX)) * 10) / 10,
      y: Math.round((r.top + (fixed ? 0 : window.scrollY)) * 10) / 10,
      width: Math.round(r.width * 10) / 10,
      height: Math.round(r.height * 10) / 10,
      fixed: fixed,
      hidden: hidden,
    };
  }

  function glassSchedule() {
    if (glassFrame || !glassButtons.size) return;
    glassFrame = requestAnimationFrame(function () {
      glassFrame = 0;
      var items = [];
      glassButtons.forEach(function (b) { var f = b._frameIfChanged(); if (f) items.push(f); });
      if (items.length) quiet(call('glass.frames', items));
    });
  }

  function glassStartTracking() {
    if (glassTracking) return;
    glassTracking = true;
    var opts = { passive: true, capture: true };
    ['scroll', 'resize', 'orientationchange', 'transitionend', 'animationend', 'load'].forEach(function (name) { window.addEventListener(name, glassSchedule, opts); });
    if (window.visualViewport) { visualViewport.addEventListener('resize', glassSchedule); visualViewport.addEventListener('scroll', glassSchedule); }
    if (typeof MutationObserver === 'function') {
      new MutationObserver(glassSchedule).observe(document.documentElement, { attributes: true, childList: true, subtree: true, characterData: true });
    }
    if (glassResize && document.body) glassResize.observe(document.body);
    setInterval(glassSchedule, 1000);     // safety net: animations and anything not observed
  }

  function glassOptions(el, o) {
    var d = el.dataset || {};
    var style = d.auraGlass && d.auraGlass !== 'true' ? d.auraGlass : 'regular';
    var num = function (v) { return v == null || v === '' || isNaN(+v) ? null : +v; };
    return {
      title: o.title != null ? String(o.title) : (d.auraTitle != null ? d.auraTitle : (el.textContent || '').trim()),
      symbol: o.symbol || d.auraSymbol || null,
      style: o.style || style,
      tint: o.tint || d.auraTint || null,
      color: o.color || d.auraColor || null,
      fontSize: num(o.fontSize) || num(d.auraFontSize) || parseFloat(getComputedStyle(el).fontSize) || 17,
      cornerRadius: o.cornerRadius != null ? num(o.cornerRadius) : num(d.auraCornerRadius),
    };
  }

  class GlassButton extends Emitter {
    constructor(el, options) {
      super();
      this.id = 'g' + (++glassSeq);
      this.element = el;
      this.native = false;
      this._raw = Object.assign({}, options);
      this._key = '';
      this._opacity = null;
      this._padding = null;
      this._onClick = () => this.emit('tap');
      el.addEventListener('click', this._onClick);
    }
    get options() { return glassOptions(this.element, this._raw); }
    async _start() {
      glassButtons.set(this.id, this);
      if (!glassNative()) { this.element.classList.add('ak-glass'); return this; }
      var frame = glassFrameOf(this.element);
      this._key = JSON.stringify(frame);
      await call('glass.set', Object.assign({ id: this.id }, this.options, frame));
      this.native = true;
      this._opacity = this.element.style.opacity;
      this.element.style.opacity = '0';
      this._makeRoom();
      if (glassResize) glassResize.observe(this.element);
      glassStartTracking();
      return this;
    }
    /** Changes the look: { title, symbol, style, tint, color, fontSize, cornerRadius }. */
    async update(options) {
      Object.assign(this._raw, options);
      if (!this.native) return this;
      this._makeRoom();
      var frame = glassFrameOf(this.element);
      this._key = JSON.stringify(frame);
      await call('glass.set', Object.assign({ id: this.id }, this.options, frame));
      return this;
    }
    /** Removes the native button and shows the HTML element again. */
    async remove() {
      if (!glassButtons.has(this.id)) return;
      glassButtons.delete(this.id);
      this.element.removeEventListener('click', this._onClick);
      this.element.classList.remove('ak-glass');
      if (glassResize) glassResize.unobserve(this.element);
      if (this.native) {
        this.native = false;
        this.element.style.opacity = this._opacity || '';
        if (this._padding !== null) { this.element.style.paddingLeft = this._padding; this._padding = null; }
        await quiet(call('glass.remove', this.id));
      }
    }
    // The native button shows the symbol next to the title: widen the element so the title still fits.
    _makeRoom() {
      var o = this.options, el = this.element;
      var needs = !!(o.symbol && o.title);
      if (needs && this._padding === null) {
        this._padding = el.style.paddingLeft;
        el.style.paddingLeft = 'calc(' + getComputedStyle(el).paddingLeft + ' + ' + Math.round(o.fontSize * 1.5) + 'px)';
      } else if (!needs && this._padding !== null) {
        el.style.paddingLeft = this._padding;
        this._padding = null;
      }
    }
    _frameIfChanged() {
      if (!this.native) return null;
      var frame = glassFrameOf(this.element);
      var key = JSON.stringify(frame);
      if (key === this._key) return null;
      this._key = key;
      return Object.assign({ id: this.id }, frame);
    }
    _tapped() {
      if (this._raw.click === false) this.emit('tap'); else this.element.click();
    }
  }

  bus.on('glass.tap', function (d) { var b = d && glassButtons.get(d.id); if (b) b._tapped(); });

  var glassWarned = false;
  var glass = {
    /** true when Aura draws the buttons (false: CSS fallback). */
    get native() { return glassNative(); },
    /** true when the buttons are real Liquid Glass (iOS 26 or later). */
    get liquid() { return glassNative() && !!env.caps.liquidGlass; },
    /** Puts a native glass button over an element. options: { title, symbol, style: 'regular' | 'prominent' |
     * 'clear' | 'prominentClear', tint, color, fontSize, cornerRadius, click (false: no element.click()) }.
     * Resolves to a GlassButton (events: tap). */
    attach: async function (el, options) {
      if (typeof el === 'string') el = document.querySelector(el);
      if (!el) throw new Error('AuraKit.experimental.glass.attach(): element not found.');
      if (!glassWarned) { glassWarned = true; console.info('[AuraKit] glass buttons are experimental.'); }
      await ready();
      var existing = null;
      glassButtons.forEach(function (b) { if (b.element === el) existing = b; });
      if (existing) return existing.update(options || {});
      return new GlassButton(el, options || {})._start();
    },
    /** attach() for every element matching the selector (default [data-aura-glass]). */
    attachAll: function (selector, root) {
      var list = Array.from((root || document).querySelectorAll(selector || '[data-aura-glass]'));
      return Promise.all(list.map(function (el) { return glass.attach(el); }));
    },
    /** Every attached button. */
    buttons: function () { return Array.from(glassButtons.values()); },
    /** Removes them all. */
    clear: function () { return Promise.all(glass.buttons().map(function (b) { return b.remove(); })); },
    /** Sends every frame again (after moving elements in a way AuraKit cannot see). */
    refresh: function () { glassButtons.forEach(function (b) { b._key = ''; }); glassSchedule(); },
    Button: GlassButton,
  };
  // <button data-aura-glass> … are attached by themselves.
  (function autoGlass() {
    var go = function () { if (document.querySelector('[data-aura-glass]')) glass.attachAll().catch(function (e) { console.warn('[AuraKit] glass:', e.message); }); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else setTimeout(go, 0);
  })();

  // ------------------------------------------------------------------ Keyboard
  // Main frame only: the bar above the keyboard and the keyboard height belong to the web view.
  // Outside Aura, watch() and stick() fall back to visualViewport and the rest does nothing.
  var kbWatchers = new Set();
  var kbHandlers = {};
  var kbFallback = null;
  var kbNative = function (e) { return !!(e && e.available && mode === 'native' && e.caps && e.caps.keyboard); };
  var kbCSS = function (s) {
    var r = document.documentElement;
    r.style.setProperty('--aura-keyboard-height', (s.height || 0) + 'px');
    r.style.setProperty('--aura-keyboard-duration', (s.duration || 0.25) + 's');
    r.classList.toggle('aura-keyboard-visible', !!s.visible);
  };
  var kbApply = function (s) {
    s = s || {};
    keyboard.visible = !!s.visible;
    keyboard.height = s.height || 0;
    keyboard.accessoryHeight = s.accessoryHeight || 0;
  };
  bus.on('keyboard.change', kbApply);
  bus.on('keyboard.toolbar.tap', function (d) {
    var fn = d && kbHandlers[d.id];
    if (fn) { try { fn(d); } catch (err) { console.error('[AuraKit]', err); } }
  });

  function kbFallbackStart() {
    var vv = window.visualViewport;
    if (!vv || kbFallback) return;
    kbFallback = function () {
      var h = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      if (h < 80) h = 0;                                   // browser bars, not a keyboard
      if (h === keyboard.height) return;
      var was = keyboard.visible;
      var s = { visible: h > 0, height: h, accessoryHeight: 0, duration: 0.25 };
      kbCSS(s);
      if (s.visible !== was) bus.emit(s.visible ? 'keyboard.show' : 'keyboard.hide', s);
      bus.emit('keyboard.change', s);
    };
    vv.addEventListener('resize', kbFallback);
    vv.addEventListener('scroll', kbFallback);
    kbCSS({ visible: false, height: 0 });
    kbFallback();
  }
  function kbFallbackStop() {
    var vv = window.visualViewport;
    if (!vv || !kbFallback) return;
    vv.removeEventListener('resize', kbFallback);
    vv.removeEventListener('scroll', kbFallback);
    kbFallback = null;
  }
  function kbSet(o) {
    return ready().then(function (e) { return kbNative(e) ? call('keyboard.set', o) : null; });
  }
  var FORMAT_ITEMS = {
    bold: { symbol: 'bold' }, italic: { symbol: 'italic' }, underline: { symbol: 'underline' },
    strikeThrough: { symbol: 'strikethrough' }, insertUnorderedList: { symbol: 'list.bullet' },
    insertOrderedList: { symbol: 'list.number' }, link: { symbol: 'link' },
  };

  var keyboard = {
    visible: false,
    height: 0,
    accessoryHeight: 0,
    /** true when Aura can change the bar above the keyboard (known after AuraKit.ready()). */
    get supported() { return kbNative(env); },
    /** fn({ visible, height, accessoryHeight, duration }) on each change. Resolves to { native, visible, height, stop() }.
     *  While watched, --aura-keyboard-height, --aura-keyboard-duration and html.aura-keyboard-visible are kept up to date. */
    watch: async function (fn) {
      var e = await ready();
      var off = typeof fn === 'function' ? bus.on('keyboard.change', fn) : function () {};
      kbWatchers.add(off);
      var native = kbNative(e);
      if (native) {
        try { kbApply(await call('keyboard.watch')); } catch (err) { off(); kbWatchers.delete(off); throw err; }
      } else {
        kbFallbackStart();
      }
      return {
        native: native, visible: keyboard.visible, height: keyboard.height,
        stop: function () {
          if (!kbWatchers.has(off)) return;
          off(); kbWatchers.delete(off);
          if (kbWatchers.size) return;
          if (native) quiet(call('keyboard.unwatch')); else kbFallbackStop();
        },
      };
    },
    /** 'show', 'hide' or 'change' (call watch() first). Returns off(). */
    on: function (name, fn) { return bus.on('keyboard.' + name, fn); },
    /** Closes the keyboard. */
    hide: async function () {
      var el = document.activeElement;
      if (el && el !== document.body && typeof el.blur === 'function') el.blur();
      var e = await ready();
      if (kbNative(e)) await call('keyboard.hide');
    },
    /** Native buttons above the keyboard. Items: { id, symbol, title, selected, enabled, tint, label, action: 'hide', onTap }
     *  or { type: 'space' } / { type: 'fixedSpace', width }. Options: { items, style: 'glass' | 'bar', tint }.
     *  Resolves to { native, update(id, changes), remove() }. */
    toolbar: async function (options) {
      var o = Array.isArray(options) ? { items: options } : Object.assign({}, options);
      kbHandlers = {};
      o.items = (o.items || []).map(function (item) {
        var copy = Object.assign({}, item);
        if (typeof copy.onTap === 'function' && copy.id != null) kbHandlers[String(copy.id)] = copy.onTap;
        delete copy.onTap;
        return copy;
      });
      if (o.onTap) delete o.onTap;
      var e = await ready();
      var native = kbNative(e);
      if (native) await call('keyboard.toolbar', o);
      return {
        native: native,
        update: function (id, changes) { return native ? call('keyboard.update', String(id), changes || {}) : Promise.resolve(); },
        remove: function () { kbHandlers = {}; return kbSet({ accessory: 'default' }); },
      };
    },
    /** One button: AuraKit.keyboard.update('bold', { selected: true }). */
    update: function (id, changes) {
      return ready().then(function (e) { return kbNative(e) ? call('keyboard.update', String(id), changes || {}) : null; });
    },
    /** No bar above the keyboard. */
    none: function () { return kbSet({ accessory: 'none' }); },
    /** WebKit's bar back (⌃ ⌄ Done). */
    restore: function () { kbHandlers = {}; return kbSet({ accessory: 'default' }); },
    /** 'none', 'onDrag' (closes when the page scrolls) or 'interactive' (drag the page down to pull the keyboard away). */
    dismissOnScroll: function (mode) { return kbSet({ dismissMode: mode === true ? 'interactive' : mode === false ? 'none' : String(mode || 'interactive') }); },
    /** Raw settings: { accessory: 'default' | 'none' | 'toolbar', dismissMode }. */
    set: kbSet,
    /** Gives one field (or every field inside an element) its own bar while it has the focus:
     *  bar = toolbar options, 'none' or 'default'. Returns unbind(). */
    bind: function (target, bar) {
      var el = typeof target === 'string' ? document.querySelector(target) : target;
      if (!el) throw new Error('AuraKit.keyboard.bind: element not found.');
      var focusIn = function () {
        if (bar === 'none') quiet(keyboard.none());
        else if (bar === 'default' || !bar) quiet(keyboard.restore());
        else quiet(keyboard.toolbar(typeof bar === 'function' ? bar() : bar));
      };
      var focusOut = function (ev) {
        if (ev.relatedTarget && el.contains(ev.relatedTarget)) return;
        if (bar !== 'default') quiet(keyboard.restore());
      };
      el.addEventListener('focusin', focusIn);
      el.addEventListener('focusout', focusOut);
      if (el.contains(document.activeElement)) focusIn();
      return function () { el.removeEventListener('focusin', focusIn); el.removeEventListener('focusout', focusOut); };
    },
    /** Text formatting bar for a contenteditable element: bold, italic… kept in sync with the selection.
     *  Options: { items: ['bold', 'italic', 'underline', 'strikeThrough', 'insertUnorderedList', 'insertOrderedList', 'link'],
     *  style, tint, done: true, extra: [more items, before the space] }. Returns unbind(). */
    formatting: function (target, options) {
      var o = options || {};
      var el = typeof target === 'string' ? document.querySelector(target) : target;
      if (!el) throw new Error('AuraKit.keyboard.formatting: element not found.');
      var names = o.items || ['bold', 'italic', 'underline', 'strikeThrough', 'insertUnorderedList', 'link'];
      var toggles = names.filter(function (n) { return n !== 'link' && FORMAT_ITEMS[n]; });
      var sync = function () {
        if (!el.contains(document.activeElement) && document.activeElement !== el) return;
        toggles.forEach(function (n) {
          var on = false;
          try { on = document.queryCommandState(n); } catch (err) {}
          quiet(keyboard.update(n, { selected: on }));
        });
      };
      var items = names.filter(function (n) { return FORMAT_ITEMS[n]; }).map(function (n) {
        return Object.assign({ id: n, onTap: function () {
          if (n === 'link') {
            var url = window.prompt('URL', 'https://');
            if (url) document.execCommand('createLink', false, url);
          } else {
            document.execCommand(n);
          }
          sync();
        } }, FORMAT_ITEMS[n]);
      }).concat(o.extra || []);
      if (o.done !== false) {
        items.push({ type: 'space' });
        items.push({ id: 'done', symbol: 'keyboard.chevron.compact.down', action: 'hide', label: 'Done' });
      }
      var unbind = keyboard.bind(el, function () { return { items: items, style: o.style || 'glass', tint: o.tint }; });
      var onFocus = function () { setTimeout(sync, 50); };
      document.addEventListener('selectionchange', sync);
      el.addEventListener('focusin', onFocus);
      return function () { unbind(); document.removeEventListener('selectionchange', sync); el.removeEventListener('focusin', onFocus); };
    },
    /** Keeps a fixed element (input bar, buttons) right above the keyboard, like Messages. Returns stop(). */
    stick: function (target, options) {
      var o = options || {};
      var el = typeof target === 'string' ? document.querySelector(target) : target;
      if (!el) throw new Error('AuraKit.keyboard.stick: element not found.');
      var offset = o.offset || 0;
      el.style.position = 'fixed';
      el.style.bottom = 'calc(var(--aura-keyboard-height, 0px) + ' + offset + 'px)';
      el.style.transition = 'bottom var(--aura-keyboard-duration, .25s) cubic-bezier(.25, 1, .5, 1)';
      var watcher = null, stopped = false;
      keyboard.watch().then(function (w) { if (stopped) w.stop(); else watcher = w; });
      var unbind = o.hideBar === false ? null : keyboard.bind(el, 'none');
      return function () { stopped = true; if (watcher) watcher.stop(); if (unbind) unbind(); };
    },
  };

  // ------------------------------------------------------------------ Camera / torch
  var camera = {
    stream: null,
    facing: null,
    video: null,
    /** Opens the camera. options: { facing: 'environment' | 'user', audio, video: <video> element to show it in }. */
    open: async function (options) {
      var o = options || {};
      var facing = o.facing || 'environment';
      if (camera.stream && camera.facing === facing && !o.audio) { if (o.video) camera.attach(o.video); return camera.stream; }
      camera.close();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Camera not available on this page.');
      camera.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing } }, audio: !!o.audio });
      camera.facing = facing;
      if (o.video) camera.attach(o.video);
      return camera.stream;
    },
    attach: function (video) {
      camera.video = video;
      video.setAttribute('playsinline', '');
      video.muted = true;
      video.srcObject = camera.stream;
      quiet(video.play());
    },
    track: function () { return camera.stream ? camera.stream.getVideoTracks()[0] : null; },
    /** true if the torch can be used: Aura's native torch, or the open camera's. */
    hasTorch: function () {
      if (env && env.available && env.caps && env.caps.torch) return true;
      var t = camera.track();
      var c = t && t.getCapabilities ? t.getCapabilities() : null;
      return !!(c && c.torch);
    },
    /**
     * Torch on/off. Resolves to the reported torch state.
     * In Aura, with no back camera open on the page, the torch is driven natively (no camera, no permission prompt);
     * otherwise through the camera's `torch` constraint (opens the back camera if needed).
     * camera.torch.level(0..1) sets the power (Aura only, see below).
     */
    torch: null,
    /** JPEG data URL of the current frame. options: { maxSize: 240, quality: 0.7, type: 'image/jpeg' }. */
    snapshot: async function (options) {
      var o = Object.assign({ maxSize: 240, quality: 0.7, type: 'image/jpeg' }, options);
      if (!camera.stream) await camera.open();
      var video = camera.video;
      if (!video) { video = document.createElement('video'); camera.attach(video); }
      if (!video.videoWidth) await new Promise(function (r) { video.addEventListener('loadeddata', r, { once: true }); setTimeout(r, 1500); });
      var w = video.videoWidth || 320, h = video.videoHeight || 240;
      var scale = Math.min(1, o.maxSize / Math.max(w, h));
      var canvas = document.createElement('canvas');
      canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale);
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL(o.type, o.quality);
    },
    close: function () {
      if (camera.stream) camera.stream.getTracks().forEach(function (t) { t.stop(); });
      if (camera.video) camera.video.srcObject = null;
      camera.stream = null; camera.facing = null;
    },
  };

  // ------------------------------------------------------------------ Contact card
  // In Aura the native contact sheet opens ("Create New Contact" / "Add to Existing Contact"; Quick Look in the
  // App Clip, where Apple does not allow the Contacts framework). Elsewhere the card is handed over as a .vcf
  // file: Safari on iPhone shows the same card, a computer downloads it.
  var vcardEscape = function (v) { return String(v).replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1'); };
  var vcardList = function (v) { return Array.isArray(v) ? v.filter(function (x) { return x != null && x !== ''; }) : v == null || v === '' ? [] : [v]; };
  var contact = {
    /** vCard 3.0 text of a card: { firstName, lastName, fullName, org, title, phone, email, url, address, note, photo }.
     *  phone, email and url may be arrays; photo is a JPEG data URL (or its base64). A vCard string is returned as is. */
    vcard: function (card) {
      if (typeof card === 'string') {
        if (!/^\s*BEGIN:VCARD/i.test(card)) throw new Error('AuraKit.contact: this string is not a vCard (it must start with BEGIN:VCARD).');
        return card.trim();
      }
      var c = card || {};
      var first = c.firstName || '', last = c.lastName || '';
      var full = c.fullName || [first, last].filter(Boolean).join(' ') || c.org || '';
      if (!full) throw new Error('AuraKit.contact: the card needs a name (firstName, lastName, fullName or org).');
      var lines = ['BEGIN:VCARD', 'VERSION:3.0', 'N:' + vcardEscape(last) + ';' + vcardEscape(first) + ';;;', 'FN:' + vcardEscape(full)];
      if (c.org) lines.push('ORG:' + vcardEscape(c.org));
      if (c.title) lines.push('TITLE:' + vcardEscape(c.title));
      vcardList(c.phone).forEach(function (p) { lines.push('TEL;TYPE=CELL:' + vcardEscape(p)); });
      vcardList(c.email).forEach(function (m) { lines.push('EMAIL;TYPE=INTERNET:' + vcardEscape(m)); });
      vcardList(c.url).forEach(function (u) { lines.push('URL:' + vcardEscape(u)); });
      if (c.address) lines.push('ADR;TYPE=WORK:;;' + vcardEscape(c.address) + ';;;;');
      if (c.note) lines.push('NOTE:' + vcardEscape(c.note));
      if (c.photo) lines.push('PHOTO;ENCODING=b;TYPE=JPEG:' + String(c.photo).replace(/^data:[^,]*,/, ''));
      lines.push('END:VCARD');
      return lines.join('\r\n');
    },
    /** data:text/vcard link for <a href>: Aura opens the contact card from it on any page, without the bridge. */
    href: function (card) { return 'data:text/vcard;charset=utf-8,' + encodeURIComponent(contact.vcard(card)); },
    /** Shows the contact card so the visitor can save it. Resolves to { native: true } in Aura, { native: false }
     *  when the card was handed over as a .vcf file instead. Call it from a tap. */
    add: async function (card) {
      var text = contact.vcard(card);
      var e = await ready();
      if (e.available) {
        await requireCap('contacts', 'AuraKit.contact');
        await call('contact.add', text);
        return { native: true };
      }
      contact.download(text);
      return { native: false };
    },
    /** Downloads the card as a .vcf file (name taken from the card unless given). */
    download: function (card, fileName) {
      var text = contact.vcard(card);
      if (!fileName) {
        var fn = /^FN:(.*)$/im.exec(text);
        fileName = ((fn && fn[1].replace(/\\(.)/g, '$1')) || 'contact').replace(/[\\/:*?"<>|\s]+/g, ' ').trim() + '.vcf';
      }
      var url = URL.createObjectURL(new Blob([text + '\r\n'], { type: 'text/vcard' }));
      var a = document.createElement('a');
      a.href = url; a.download = fileName; a.style.display = 'none';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
    },
    /** True when Aura can show the native contact card (after AuraKit.ready()). */
    get supported() { return !!(env && env.available && env.caps && env.caps.contacts); },
  };

  var webTorchTrack = function () { return camera.stream && camera.facing === 'environment' ? camera.track() : null; };
  var nativeTorch = function () { return ready().then(function (e) { return !!(e.available && e.caps && e.caps.torch); }); };
  var clampLevel = function (v) { v = Number(v); return isFinite(v) ? Math.min(1, Math.max(0, v)) : 1; };

  camera.torch = async function (on) {
    if (on === undefined) on = true;
    var native = await nativeTorch();
    var track = webTorchTrack();
    if (native && (!track || !on)) {
      // Turning off: also clear the camera's torch if the page lit it that way.
      if (!on && track) await track.applyConstraints({ advanced: [{ torch: false }] }).catch(function () {});
      var s = await call('torch.set', on ? 1 : 0);
      return !!s.on;
    }
    if (!track) {
      if (!on) return false;
      await camera.open({ facing: 'environment' });
      track = camera.track();
    }
    await track.applyConstraints({ advanced: [{ torch: !!on }] });
    var st = track.getSettings ? track.getSettings() : {};
    return st.torch === undefined ? !!on : !!st.torch;
  };

  /**
   * Torch power, from 0 (off) to 1 (strongest available). Resolves to the level applied (0 when off).
   * Without an argument, resolves to the current level.
   * In Aura it is set natively; iOS may cap it when the iPhone is hot. Elsewhere the web only knows on/off:
   * any level above 0 turns the torch fully on.
   */
  camera.torch.level = async function (value) {
    if (await nativeTorch()) {
      var s = value === undefined ? await call('torch.get') : await call('torch.set', clampLevel(value));
      return s.on ? Number(s.level) || 0 : 0;
    }
    if (value === undefined) {
      var track = webTorchTrack();
      var st = track && track.getSettings ? track.getSettings() : {};
      return st.torch ? 1 : 0;
    }
    return (await camera.torch(clampLevel(value) > 0)) ? 1 : 0;
  };

  // ------------------------------------------------------------------ Share
  var EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic',
    'application/pdf': 'pdf', 'text/plain': 'txt', 'image/svg+xml': 'svg', 'video/mp4': 'mp4' };
  var fileName = function (type, i, name) { return name || ('image-' + (i + 1) + '.' + (EXT[type] || 'bin')); };

  // Anything image-like or file-like → Blob: data URL, URL, Blob / File, <canvas>, <img>, { data, type, name }.
  async function toBlob(item) {
    if (item instanceof Blob) return item;
    if (typeof HTMLCanvasElement !== 'undefined' && item instanceof HTMLCanvasElement) {
      return new Promise(function (resolve, reject) {
        item.toBlob(function (b) { if (b) resolve(b); else reject(new Error('The canvas could not be exported.')); }, 'image/png');
      });
    }
    if (typeof HTMLImageElement !== 'undefined' && item instanceof HTMLImageElement) item = item.currentSrc || item.src;
    if (item && typeof item === 'object' && 'data' in item) {
      var b = await toBlob(item.data);
      return item.type && b.type !== item.type ? new Blob([b], { type: item.type }) : b;
    }
    if (typeof item === 'string') {
      var res = await fetch(item);           // data: URLs too
      if (!res.ok) throw new Error('Could not load ' + item.slice(0, 80) + ' (' + res.status + ').');
      return res.blob();
    }
    throw new TypeError('AuraKit.share: unsupported file (use a data URL, URL, Blob, canvas or img).');
  }
  function blobBase64(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result).replace(/^data:[^,]*,/, '')); };
      r.onerror = function () { reject(r.error || new Error('The file could not be read.')); };
      r.readAsDataURL(blob);
    });
  }

  /**
   * Opens the iOS share sheet. options: { text, url, title, image, images, files }
   * (image / images / files: data URL, URL, Blob / File, <canvas>, <img> or { data, type, name }).
   * Resolves to { completed, activity, savedToPhotos, native }: activity is the iOS activity chosen
   * ('com.apple.UIKit.activity.SaveToCameraRoll' for Save Image), or null.
   * In Aura images are passed as images, so the sheet offers Save Image (Photos). In the App Clip, Apple may not
   * offer it. Outside Aura, uses the Web Share API (activity is then always null).
   */
  async function share(options) {
    var o = options || {};
    var items = [].concat(o.image || [], o.images || [], o.files || []);
    var names = items.map(function (it) { return it && it.name ? String(it.name) : null; });
    var blobs = await Promise.all(items.map(toBlob));
    var e = await ready();
    if (e.available && e.caps && e.caps.share) {
      var files = await Promise.all(blobs.map(async function (b, i) {
        return { data: await blobBase64(b), type: b.type || '', name: fileName(b.type, i, names[i]) };
      }));
      var r = await call('share', { text: o.text == null ? null : String(o.text), url: o.url == null ? null : String(o.url), files: files });
      return Object.assign({ completed: false, activity: null, savedToPhotos: false }, r, { native: true });
    }
    if (!navigator.share) throw new Error('Sharing is not available on this page.');
    var data = {};
    if (o.title) data.title = String(o.title);
    if (o.text) data.text = String(o.text);
    if (o.url) data.url = String(o.url);
    if (blobs.length) {
      data.files = blobs.map(function (b, i) { return new File([b], fileName(b.type, i, names[i]), { type: b.type }); });
      if (navigator.canShare && !navigator.canShare({ files: data.files })) throw new Error('This browser cannot share these files.');
    }
    try {
      await navigator.share(data);
      return { completed: true, activity: null, savedToPhotos: false, native: false };
    } catch (err) {
      if (err && err.name === 'AbortError') return { completed: false, activity: null, savedToPhotos: false, native: false };
      throw err;
    }
  }

  /**
   * Saves an image (or a video) straight to Photos, with no share sheet. item: data URL, URL, Blob / File,
   * <canvas>, <img> or { data, type, name }. options: { name, fallback = true }.
   * Aura Browser saves it at once (iOS asks once for permission to add photos). Where that is not offered
   * (App Clip, older Aura, plain browser), it opens the share sheet instead, unless fallback is false.
   * Resolves to { saved, method: 'photos' | 'share', id }: saved is false if the share sheet was closed
   * without Save Image (outside Aura, saved stays false: the Web Share API does not say what was chosen).
   */
  async function savePhoto(item, options) {
    var o = options || {};
    var name = o.name || (item && item.name ? String(item.name) : null);
    var blob = await toBlob(item);
    var e = await ready();
    if (e.available && e.caps && e.caps.savePhoto) {
      var r = await call('photos.save', { data: await blobBase64(blob), type: blob.type || '', name: fileName(blob.type, 0, name) });
      return { saved: !!(r && r.saved), method: 'photos', id: (r && r.id) || null };
    }
    if (o.fallback === false) throw new Error('Saving to Photos is not available here' + (e.appClip ? ' (App Clip).' : '.'));
    var s = await share({ files: [{ data: blob, type: blob.type, name: fileName(blob.type, 0, name) }] });
    return { saved: !!s.savedToPhotos, method: 'share', id: null };
  }

  // ------------------------------------------------------------------ Screen awake
  // Screen Wake Lock API, nothing native: iOS drops the lock whenever the page leaves the screen,
  // so it is asked for again when the page comes back, and at the next tap if a request was refused.
  var awake = { wanted: false, lock: null, listening: false };

  function awakeState() {
    return { active: !!(awake.lock && !awake.lock.released), wanted: awake.wanted, supported: !!(navigator.wakeLock && navigator.wakeLock.request) };
  }

  async function requestAwake() {
    if (!awake.wanted || (awake.lock && !awake.lock.released) || document.visibilityState !== 'visible') return;
    try {
      var lock = await navigator.wakeLock.request('screen');
      if (!awake.wanted) { quiet(lock.release()); return; }
      awake.lock = lock;
    } catch (err) {
      awake.lock = null;   // usually: no tap yet, or a frame without allow="screen-wake-lock"; the next tap retries
    }
  }

  function onAwakeEvent() { requestAwake(); }

  /**
   * Keeps the screen on while the page is on screen. keepScreenAwake(false) lets it sleep again.
   * Resolves to { active, wanted, supported }. If active is false, call it again from a tap.
   */
  async function keepScreenAwake(on) {
    awake.wanted = on !== false;
    var supported = !!(navigator.wakeLock && navigator.wakeLock.request);
    if (!awake.wanted) {
      var lock = awake.lock;
      awake.lock = null;
      if (lock && !lock.released) await quiet(lock.release());
      return awakeState();
    }
    if (!supported) return awakeState();
    if (!awake.listening) {
      awake.listening = true;
      document.addEventListener('visibilitychange', onAwakeEvent);
      document.addEventListener('pointerdown', onAwakeEvent, true);
    }
    await requestAwake();
    return awakeState();
  }

  // ------------------------------------------------------------------ Bluetooth LE
  // '0000180d-0000-1000-8000-00805f9b34fb', '180d' and '180D' all become '180D'.
  function shortUUID(u) {
    var s = String(u || '').toUpperCase();
    var m = /^0000([0-9A-F]{4})-0000-1000-8000-00805F9B34FB$/.exec(s);
    return m ? m[1] : s;
  }
  var decoder = new TextDecoder();
  function toBytes(v) {
    if (v instanceof DataView) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    if (Array.isArray(v)) return Uint8Array.from(v);
    return new TextEncoder().encode(String(v == null ? '' : v));
  }

  class BleDevice extends Emitter {
    constructor(info, options) {
      super();
      this.id = info.id;
      this.name = info.name || null;
      this.services = info.services || [];
      this.connected = true;
      this.options = Object.assign({ autoReconnect: false, timeout: 10, reconnectDelay: 1500 }, options);
      this._subs = new Map();          // 'SERVICE/CHAR' -> Set(fn)
      this._manual = false;
      this._offNotif = bus.on('bluetooth.notification', (d) => {
        if (!d || d.id !== this.id) return;
        const set = this._subs.get(shortUUID(d.service) + '/' + shortUUID(d.characteristic));
        if (set) set.forEach((fn) => { try { fn(d.value, d); } catch (e) { console.error(e); } });
        this.emit('notification', d);
      });
      this._offDisc = bus.on('bluetooth.disconnected', (d) => { if (d && d.id === this.id) this._dropped(); });
    }
    read(service, characteristic) { return call('bluetooth.read', this.id, service, characteristic); }
    async readText(service, characteristic) { return decoder.decode(toBytes(await this.read(service, characteristic))); }
    /** data: string, bytes, ArrayBuffer or typed array. options: { withoutResponse, chunkSize, delay (ms between chunks) }. */
    async write(service, characteristic, data, options) {
      const o = options || {};
      if (!o.chunkSize) return call('bluetooth.write', this.id, service, characteristic, data, { withoutResponse: !!o.withoutResponse });
      const bytes = toBytes(data);
      for (let i = 0; i < bytes.length; i += o.chunkSize) {
        await call('bluetooth.write', this.id, service, characteristic, Array.from(bytes.slice(i, i + o.chunkSize)), { withoutResponse: !!o.withoutResponse });
        if (o.delay && i + o.chunkSize < bytes.length) await sleep(o.delay);
      }
    }
    /** fn(DataView, detail) for each value. Resolves to a function that stops it. */
    async notify(service, characteristic, fn) {
      const key = shortUUID(service) + '/' + shortUUID(characteristic);
      const first = !this._subs.has(key);
      if (first) this._subs.set(key, new Set());
      this._subs.get(key).add(fn);
      if (first) await call('bluetooth.startNotifications', this.id, service, characteristic);
      return async () => {
        const set = this._subs.get(key);
        if (!set) return;
        set.delete(fn);
        if (!set.size) { this._subs.delete(key); if (this.connected) await quiet(call('bluetooth.stopNotifications', this.id, service, characteristic)); }
      };
    }
    async disconnect() {
      this._manual = true;
      this._offNotif(); this._offDisc();
      this.connected = false;
      await quiet(call('bluetooth.disconnect', this.id));
      this.emit('disconnect', { manual: true });
    }
    async _dropped() {
      if (!this.connected) return;
      this.connected = false;
      this.emit('disconnect', { manual: false });
      if (!this.options.autoReconnect || this._manual) return;
      this.emit('reconnecting');
      while (!this._manual) {
        try {
          const info = await call('bluetooth.connect', this.id, { timeout: this.options.timeout });
          this.services = info.services || this.services;
          this.connected = true;
          for (const key of this._subs.keys()) { const [s, c] = key.split('/'); await quiet(call('bluetooth.startNotifications', this.id, s, c)); }
          this.emit('reconnect');
          return;
        } catch (e) { await sleep(this.options.reconnectDelay); }
      }
    }
  }

  var ble = {
    state: function () { return call('bluetooth.state'); },
    /** First matching device: { id, name, rssi }. filter: { services, name, namePrefix, timeout }. */
    find: function (filter) { return call('bluetooth.requestDevice', filter || {}); },
    /** Continuous scan; onDevice({ id, name, rssi }). Resolves to an async stop() function. */
    scan: async function (filter, onDevice) {
      var seen = new Map();
      var off = bus.on('bluetooth.discovered', function (d) { seen.set(d.id, d); if (onDevice) onDevice(d, seen); });
      try { await call('bluetooth.scan', filter || {}); } catch (e) { off(); throw e; }
      return async function stop() { off(); await quiet(call('bluetooth.stopScan')); return [...seen.values()]; };
    },
    /** Finds (unless given a device or an id) and connects. Resolves to a BleDevice.
     * target: { services, name, namePrefix, timeout } | { id } | 'device-id'. options: { autoReconnect, timeout }. */
    connect: async function (target, options) {
      var o = options || {};
      var id = typeof target === 'string' ? target : target && target.id;
      var found = null;
      if (!id) { found = await ble.find(target); id = found.id; }
      var info = await call('bluetooth.connect', id, { timeout: o.timeout || (target && target.timeout) || 10 });
      if (!info.name && found) info.name = found.name;
      return new BleDevice(info, o);
    },
    text: function (value) { return decoder.decode(toBytes(value)); },
    bytes: toBytes,
    hex: function (value) { return Array.from(toBytes(value)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join(' '); },
    shortUUID: shortUUID,
    Device: BleDevice,
  };

  // ------------------------------------------------------------------ Link between two iPhones
  var CHUNK_LIMIT = 60000;   // bytes of JSON; Aura.peer accepts 64 KB per message
  var CHUNK_SIZE = 16000;    // characters per chunk (at most 48 KB in UTF-8)
  var encoder = new TextEncoder();
  var mainLink = null;

  // One Link per page. In the main frame it drives Aura.peer; in an iframe it goes through the parent page's link.
  class Link extends Emitter {
    constructor(options) {
      super();
      var o = Object.assign({ room: undefined, role: 'auto', name: undefined, joinTimeout: 15, retryDelay: 3000,
        autoStart: true, urlParams: true, rememberRoom: true, debug: false }, options);
      this.options = o;
      this.id = uid();
      var room = o.room;
      if (o.urlParams && params.get('room')) room = params.get('room');
      if (room === undefined && o.rememberRoom) { try { room = localStorage.getItem('aurakit.room') || undefined; } catch (e) { /* ignore */ } }
      this.room = room ? String(room).toLowerCase() : undefined;
      var role = o.urlParams && params.get('role') ? params.get('role') : o.role;
      this.wantedRole = role === 'join' ? 'guest' : role;
      this.role = null;            // 'host' | 'guest' once started
      this.name = o.name;
      this.status = 'idle';        // idle | starting | waiting | searching | connected | error | stopped | unavailable
      this.error = null;
      this.peers = new Map();      // id -> name
      this.logs = [];
      this.transport = null;       // 'native' | 'frame'
      this._types = new Map();
      this._answers = new Map();
      this._pending = new Map();
      this._chunks = new Map();
      this._shared = new Map();
      this._stateCache = new Map();
      this._gen = 0;
      this._joining = false;
      this._started = false;
      this._offs = [];
      if (o.autoStart) this.start();
    }

    get connected() { return this.peers.size > 0; }
    get isHost() { return this.role === 'host'; }
    get isGuest() { return this.role === 'guest'; }

    // ---------------------------------------------------------------- public API
    /** Typed messages: fn(data, from). '*' receives everything: fn(type, data, from). Returns off(). */
    onMessage(type, fn) {
      if (!this._types.has(type)) this._types.set(type, new Set());
      this._types.get(type).add(fn);
      return () => { const s = this._types.get(type); if (s) s.delete(fn); };
    }
    /** Called when the link connects, to send your state: on the host each time a guest is ready, on the guest on connect. */
    onSync(fn) { return this.on('sync', fn); }

    /** Sends { type, data }. Resolves to true once handed to Bluetooth, false if not connected. options: { to }. */
    send(type, data, options) {
      if (typeof type !== 'string' || !type) throw new TypeError('link.send(type, data): type must be a non-empty string');
      return this._sendEnvelope({ t: type, d: data === undefined ? null : data }, options && options.to);
    }

    /** Asks the other iPhone and waits for its answer (see answer()). options: { timeout (ms, 8000), to }. */
    request(type, data, options) {
      var o = Object.assign({ timeout: 8000 }, options);
      var id = uid();
      return new Promise((resolve, reject) => {
        var timer = setTimeout(() => { this._pending.delete(id); reject(new Error('No answer to "' + type + '".')); }, o.timeout);
        this._pending.set(id, { resolve: resolve, reject: reject, timer: timer });
        this.send('~req', { id: id, type: type, data: data === undefined ? null : data }, o).then((ok) => {
          if (!ok && this._pending.has(id)) { clearTimeout(timer); this._pending.delete(id); reject(new Error('Not connected.')); }
        });
      });
    }
    /** fn(data, from) returns (or resolves to) the answer to request(type, …). Returns off(). */
    answer(type, fn) { this._answers.set(type, fn); return () => this._answers.delete(type); }

    /** A value kept identical on both iPhones (see SharedState). */
    shared(name, initial) {
      if (this._shared.has(name)) return this._shared.get(name);
      var s = new SharedState(this, name, initial);
      this._shared.set(name, s);
      var cached = this._stateCache.get(name);
      if (cached) s._remote(cached);
      return s;
    }

    /** Starts the link (called automatically unless autoStart: false). */
    async start() {
      if (this._started) return;
      this._started = true;
      var e = await ready();
      if (!e.available) { this._started = false; this._setStatus('unavailable', e.reason); this.log('Unavailable: ' + e.reason); return; }
      if (mode === 'frame') {
        this.transport = 'frame';
        frameChild.onLink((m) => this._fromParent(m));
        var o = Object.assign({}, this.options, { autoStart: true });
        frameChild.post({ op: 'link.attach', options: JSON.parse(JSON.stringify(o)) });
        return;
      }
      this.transport = 'native';
      if (e.caps && e.caps.peer === false) { this._started = false; this._setStatus('unavailable', 'Aura.peer is not available.'); return; }
      this.role = this.wantedRole === 'host' || this.wantedRole === 'guest' ? this.wantedRole : (e.appClip ? 'guest' : 'host');
      if (!this.name) this.name = e.appClip ? 'App Clip' : 'Aura Browser';
      if (!this._offs.length) {
        this._offs.push(bus.on('peer.connected', (d) => this._connected(d.id, d.name)));
        this._offs.push(bus.on('peer.disconnected', (d) => this._disconnected(d.id)));
        this._offs.push(bus.on('peer.message', (m) => this._receive(this._decode(m), m.from)));
      }
      this.log('Role: ' + (this.isHost ? 'host (waits for the other iPhone)' : 'guest (looks for the other iPhone)') +
        ' · room: ' + (this.room ? '"' + this.room + '"' : 'automatic (App Clip link)'));
      var gen = ++this._gen;
      if (this.isHost) this._host(gen); else this._join(gen);
    }

    /** Closes the link until start() or restart(). */
    async stop() {
      if (this.transport === 'frame') return frameChild.post({ op: 'link.control', action: 'stop' });
      this._gen++;
      this._started = false;
      this._joining = false;
      await quiet(callNative('peer.leave'));
      var had = [...this.peers];
      this.peers.clear();
      had.forEach((p) => { this.emit('disconnect', { id: p[0], name: p[1] }); frameHost.linkEvent('disconnect', { id: p[0], name: p[1] }); });
      this._setStatus('stopped');
      this.log('Link stopped');
    }

    /** Closes and opens the link again. */
    async restart() {
      if (this.transport === 'frame') return frameChild.post({ op: 'link.control', action: 'restart' });
      this.log('Restarting the link');
      await this.stop();
      await sleep(400);
      return this.start();
    }

    /** Changes the room (same code on both iPhones; empty = automatic pairing) and restarts the link. */
    setRoom(code, options) {
      if (this.transport === 'frame') return frameChild.post({ op: 'link.control', action: 'setRoom', args: [code] });
      var room = code ? String(code).trim().toLowerCase() : '';
      this.room = room || undefined;
      if (this.options.rememberRoom && !(options && options.remember === false)) {
        try { if (room) localStorage.setItem('aurakit.room', room); else localStorage.removeItem('aurakit.room'); } catch (e) { /* ignore */ }
      }
      this.log('Room: ' + (room ? '"' + room + '"' : 'automatic'));
      return this.restart();
    }

    /** Sends a raw value with Aura.peer.send, for pages that do not use AuraKit (main frame only). */
    sendRaw(data, options) { return callNative('peer.send', [data, options].filter(Boolean)); }

    log(text) {
      var line = { time: new Date(), text: String(text) };
      this.logs.unshift(line);
      if (this.logs.length > 200) this.logs.length = 200;
      if (this.options.debug) console.log('[AuraKit link]', line.text);
      this.emit('log', line);
      if (this.transport !== 'frame') frameHost.linkEvent('log', { time: +line.time, text: line.text });
    }

    // ---------------------------------------------------------------- internals
    _setStatus(status, error) {
      var changed = this.status !== status || (error || null) !== this.error;
      this.status = status;
      this.error = error || null;
      if (!changed) return;
      this.emit('status', status, this.error);
      if (this.transport !== 'frame') frameHost.linkEvent('state', this._snapshot());
    }
    _snapshot() {
      return { status: this.status, error: this.error, role: this.role, room: this.room || null,
        peers: [...this.peers].map(function (p) { return { id: p[0], name: p[1] }; }) };
    }

    _sendEnvelope(env, to) {
      if (!this.connected) return Promise.resolve(false);
      if (this.transport === 'frame') {
        return frameChild.rpc({ op: 'link.send', t: env.t, d: env.d, to: to || null }, 20000).then(Boolean, function () { return false; });
      }
      return this._sendNative(env, to);
    }
    async _sendNative(env, to) {
      var opts = to ? [{ to: to }] : [];
      var json = JSON.stringify(env);
      try {
        if (json.length * 3 <= CHUNK_LIMIT || encoder.encode(json).length <= CHUNK_LIMIT) {
          await callNative('peer.send', [env].concat(opts));
          return true;
        }
        var id = uid(), n = Math.ceil(json.length / CHUNK_SIZE);   // too big: sent in pieces, put back together on arrival
        for (var i = 0; i < n; i++) {
          await callNative('peer.send', [{ t: '~chunk', d: { id: id, i: i, n: n, s: json.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) } }].concat(opts));
        }
        return true;
      } catch (e) {
        this.log('send failed: ' + e.message);
        return false;
      }
    }

    _decode(msg) {
      var data = msg.data;
      if (msg.kind === 'text') return { t: 'text', d: data };
      if (msg.kind === 'binary') return { t: 'binary', d: data };
      // { t, d } from AuraKit; { t, …fields } from other pages (data is then the whole object)
      if (data && typeof data === 'object' && typeof data.t === 'string') return { t: data.t, d: 'd' in data ? data.d : data };
      return { t: 'json', d: data };
    }

    // Message from the other iPhone (or forwarded by the parent page).
    _receive(env, from) {
      var type = env.t, data = env.d;
      if (type === '~chunk') return this._chunk(data, from);
      if (type === '~sync') { if (this.isHost && this.transport === 'native') this._sync(from); return; }
      if (this.transport === 'native') frameHost.linkEvent('message', { t: type, d: data, from: from });
      if (type === '~req') { this._answer(data, from); return; }
      if (type === '~res') {
        var p = this._pending.get(data && data.id);
        if (!p) return;
        this._pending.delete(data.id); clearTimeout(p.timer);
        if (data.error) p.reject(new Error(data.error)); else p.resolve(data.data);
        return;
      }
      if (type === '~state') {
        this._stateCache.set(data.name, data);
        var s = this._shared.get(data.name);
        if (s) s._remote(data);
        return;
      }
      if (type.charAt(0) === '~') return;
      var set = this._types.get(type);
      if (set) set.forEach(function (fn) { try { fn(data, from); } catch (e) { console.error('[AuraKit]', e); } });
      var all = this._types.get('*');
      if (all) all.forEach(function (fn) { try { fn(type, data, from); } catch (e) { console.error('[AuraKit]', e); } });
      this.emit('message', type, data, from);
    }
    async _answer(req, from) {
      var fn = req && this._answers.get(req.type);
      if (!fn) return;              // an iframe may answer it; otherwise the requester times out
      try { this.send('~res', { id: req.id, data: await fn(req.data, from) }, { to: from }); }
      catch (e) { this.send('~res', { id: req.id, error: (e && e.message) || String(e) }, { to: from }); }
    }
    _chunk(c, from) {
      var key = from + '/' + c.id;
      var entry = this._chunks.get(key) || { parts: [], count: 0 };
      if (entry.parts[c.i] === undefined) { entry.parts[c.i] = c.s; entry.count++; }
      this._chunks.set(key, entry);
      this.emit('progress', { id: c.id, received: entry.count, total: c.n, from: from });
      if (entry.count < c.n) return;
      this._chunks.delete(key);
      var env;
      try { env = JSON.parse(entry.parts.join('')); } catch (e) { console.warn('[AuraKit] bad chunked message'); return; }
      this._receive(env, from);
    }
    _sync(peer) {
      this.emit('sync', { peer: peer, role: this.role });
      if (this.transport === 'native') frameHost.linkEvent('sync', { peer: peer });
      if (this.isHost) this._shared.forEach(function (s) { s._push(true); });
    }

    // ---- Aura.peer (main frame)
    _connected(id, name) {
      var isNew = !this.peers.has(id);
      this.peers.set(id, name || null);
      if (!isNew) return;
      this.log('Connected to ' + (name || id));
      this._setStatus('connected');
      this.emit('connect', { id: id, name: name || null });
      frameHost.linkEvent('connect', { id: id, name: name || null });
      frameHost.linkEvent('state', this._snapshot());
      if (this.isGuest) {           // the guest asks for the host's state once it is ready to receive it
        this._sendNative({ t: '~sync', d: null });
        this._sync(id);
      }
    }
    _disconnected(id) {
      if (!this.peers.has(id)) return;
      var name = this.peers.get(id);
      this.peers.delete(id);
      this.log('Disconnected from ' + (name || id));
      this.emit('disconnect', { id: id, name: name });
      frameHost.linkEvent('disconnect', { id: id, name: name });
      if (this.connected) { frameHost.linkEvent('state', this._snapshot()); return; }
      if (this.isHost) this._setStatus('waiting');   // still advertising: the guest can come back
      else if (this._started) this._join(this._gen);
    }
    async _host(gen) {
      var attempt = 0;
      while (gen === this._gen) {
        attempt++;
        this._setStatus('starting');
        try {
          var r = await callNative('peer.host', [{ room: this.room, name: this.name }]);
          if (gen !== this._gen) return;
          this.log('Advertising' + (r && r.room ? ' (room ' + r.room + ')' : '') + ', waiting for the other iPhone');
          this._setStatus(this.connected ? 'connected' : 'waiting');
          return;
        } catch (e) {
          if (gen !== this._gen) return;
          this.log('host() failed' + (attempt > 1 ? ' (attempt ' + attempt + ')' : '') + ': ' + e.message);
          this._setStatus('error', e.message);
          this.emit('error', e);
          await sleep(this.options.retryDelay);     // Bluetooth off, permission prompt open…: try again
        }
      }
    }
    async _join(gen) {
      if (this._joining || this.connected) return;
      this._joining = true;
      this._setStatus('searching');
      var attempt = 0;
      while (!this.connected && gen === this._gen) {
        attempt++;
        if (attempt === 1 || attempt % 5 === 0) this.log('join() — searching (attempt ' + attempt + ')');
        try {
          var host = await callNative('peer.join', [{ room: this.room, name: this.name, timeout: this.options.joinTimeout }]);
          if (gen !== this._gen) break;
          this._connected(host.id, host.name);
        } catch (e) {
          if (gen !== this._gen) break;
          if (/no device is hosting/i.test(e.message)) {
            this._setStatus('searching');
            if (attempt === 1) this.log('No host found yet, still searching…');
          } else {
            this.log('join() failed: ' + e.message);
            this._setStatus('error', e.message);
            this.emit('error', e);
          }
          await sleep(1500);
        }
      }
      this._joining = false;
    }

    // ---- iframe: events from the parent page's link
    _fromParent(m) {
      if (m.op === 'link.state') return this._apply(m.state);
      if (m.op !== 'link.event') return;
      var p = m.payload;
      switch (m.name) {
        case 'state': this._apply(p); break;
        case 'log': {
          var line = { time: new Date(p.time), text: p.text };
          this.logs.unshift(line);
          if (this.logs.length > 200) this.logs.length = 200;
          this.emit('log', line);
          break;
        }
        case 'connect': if (!this.peers.has(p.id)) { this.peers.set(p.id, p.name); this.emit('connect', p); } break;
        case 'disconnect': if (this.peers.delete(p.id)) this.emit('disconnect', p); break;
        case 'sync': this._sync(p.peer); break;
        case 'message': this._receive({ t: p.t, d: p.d }, p.from); break;
      }
    }
    _apply(s) {
      this.role = s.role;
      this.room = s.room || undefined;
      var before = new Map(this.peers);
      this.peers = new Map(s.peers.map(function (p) { return [p.id, p.name]; }));
      this.peers.forEach((name, id) => { if (!before.has(id)) this.emit('connect', { id: id, name: name }); });
      before.forEach((name, id) => { if (!this.peers.has(id)) this.emit('disconnect', { id: id, name: name }); });
      if (this.status !== s.status || this.error !== s.error) { this.status = s.status; this.error = s.error; this.emit('status', s.status, s.error); }
    }
  }

  // ---- Shared state: the same value on both iPhones (last write wins; the host's value wins when they connect)
  class SharedState extends Emitter {
    constructor(link, name, initial) {
      super();
      this.link = link;
      this.name = name;
      this.value = clone(initial === undefined ? null : initial);
      this.stamp = { ts: 0, by: '' };
    }
    get() { return this.value; }
    /** Replaces the value and sends it. */
    set(value) {
      this.value = clone(value);
      this.stamp = { ts: Math.max(Date.now(), this.stamp.ts + 1), by: this.link.id };   // always newer than the last value seen
      this.emit('change', this.value, { local: true });
      this._push(false);
      return this.value;
    }
    /** Merges an object into the value (shallow). */
    patch(partial) { return this.set(Object.assign({}, this.value, partial)); }
    /** fn(copy of the current value) returns the new value. */
    update(fn) { return this.set(fn(clone(this.value))); }
    /** fn(value, { local }) now and on each change. Returns off(). */
    subscribe(fn) { fn(this.value, { local: true, initial: true }); return this.on('change', fn); }
    _push(full) { this.link.send('~state', { name: this.name, value: this.value, ts: this.stamp.ts, by: this.stamp.by, full: !!full }); }
    _remote(m) {
      if (m.full) { if (this.link.isHost) return; }          // on connect the guest takes the host's value
      else if (!(m.ts > this.stamp.ts || (m.ts === this.stamp.ts && m.by > this.stamp.by))) return;
      this.value = m.value;
      this.stamp = { ts: m.ts, by: m.by };
      this.emit('change', this.value, { local: false });
    }
  }
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

  /** The page's link to the other iPhone. Created on the first call; later calls return the same object. */
  function link(options) {
    if (!mainLink) mainLink = new Link(options || {});
    return mainLink;
  }

  // ------------------------------------------------------------------ Quitting the App Clip
  // iOS gives an App Clip no way to close itself. This relies on a crash in the native bridge: Aura.peer.join
  // converts its timeout to nanoseconds without a bound, so an oversized value overflows and iOS kills the
  // App Clip. If the bridge ever bounds that value, the call settles and the promise rejects instead.
  var QUIT_TIMEOUT = 1e300;
  async function quitAppClip() {
    await ready();
    if (!env.available) throw new Error('Aura is not available on this page.');
    if (!env.appClip) throw new Error('quitAppClip() only works in the AuraClip App Clip.');
    if (mode !== 'native') throw new Error('quitAppClip() must be called from the main page, not from an iframe.');
    if (env.caps && env.caps.quit) {
      // Recent Aura: the native bridge divides by zero on purpose.
      try { await callNative('quit', [{}]); } catch (e) { throw new Error('The App Clip did not quit: ' + (e && e.message || e)); }
      throw new Error('The App Clip did not quit.');
    }
    try { await callNative('peer.join', [{ room: '~quit-' + uid(), timeout: QUIT_TIMEOUT }]); } catch (e) { /* see below */ }
    throw new Error('The App Clip did not quit (check that Bluetooth is on and allowed).');
  }
  /** How quitAppClip() closes the App Clip here: 'divideByZero', 'bluetooth' or null (not possible here). */
  quitAppClip.method = function () {
    return ready().then(function (e) {
      if (!e.available || !e.appClip || mode !== 'native') return null;
      return e.caps && e.caps.quit ? 'divideByZero' : 'bluetooth';
    });
  };

  // ------------------------------------------------------------------ Flic buttons
  // Flic 2 buttons through the official library built into Aura and the App Clip.
  // Presses only arrive once reception is armed; Aura disarms it on every new page.
  var FLIC_GESTURES = ['single', 'double', 'hold', 'down'];
  var flicEvents = new Emitter();
  var flicSeen = [];
  var flicConfig = null;               // options of flic.use(), null when not in use
  var flicState = { supported: false, started: false, restored: false, bluetooth: 'unknown', scanning: false,
    scanStatus: 'idle', armed: false, mode: 'gestures', lastError: null, buttons: [] };

  function flicApply(s) {
    if (!s) return flicState;
    Object.keys(s).forEach(function (k) { if (k in flicState) flicState[k] = s[k]; });
    flicState.supported = true;
    flicEvents.emit('state', flic.state);
    return flic.state;
  }
  function flicButtonFor(id) {
    for (var i = 0; i < flicState.buttons.length; i++) if (flicState.buttons[i].id === id) return flicState.buttons[i];
    return { id: id, name: 'Flic' };
  }
  // A button selector (in options.only / options.buttons) matches its id or its name, case-insensitive.
  function flicMatches(selector, button) {
    var s = String(selector).toLowerCase();
    return s === String(button.id).toLowerCase() || s === String(button.name || '').toLowerCase();
  }
  function flicRun(fn, event) {
    if (typeof fn !== 'function') return false;
    try { fn(event); } catch (err) { console.error('[AuraKit]', err); }
    return true;
  }
  // <button data-flic="single">: clicked on that gesture. data-flic-button="Red" limits it to one button.
  function flicClickTargets(event) {
    var nodes = document.querySelectorAll('[data-flic]');
    var done = false;
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if ((el.getAttribute('data-flic') || '').split(/\s+/).indexOf(event.gesture) < 0) continue;
      var only = el.getAttribute('data-flic-button');
      if (only && !flicMatches(only, event.button)) continue;
      if (el.disabled || el.closest('[hidden], [inert]') || !el.getClientRects().length) continue;
      el.click();
      done = true;
    }
    return done;
  }
  function flicAccept(raw) {
    if (!raw || typeof raw.id !== 'string' || typeof raw.buttonID !== 'string' || FLIC_GESTURES.indexOf(raw.gesture) < 0) return;
    // Never act on a stale press (Bluetooth hiccup, page busy): 1.5 s at most.
    if (!isFinite(raw.timestamp) || Math.abs(Date.now() - raw.timestamp) > 1500) return;
    if (flicSeen.indexOf(raw.id) >= 0) return;
    flicSeen.push(raw.id);
    if (flicSeen.length > 64) flicSeen.shift();
    var button = flicButtonFor(raw.buttonID);
    var event = { id: raw.id, gesture: raw.gesture, button: { id: button.id, name: button.name, number: raw.buttonNumber || 0 }, timestamp: raw.timestamp };
    var cfg = flicConfig;
    if (cfg && cfg.only && ![].concat(cfg.only).some(function (s) { return flicMatches(s, event.button); })) return;
    flicEvents.emit('press', event);
    flicEvents.emit(event.gesture, event);
    if (!cfg) return;
    var handled = false;
    if (cfg.buttons) {
      Object.keys(cfg.buttons).forEach(function (sel) {
        if (!handled && flicMatches(sel, event.button)) handled = flicRun((cfg.buttons[sel] || {})[event.gesture], event);
      });
    }
    if (!handled) handled = flicRun((cfg.actions || {})[event.gesture], event);
    if (cfg.elements !== false && flicClickTargets(event)) handled = true;
    if (handled && cfg.haptic) haptics.play(cfg.haptic === true ? 'selection' : cfg.haptic);
  }
  bus.on('flic.state', flicApply);
  bus.on('flic.press', flicAccept);

  async function flicCall(path, arg) {
    var e = await ready();
    if (!e.available || !e.caps || !e.caps.flic) throw new Error('Flic buttons need a recent version of Aura or the App Clip.');
    return flicApply(await call('flic.' + path, arg));
  }
  function flicWait(test, timeout) {
    return new Promise(function (resolve, reject) {
      if (test(flicState)) { resolve(flic.state); return; }
      var timer = setTimeout(function () { off(); reject(new Error('Flic: timeout.')); }, timeout);
      var off = flicEvents.on('state', function (s) { if (test(flicState)) { clearTimeout(timer); off(); resolve(s); } });
    });
  }

  var flic = {
    /** true when Aura can drive Flic buttons (known after AuraKit.ready()). */
    get supported() { return !!(env && env.available && env.caps && env.caps.flic); },
    /** Copy of the last known state: { started, restored, bluetooth, scanning, armed, mode, lastError, buttons: [{ id, name, ready, state, batteryVoltage }] }. */
    get state() { return JSON.parse(JSON.stringify(flicState)); },
    get buttons() { return flicState.buttons.slice(); },
    /** Starts Flic (asks for Bluetooth the first time) and waits until the paired buttons are restored. */
    start: async function (options) {
      var o = options || {};
      var s = await flicCall('start');
      if (!flicState.restored) s = await flicWait(function (st) { return st.restored; }, o.timeout || 10000).catch(function () { return flic.state; });
      return s;
    },
    /** Pairing: hold the Flic button 7 s near the phone. Resolves to the new button, rejects on error or timeout. */
    pair: async function (options) {
      var o = options || {};
      await flic.start();
      var before = flicState.buttons.map(function (b) { return b.id; });
      await flicCall('pair');
      if (!flicState.scanning && flicState.lastError) throw new Error(flicState.lastError);
      await flicWait(function (st) { return !st.scanning; }, o.timeout || 60000).catch(function (err) { quiet(call('flic.cancelPairing')); throw err; });
      var added = flicState.buttons.filter(function (b) { return before.indexOf(b.id) < 0; })[0];
      if (!added) throw new Error(flicState.lastError || 'No Flic button was paired.');
      return added;
    },
    cancelPairing: function () { return flicCall('cancelPairing'); },
    /** Reception on (true) or off (false). Off by default: arm when the page is ready to react. */
    arm: function (value) { return flicCall('arm', value !== false); },
    disarm: function () { return flicCall('arm', false); },
    /** 'gestures' (single, double, hold) or 'immediate' (down only, no delay). */
    mode: function (value) {
      if (value !== 'gestures' && value !== 'immediate') return Promise.reject(new Error("Flic mode must be 'gestures' or 'immediate'."));
      return flicCall('mode', value);
    },
    connect: function (id) { return flicCall('connect', id); },
    disconnect: function (id) { return flicCall('disconnect', id); },
    /** Unpairs a button (it must be paired again to come back). */
    forget: function (id) { return flicCall('forget', id); },
    refresh: function () { return flicCall('state'); },
    /** Events: press, single, double, hold, down, state. fn(event) with { id, gesture, button: { id, name, number }, timestamp }. Returns off(). */
    on: function (name, fn) { return flicEvents.on(name, fn); },
    off: function (name, fn) { flicEvents.off(name, fn); },
    /**
     * One-call setup. Starts Flic, sets the mode, arms reception and routes presses:
     *   AuraKit.flic.use({
     *     mode: 'gestures',                       // or 'immediate'
     *     actions: { single: next, double: undo, hold: reveal },
     *     buttons: { 'Red': { single: start } },  // per button (name or id), checked before actions
     *     only: ['Red', 'Blue'],                  // ignore other buttons
     *     elements: true,                         // click [data-flic="single"] elements (default true)
     *     haptic: true,                           // short haptic when a press triggers something
     *     pair: true,                             // pair a button first if none is paired
     *   })
     * Resolves to { state, arm(), disarm(), stop() }. Calling use() again replaces the configuration.
     */
    use: async function (options) {
      var o = options || {};
      flicConfig = o;
      await flic.start();
      if (o.pair && !flicState.buttons.length) await flic.pair({ timeout: o.pairTimeout });
      await flic.mode(o.mode || 'gestures');
      if (o.armed !== false) await flic.arm(true);
      return {
        get state() { return flic.state; },
        arm: function () { return flic.arm(true); },
        disarm: function () { return flic.arm(false); },
        stop: function () { if (flicConfig === o) flicConfig = null; return flic.arm(false); },
      };
    },
  };

  // ------------------------------------------------------------------ Public API
  var AuraKit = {
    version: VERSION,
    ready: ready,
    get env() { return env; },
    get available() { return !!(env && env.available); },
    get isAppClip() { return !!(env && env.appClip); },
    get isBrowser() { return !!(env && env.browser); },
    get inFrame() { return inFrame; },
    /** Native events (bluetooth.*, proximity, volumeButton, keyboard.*, peer.*, flic.*). Returns off(). */
    on: function (name, fn) { return bus.on(name, fn); },
    off: function (name, fn) { bus.off(name, fn); },
    /** Raw call: AuraKit.call('bluetooth.state'). */
    call: function () { var a = arguments; return ready().then(function () { return call.apply(null, a); }); },
    haptics: haptics,
    haptic: function () { return haptics.play.apply(null, arguments); },
    device: device,
    /** This phone's id for this site (a UUID kept in localStorage). */
    deviceId: deviceId,
    /** Records this phone in devices_appcliped/ on the page's server (needs server/aurakit-devices.php). */
    registerDevice: registerDevice,
    /** Goes to options.redirect when this phone is "off" in devices_appcliped/; otherwise the page goes on. */
    checkDevice: checkDevice,
    proximity: proximity,
    statusBar: statusBar,
    orientation: orientation,
    systemGestures: systemGestures,
    volumeButtons: volumeButtons,
    keyboard: keyboard,
    /** Features that may change or not work everywhere yet. */
    experimental: { glass: glass },
    camera: camera,
    share: share,
    savePhoto: savePhoto,
    /** Keeps the screen on while the page is on screen (Screen Wake Lock API); false lets it sleep. */
    keepScreenAwake: keepScreenAwake,
    contact: contact,
    ble: ble,
    flic: flic,
    link: link,
    /** App Clip only: closes the App Clip. Never resolves when it works; rejects otherwise. */
    quitAppClip: quitAppClip,
    frames: {
      /** Parent page: lets frames from these origins use Aura (same origin is always allowed). */
      allow: frameHost.allow,
      /** Iframe: origin of the parent page when it differs from the iframe's. */
      parentOrigin: frameChild.setParentOrigin,
    },
    Emitter: Emitter,
    params: params,
    sleep: sleep,
  };
  root.AuraKit = AuraKit;
})(window);
