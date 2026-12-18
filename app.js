// Clavier téléphonique + code secret *007* → ouverture de l'écran sur un circuit imprimé 3D.
import * as THREE from 'three';
import { PCBScene } from './pcb.js';
import { CARD_BACK } from './carte.js';

const SECRET = '*007*';
const SECRET_DELAY = 3000;          // ms après la dernière touche du code
const params = new URLSearchParams(location.search);

const phone = document.getElementById('phone');
const ui = document.getElementById('ui');
const displayEl = ui.querySelector('[data-display]');
const keysEl = ui.querySelector('[data-keys]');
const delEl = ui.querySelector('[data-del]');
const callEl = ui.querySelector('[data-call]');
const seam = document.querySelector('.seam');
const doors = document.getElementById('doors');
const pcbEl = document.getElementById('pcb');

const AK = window.AuraKit;
let inAura = false;

// ---------- environnement ----------
const isDesktop = matchMedia('(hover: hover) and (pointer: fine)').matches;
if (isDesktop || params.has('statusbar')) document.body.classList.add('fake-sb');
(function clock() {
  const d = new Date();
  ui.querySelector('.sb .time').textContent = d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0');
  setTimeout(clock, 60000 - d.getSeconds() * 1000);
})();

// libellés masqués le temps qu'Aura donne la langue de l'iPhone (pas de flash dans une autre langue)
const langReady = () => document.body.classList.remove('lang-wait');
if (AK && !params.get('lang')) { document.body.classList.add('lang-wait'); setTimeout(langReady, 800); }
if (AK) {
  AK.ready().then((env) => {
    inAura = !!env.available;
    if (!inAura) { langReady(); return; }
    AK.orientation.lock('portrait').catch(() => {});
    AK.statusBar.set({ hidden: false, transparent: true }).catch(() => {});
    if (!params.get('lang')) AK.device().then((info) => {
      const l = info && info.locale && pickLang([...(info.locale.languages || []), info.locale.language]);
      if (l && l !== lang) applyLang(l);
    }).catch(() => {}).finally(langReady);
  });
}
const haptic = {
  key() { try { AK && AK.haptics.impact('light', 0.55); } catch (e) {} },
  open() {
    try {
      AK && AK.haptics.pattern([
        { time: 0, intensity: 0.35, sharpness: 0.15, duration: 0.4 },
        { time: 0.42, intensity: 1, sharpness: 0.9 },
        { time: 0.5, intensity: 0.6, sharpness: 0.25, duration: 0.9 },
      ]);
    } catch (e) {}
  },
  close() { try { AK && AK.haptics.impact('heavy'); } catch (e) {} },
};

// ---------- son : DTMF + mise sous tension, synthétisés en temps réel ----------
let actx = null;
function audio() {
  if (!actx) {
    const C = window.AudioContext || window.webkitAudioContext;
    if (C) actx = new C();
  }
  if (actx && actx.state === 'suspended') actx.resume();
  return actx;
}
const DTMF = {
  '1': [697, 1209], '2': [697, 1336], '3': [697, 1477],
  '4': [770, 1209], '5': [770, 1336], '6': [770, 1477],
  '7': [852, 1209], '8': [852, 1336], '9': [852, 1477],
  '*': [941, 1209], '0': [941, 1336], '#': [941, 1477],
};
const toneVoices = new Map();
function toneStart(k) {
  const a = audio(); if (!a || !DTMF[k]) return;
  const g = a.createGain(); g.gain.value = 0; g.connect(a.destination);
  const t = a.currentTime;
  g.gain.setTargetAtTime(0.09, t, 0.004);
  const oscs = DTMF[k].map((f) => { const o = a.createOscillator(); o.frequency.value = f; o.connect(g); o.start(t); return o; });
  const v = { g, oscs, t0: t };
  toneVoices.set(k, v);
}
function toneStop(k) {
  const a = actx, v = toneVoices.get(k); if (!a || !v) return;
  toneVoices.delete(k);
  const t = Math.max(a.currentTime, v.t0 + 0.12);           // un bip dure au moins 120 ms
  v.g.gain.setTargetAtTime(0, t, 0.012);
  v.oscs.forEach((o) => o.stop(t + 0.1));
}
function powerUpSound() {
  const a = audio(); if (!a) return;
  const t = a.currentTime;
  const out = a.createGain(); out.gain.value = 0.0; out.connect(a.destination);
  out.gain.setTargetAtTime(0.22, t, 0.05); out.gain.setTargetAtTime(0, t + 1.6, 0.5);
  // souffle filtré qui monte
  const len = a.sampleRate * 2.5, buf = a.createBuffer(1, len, a.sampleRate), ch = buf.getChannelData(0);
  for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
  const n = a.createBufferSource(); n.buffer = buf;
  const bp = a.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 6;
  bp.frequency.setValueAtTime(180, t); bp.frequency.exponentialRampToValueAtTime(3200, t + 1.1);
  const ng = a.createGain(); ng.gain.value = 0.5;
  n.connect(bp).connect(ng).connect(out); n.start(t); n.stop(t + 2.5);
  // ronflement électrique 50 Hz + harmoniques
  [50, 100, 150, 1000].forEach((f, i) => {
    const o = a.createOscillator(); o.type = i === 3 ? 'sine' : 'sawtooth'; o.frequency.value = f;
    const og = a.createGain(); og.gain.value = [0.05, 0.03, 0.015, 0.008][i];
    o.connect(og).connect(out); o.start(t + 0.35); o.stop(t + 2.6);
  });
  // "clac" mécanique
  const c = a.createOscillator(); c.type = 'square'; c.frequency.setValueAtTime(140, t + 0.42); c.frequency.exponentialRampToValueAtTime(40, t + 0.55);
  const cg = a.createGain(); cg.gain.setValueAtTime(0, t); cg.gain.setValueAtTime(0.25, t + 0.42); cg.gain.exponentialRampToValueAtTime(0.001, t + 0.6);
  c.connect(cg).connect(a.destination); c.start(t + 0.4); c.stop(t + 0.62);
}

// ---------- clavier ----------
// astérisque iOS : 6 branches, centré sur la hauteur des chiffres
const STAR = (w) => `<svg class="ast" viewBox="-10 -10 20 20"><g stroke="currentColor" stroke-width="${w}" stroke-linecap="round"><path d="M0-8.6V8.6M-7.45-4.3 7.45 4.3M-7.45 4.3 7.45-4.3"/></g></svg>`;

// ---------- langue : libellés des onglets et lettres secondaires, comme iOS ----------
const I18N = {
  fr: ['Favoris', 'Récents', 'Contacts', 'Clavier', 'Messagerie'],
  en: ['Favorites', 'Recents', 'Contacts', 'Keypad', 'Voicemail'],
  es: ['Favoritos', 'Recientes', 'Contactos', 'Teclado', 'Buzón de voz'],
  de: ['Favoriten', 'Anrufliste', 'Kontakte', 'Ziffernblock', 'Voicemail'],
  it: ['Preferiti', 'Recenti', 'Contatti', 'Tastierino', 'Segreteria'],
  pt: ['Favoritos', 'Recentes', 'Contatos', 'Teclado', 'Voicemail'],
  'pt-PT': ['Favoritos', 'Recentes', 'Contactos', 'Teclado', 'Voicemail'],
  nl: ['Favorieten', 'Recent', 'Contacten', 'Toetsen', 'Voicemail'],
  pl: ['Ulubione', 'Ostatnie', 'Kontakty', 'Klawiatura', 'Poczta głosowa'],
  sv: ['Favoriter', 'Senaste', 'Kontakter', 'Knappsats', 'Röstbrevlåda'],
  tr: ['Favoriler', 'Son Aramalar', 'Kişiler', 'Tuş Takımı', 'Sesli Mesaj'],
  ru: ['Избранные', 'Недавние', 'Контакты', 'Клавиши', 'Автоответчик'],
  el: ['Αγαπημένα', 'Πρόσφατα', 'Επαφές', 'Πληκτρολόγιο', 'Τηλεφωνητής'],
  ja: ['よく使う項目', '履歴', '連絡先', 'キーパッド', '留守番電話'],
  zh: ['个人收藏', '最近通话', '通讯录', '拨号键盘', '语音留言'],
  'zh-TW': ['常用聯絡資訊', '最近通話', '聯絡人', '撥號鍵盤', '語音信箱'],
  ko: ['즐겨찾기', '최근 통화', '연락처', '키패드', '음성 사서함'],
};
// lettres ajoutées sous l'alphabet latin, touches 1 à 9 puis 0
const SECOND = {
  ru: ['', 'АБВГ', 'ДЕЖЗ', 'ИЙКЛ', 'МНОП', 'РСТУ', 'ФХЦЧ', 'ШЩЪЫ', 'ЬЭЮЯ', ''],
  el: ['', 'ΑΒΓ', 'ΔΕΖ', 'ΗΘΙ', 'ΚΛΜ', 'ΝΞΟ', 'ΠΡΣ', 'ΤΥΦ', 'ΧΨΩ', ''],
  ja: ['あ', 'か', 'さ', 'た', 'な', 'は', 'ま', 'や', 'ら', 'わ'],
};
function pickLang(list) {
  for (const raw of list) {
    if (!raw) continue;
    const l = String(raw).replace('_', '-');
    if (/^zh-(TW|HK|Hant)/i.test(l)) return 'zh-TW';
    if (/^pt-PT/i.test(l)) return 'pt-PT';
    const base = l.split('-')[0].toLowerCase();
    if (I18N[base]) return base;
  }
  return 'en';
}
let lang = pickLang([params.get('lang'), ...(navigator.languages || []), navigator.language]);

const KEYS = [
  ['1', ''], ['2', 'ABC'], ['3', 'DEF'],
  ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'],
  ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'],
  ['*', ''], ['0', '+'], ['#', ''],
];
const COLS = [93, 195, 297];              // centres en points
const ROWS = [555, 459, 363, 267];        // centres depuis le bas de l'écran
function buildKeys() {
  keysEl.innerHTML = '';
  const sec = SECOND[lang];
  KEYS.forEach(([d, l], i) => {
    const k = document.createElement('div');
    const s2 = sec && /\d/.test(d) ? sec[d === '0' ? 9 : +d - 1] : '';
    k.className = 'key' + (d === '*' ? ' star' : d === '#' ? ' hash' : d === '0' ? ' zero' : d === '1' ? ' one' : '') + (s2 ? ' l2' : '');
    k.dataset.k = d;
    k.style.left = `calc(${COLS[i % 3]}rem - 38.75rem)`;
    k.style.bottom = `calc(${ROWS[Math.floor(i / 3)]}rem - 38.75rem)`;
    k.innerHTML = `<div class="d">${d === '*' ? STAR(2.3) : d}</div>` + (l ? `<div class="l">${l}</div>` : '') + (s2 ? `<div class="l2">${s2}</div>` : '');
    keysEl.appendChild(k);
    bindKey(k);
  });
}
function applyLang(l) {
  lang = l;
  document.documentElement.lang = l;
  const labels = I18N[l] || I18N.en;
  ['fav', 'rec', 'con', 'key', 'vm'].forEach((id, i) => {
    const el = ui.querySelector(`[data-t="${id}"]`);
    el.textContent = labels[i];
    el.classList.toggle('small', labels[i].length > 11);
  });
  buildKeys();
}

let number = '';
let secretTimer = 0;

function formatNumber(n) {
  if (/^0\d+$/.test(n)) return n.replace(/(\d{2})(?=\d)/g, '$1 ');         // 06 12 34 56 78
  if (/^\+33\d+$/.test(n)) return '+33 ' + n.slice(3).replace(/^(\d)(\d*)$/, (m, a, b) => a + (b ? ' ' + b.replace(/(\d{2})(?=\d)/g, '$1 ') : ''));
  return n;
}
function render() {
  // les « * » du numéro sont dessinés grands et centrés, comme sur iOS
  displayEl.innerHTML = formatNumber(number).replace(/\*/g, STAR(1.7));
  ui.classList.toggle('has-num', number.length > 0);
  displayEl.style.fontSize = '';
  const max = displayEl.clientWidth;
  if (displayEl.scrollWidth > max) displayEl.style.fontSize = (37 * max / displayEl.scrollWidth) + 'rem';
}
function typed() {
  render();
  clearTimeout(secretTimer);
  if (number.endsWith(SECRET)) secretTimer = setTimeout(openScreen, SECRET_DELAY);
}

// ---------- autorisation des capteurs ----------
const DOE = window.DeviceOrientationEvent;
const needsPermission = !!(DOE && typeof DOE.requestPermission === 'function');

// ---------- Android : plein écran d'abord, pour retrouver l'affichage d'AuraClip ----------
// Le navigateur n'accorde le plein écran qu'après un geste : la première touche du clavier sert de déclencheur.
// En plein écran, la barre système disparaît : on affiche la barre de statut iOS (comme dans AuraClip).
const isAndroid = /Android/i.test(navigator.userAgent);
const fsEl = document.documentElement;
const fsRequest = fsEl.requestFullscreen || fsEl.webkitRequestFullscreen;
const fsActive = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
const wantsFS = isAndroid && !!fsRequest && !params.has('nofs')
  && !matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches;
function enterFullscreen() {
  try {
    const p = fsRequest.call(fsEl, { navigationUI: 'hide' });
    const lock = () => { try { screen.orientation.lock('portrait').catch(() => {}); } catch (e) {} };
    if (p && p.then) p.then(lock, () => {}); else lock();
  } catch (e) {}
}
function onFSChange() {
  const on = fsActive();
  document.body.classList.toggle('fake-sb', on || isDesktop || params.has('statusbar'));
  if (!on) armFirstTouch();                                // sortie du plein écran : la prochaine touche le redemande
}
if (wantsFS) {
  document.addEventListener('fullscreenchange', onFSChange);
  document.addEventListener('webkitfullscreenchange', onFSChange);
  // batterie réelle dans la barre de statut affichée
  if (navigator.getBattery) navigator.getBattery().then((b) => {
    const svg = ui.querySelectorAll('.sb svg')[2];
    const show = () => {
      const pct = Math.round(b.level * 100);
      svg.querySelector('text').textContent = pct;
      svg.querySelectorAll('rect')[1].setAttribute('width', Math.max(3, 25 * b.level).toFixed(1));
    };
    show(); b.addEventListener('levelchange', show);
  }).catch(() => {});
}
// Aucun écran d'attente : le clavier s'affiche tout de suite. Le premier toucher (la première
// touche composée) débloque discrètement le son, les capteurs et, sur Android, le plein écran.
function firstTouch() {
  removeEventListener('touchend', firstTouch, true);
  removeEventListener('click', firstTouch, true);
  if (wantsFS && !fsActive()) enterFullscreen();
  audio();
}
function armFirstTouch() {
  addEventListener('touchend', firstTouch, true);
  addEventListener('click', firstTouch, true);
}
armFirstTouch();

// la scène 3D (lourde) se prépare juste après l'affichage du clavier
setTimeout(() => preparePCB(), 600);

function press(el, onDown, onUp, onHold, holdMs = 600) {
  el.addEventListener('pointerdown', (e) => {
    if (phone.classList.contains('open')) return;
    e.preventDefault();
    try { el.setPointerCapture(e.pointerId); } catch (err) {}
    el.classList.add('down');
    let held = false;
    const hold = onHold ? setTimeout(() => { held = true; onHold(); }, holdMs) : 0;
    onDown && onDown();
    const up = () => {
      clearTimeout(hold);
      el.classList.remove('down');
      onUp && onUp(held);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
}

function bindKey(el) {
  const k = el.dataset.k;
  press(el,
    () => { audio(); toneStart(k); haptic.key(); number += k; typed(); },
    () => toneStop(k),
    k === '0' ? () => { number = number.slice(0, -1) + '+'; typed(); } : null);
}
let delRepeat = 0;
press(delEl,
  () => { number = number.slice(0, -1); typed(); },
  () => clearInterval(delRepeat),
  () => { delRepeat = setInterval(() => { number = number.slice(0, -1); typed(); if (!number) clearInterval(delRepeat); }, 90); },
  500);
press(callEl, null, null);

addEventListener('keydown', (e) => {                       // clavier physique (test sur ordinateur)
  if (phone.classList.contains('open')) { if (e.key === 'Escape') closeScreen(); return; }
  const k = e.key;
  if (DTMF[k]) {
    const el = keysEl.querySelector(`[data-k="${CSS.escape(k)}"]`);
    el.classList.add('down'); setTimeout(() => el.classList.remove('down'), 120);
    toneStart(k); setTimeout(() => toneStop(k), 120);
    number += k; typed();
  } else if (k === 'Backspace') { number = number.slice(0, -1); typed(); }
});
applyLang(lang);
render();

// ---------- inclinaison : capteurs du téléphone (ou souris sur ordinateur) ----------
const zee = new THREE.Vector3(0, 0, 1);
const qDev = new THREE.Quaternion();     // orientation actuelle du téléphone
const qRef = new THREE.Quaternion();     // orientation de référence (prise à l'ouverture)
const qRel = new THREE.Quaternion();
const qScaled = new THREE.Quaternion(), qIdent = new THREE.Quaternion();
const SENS = Number(params.get('sens')) || 0.35;   // 1 = parallaxe physique, plus petit = plus calme
const euler = new THREE.Euler();
const tilt = new THREE.Euler();           // inclinaison utilisée par la carte
let haveSensor = false, lastSensorT = 0, needRef = true, lastEvtT = 0;
const DEG = Math.PI / 180;

addEventListener('deviceorientation', (ev) => {
  if (ev.beta == null || ev.gamma == null) return;
  haveSensor = true;
  const now = performance.now();
  const dt = lastEvtT ? Math.min(0.2, (now - lastEvtT) / 1000) : 0;
  lastEvtT = now; lastSensorT = now;
  // W3C : R = Rz(alpha) · Rx(beta) · Ry(gamma)
  euler.set(ev.beta * DEG, ev.gamma * DEG, (ev.alpha || 0) * DEG, 'ZXY');
  qDev.setFromEuler(euler);
  if (needRef) { qRef.copy(qDev); needRef = false; }
  // la référence suit très lentement la façon de tenir le téléphone
  qRef.slerp(qDev, 1 - Math.exp(-dt / 14));
  // rotation de l'observateur vue depuis le téléphone : qDev⁻¹ · qRef
  qRel.copy(qDev).invert().multiply(qRef);
  // sensibilité : on ne garde qu'une fraction de l'inclinaison réelle
  qScaled.slerpQuaternions(qIdent, qRel, SENS);
  if (pcb) pcb.setRelative(qScaled);
  tilt.setFromQuaternion(qScaled, 'XYZ');
});

let pointerQ = new THREE.Quaternion();
addEventListener('pointermove', (e) => {
  if (haveSensor && performance.now() - lastSensorT < 1500) return;
  const r = phone.getBoundingClientRect();
  const mx = ((e.clientX - r.left) / r.width) * 2 - 1;
  const my = ((e.clientY - r.top) / r.height) * 2 - 1;
  pointerQ.setFromEuler(new THREE.Euler(my * 0.55, mx * 0.55, 0, 'XYZ'));
  if (pcb) pcb.setRelative(pointerQ);
});

// ---------- scène 3D ----------
let pcb = null;
function ensurePCB() {
  if (!pcb) {
    pcb = new PCBScene(pcbEl, {
      seed: Number(params.get('seed')) || 7,
      depth: Number(params.get('depth')) || 210,
      layers: params.has('layers') ? Number(params.get('layers')) : 3,
      layerGap: Number(params.get('gap')) || 35,
      layerShift: Number(params.get('shift')) || 1.4,     // amplitude du glissement des couches
      windowTilt: params.has('window'),          // ?window = ancienne bascule générale avec les bords
    });
    window.__pcb = pcb;
  }
  return pcb;
}
// construit la scène en avance (par étapes) pour que l'ouverture soit instantanée
let pcbReady = null;
function preparePCB() {
  if (!pcbReady) {
    const scene = ensurePCB();
    // le point disparaît dans tous les cas une fois la préparation terminée, même en cas d'erreur
    pcbReady = scene.ready.then(() => scene.prewarm())
      .catch((e) => console.error(e))
      .finally(() => document.body.classList.remove('pcb-loading'));
  }
  return pcbReady;
}

// ---------- ouverture / fermeture ----------
let busy = false;
function buildDoors() {
  doors.innerHTML = '';
  ['l', 'r'].forEach((side) => {
    const door = document.createElement('div'); door.className = 'door ' + side;
    const face = document.createElement('div'); face.className = 'face';
    const clone = ui.cloneNode(true); clone.removeAttribute('id'); clone.classList.remove('glitch');
    face.appendChild(clone);
    const shade = document.createElement('div'); shade.className = 'shade'; face.appendChild(shade);
    const back = document.createElement('div'); back.className = 'back';
    door.append(face, back);
    doors.appendChild(door);
  });
}

function openScreen() {
  if (busy || phone.classList.contains('open')) return;
  busy = true;
  const scene = ensurePCB();
  needRef = true;                       // l'angle actuel devient la position neutre
  qRel.identity(); scene.setRelative(qRel, true);
  haptic.open();
  powerUpSound();
  ui.classList.add('glitch');
  seam.classList.remove('on'); void seam.offsetWidth; seam.classList.add('on');
  if (inAura) AK.statusBar.hide().catch(() => {});

  Promise.all([preparePCB(), new Promise((r) => setTimeout(r, 480))]).then(() => {
    buildDoors();
    doors.classList.add('on');
    phone.classList.add('open');
    scene.start();
    scene.powerOn();
    seam.classList.remove('on');
    requestAnimationFrame(() => requestAnimationFrame(() => doors.classList.add('open')));
    setTimeout(() => { doors.classList.remove('on', 'open'); doors.innerHTML = ''; busy = false; }, 1500);
  });
}

function closeScreen() {
  if (busy || !phone.classList.contains('open')) return;
  busy = true;
  resetCard();
  buildDoors();
  doors.classList.add('on', 'open');
  void doors.offsetWidth;
  requestAnimationFrame(() => {
    doors.classList.remove('open');
    doors.querySelectorAll('.door').forEach((d) => { d.style.transitionDelay = '0s, 0s'; });
  });
  setTimeout(() => {
    haptic.close();
    phone.classList.remove('open');
    doors.classList.remove('on'); doors.innerHTML = '';
    pcb && pcb.stop();
    number = ''; render();
    if (inAura) AK.statusBar.show({ transparent: true }).catch(() => {});
    busy = false;
  }, 1300);
}

// ---------- la carte : apparition lente, mouvement, swipe, retour au clavier ----------
const RETURN_DELAY = 3000;          // ms entre la disparition de la carte et le retour au clavier
const QUIT_DELAY = 30000;            // ms sur le clavier avant la fermeture de l'App Clip 30000 = 30 secondes
let quitTimer = 0;

// son d'apparition : accord montant et scintillant, synthétisé (aucun fichier à héberger)
function cardSound() {
  try {
    const ac = audio();                              // contexte déjà débloqué par le clavier
    const t0 = ac.currentTime;
    [523.25, 659.25, 783.99, 1046.5, 1318.5, 1568].forEach((f, i) => {
      const o = ac.createOscillator(), g = ac.createGain(), t = t0 + i * 0.22;
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.12, t + 0.25);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 2);
      o.connect(g).connect(ac.destination);
      o.start(t); o.stop(t + 2.1);
    });
  } catch (e) {}
}

async function quitClip() {
  if (!AK) return;
  try {
    const env = await AK.ready();
    if (env.appClip) await AK.quitAppClip();
    else if (env.browser && env.caps && env.caps.quit) await AK.call('quit', { browser: true });
  } catch (e) { console.warn(e); }      // hors Aura : on reste simplement sur le clavier
}
const cardLayer = document.getElementById('card');
const cardEl = cardLayer.querySelector('img');
cardEl.src = CARD_BACK;
let cardState = 'none';             // none → in → gone
let cardRAF = 0, cardT0 = 0, returnTimer = 0, drag = null;
const pos = { x: 0, y: 0, vx: 0, vy: 0 };

function showCard() {
  if (cardState !== 'none' || busy || !phone.classList.contains('open')) return;
  cardState = 'in';
  cardSound();
  pos.x = pos.y = pos.vx = pos.vy = 0;
  cardT0 = performance.now();
  cardLayer.classList.add('on');
  void cardLayer.offsetWidth;
  cardLayer.classList.add('show');
  cardRAF = requestAnimationFrame(animateCard);
}
function animateCard(now) {
  const t = (now - cardT0) / 1000;
  if (cardState === 'gone') {                       // la carte file hors de l'écran
    pos.x += pos.vx; pos.y += pos.vy;
  } else if (!drag) {                               // retour en douceur au centre
    pos.x *= 0.9; pos.y *= 0.9;
  }
  const floatY = Math.sin(t * 1.6) * 7, floatR = Math.sin(t * 1.1) * 2;
  const rx = Math.sin(t * 0.9) * 5 + tilt.x * 60;
  const ry = Math.sin(t * 0.7) * 9 + tilt.y * 60;
  cardEl.style.transform = `translate3d(${pos.x}px, ${pos.y + floatY}px, 0) rotateX(${rx}deg) rotateY(${ry}deg) rotateZ(${floatR + pos.x * 0.05}deg)`;
  cardRAF = requestAnimationFrame(animateCard);
}
function resetCard() {
  cancelAnimationFrame(cardRAF);
  clearTimeout(returnTimer);
  cardState = 'none'; drag = null;
  cardLayer.classList.remove('on', 'show');
}
cardLayer.addEventListener('pointerdown', (e) => {
  if (cardState !== 'in') return;
  e.preventDefault();
  try { cardLayer.setPointerCapture(e.pointerId); } catch (err) {}
  drag = { id: e.pointerId, x: e.clientX - pos.x, y: e.clientY - pos.y, trail: [[e.clientX, e.clientY, e.timeStamp]] };
});
cardLayer.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  pos.x = e.clientX - drag.x; pos.y = e.clientY - drag.y;
  drag.trail.push([e.clientX, e.clientY, e.timeStamp]);
  while (drag.trail.length > 2 && e.timeStamp - drag.trail[0][2] > 100) drag.trail.shift();
});
function endDrag(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const [x0, y0, t0] = drag.trail[0];
  drag = null;
  const dt = Math.max(16, e.timeStamp - t0);
  const vx = (e.clientX - x0) / dt, vy = (e.clientY - y0) / dt;     // px par ms
  const speed = Math.hypot(vx, vy), dist = Math.hypot(pos.x, pos.y);
  if (e.type === 'pointercancel' || (speed < 0.5 && dist < phone.clientWidth * 0.35)) return;
  const dx = speed >= 0.5 ? vx / speed : pos.x / dist;
  const dy = speed >= 0.5 ? vy / speed : pos.y / dist;
  const out = Math.max(speed * 16, 28);                             // px par image
  pos.vx = dx * out; pos.vy = dy * out;
  cardState = 'gone';
  haptic.key();
  returnTimer = setTimeout(() => {
    closeScreen();                                  // annule returnTimer : d'où le minuteur séparé
    quitTimer = setTimeout(quitClip, QUIT_DELAY);
  }, RETURN_DELAY);
}
cardLayer.addEventListener('pointerup', endDrag);
cardLayer.addEventListener('pointercancel', endDrag);

// toucher bref sur le circuit → la carte apparaît
let tapStart = 0;
pcbEl.addEventListener('pointerdown', () => { tapStart = performance.now(); });
pcbEl.addEventListener('pointerup', () => { if (tapStart && performance.now() - tapStart < 600) showCard(); tapStart = 0; });

// appui long (1 s) sur le circuit pour refermer l'écran
let closeHold = 0;
pcbEl.addEventListener('pointerdown', () => { clearTimeout(closeHold); closeHold = setTimeout(closeScreen, 1000); });
['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => pcbEl.addEventListener(t, () => clearTimeout(closeHold)));

if (params.has('open')) setTimeout(openScreen, 400);      // test direct

// ---------- appui long (1 s) sur la barre du bas : bascule vers la page suivante, dans le même onglet ----------
const NEXT_URL = 'https://familyclermont-jlc.github.io/stopword-duo/';
const tabsEl = ui.querySelector('.tabs');
let tabsHold = 0;
const tabsCancel = () => clearTimeout(tabsHold);
tabsEl.addEventListener('pointerdown', () => {
  tabsCancel();
  tabsHold = setTimeout(() => {
    haptic.key();
    location.replace(NEXT_URL);      // replace : pas de retour possible vers le faux clavier
  }, 1000);
});
['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => tabsEl.addEventListener(t, tabsCancel));
