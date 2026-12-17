// Circuit imprimé 3D procédural, rendu en temps réel derrière l'écran.
// L'écran est une fenêtre : la caméra est placée là où se trouve l'œil de la personne
// (calculé depuis l'inclinaison du téléphone) avec une projection hors-axe, ce qui donne
// une vraie parallaxe de profondeur, comme si on regardait dans le boîtier.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pause = () => new Promise((r) => setTimeout(r, 16));
const D8 = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const CYAN = new THREE.Color(0.25, 0.75, 1.0);
const PINK = new THREE.Color(1.0, 0.22, 0.55);
const WHITE = new THREE.Color(0.8, 0.95, 1.0);

class TorusHelix extends THREE.Curve {
  constructor(R, r, n) { super(); this.R = R; this.r = r; this.n = n; }
  getPoint(t, target = new THREE.Vector3()) {
    const u = t * Math.PI * 2, v = u * this.n, rr = this.R + this.r * Math.cos(v);
    return target.set(rr * Math.cos(u), rr * Math.sin(u), this.r * Math.sin(v));
  }
}

export class PCBScene {
  constructor(container, opts = {}) {
    this.container = container;
    this.opts = Object.assign({ depth: 210, eyeDist: 1640, seed: 7, maxTilt: 16, layers: 3, layerGap: 35, substrate: 0.6, windowTilt: false, layerShift: 1.4 }, opts);
    this.R = mulberry32(this.opts.seed);
    this.qTarget = new THREE.Quaternion();
    this.q = new THREE.Quaternion();
    this.running = false;
    this.revealR = 0;
    this.powerT = -1;
    this.time = 0;
    // construction découpée en étapes : l'écran reste réactif pendant la préparation
    this.ready = this._init();
  }

  // ------------------------------------------------------------------ API
  setRelative(q, snap = false) {
    this.qTarget.copy(q);
    const max = this.opts.maxTilt * Math.PI / 180;
    const w = Math.min(1, Math.abs(this.qTarget.w));
    const ang = 2 * Math.acos(w);
    if (ang > max) this.qTarget.slerpQuaternions(new THREE.Quaternion(), this.qTarget, max / ang);
    if (snap) this.q.copy(this.qTarget);
  }
  async prewarm() {
    this._resize();
    this._updateCamera();
    // compilation des shaders en tâche de fond quand le navigateur le permet
    // (au plus 3 s : sur certains iPhone la version asynchrone ne rend jamais la main)
    try {
      if (this.renderer.compileAsync) {
        await Promise.race([this.renderer.compileAsync(this.scene, this.camera), new Promise((r) => setTimeout(r, 3000))]);
      } else this.renderer.compile(this.scene, this.camera);
    } catch (e) { try { this.renderer.compile(this.scene, this.camera); } catch (e2) {} }
    await pause();
    try { this.composer.render(); } catch (e) { console.error(e); }
  }
  start() {
    if (this.running) return;
    this.running = true;
    this._resize();
    this.last = performance.now();
    const loop = (now) => {
      if (!this.running) return;
      const dt = Math.min(0.05, (now - this.last) / 1000);
      this.last = now;
      this._frame(dt);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }
  stop() { this.running = false; cancelAnimationFrame(this.raf); }
  powerOn() { this.powerT = 0; this.powerT0 = 0; this.revealR = 0; for (const p of this.pulses) p.alive = false; }

  // ------------------------------------------------------------------ mise en place
  async _init() {
    const el = this.container;
    const w = el.clientWidth || innerWidth || 390, h = el.clientHeight || innerHeight || 844;
    this.W = 390;
    this.H = Math.round(390 * (h / w || 844 / 390));
    this.Hv = this.H;
    this.bz = -this.opts.depth;

    const r = this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    r.setSize(w, h, false);
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.0;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    el.appendChild(r.domElement);

    const scene = this.scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);
    const pmrem = new THREE.PMREMGenerator(r);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.16;

    this.camera = new THREE.PerspectiveCamera(30, w / h, 10, 8000);

    for (const step of ['_generate', '_buildBoard', '_buildComponents', '_buildCavity', '_buildInnerLayers', '_buildLights', '_buildPulses', '_buildDust']) {
      await pause();
      this[step]();
    }
    await pause();

    this.composer = new EffectComposer(r);
    this.composer.addPass(new RenderPass(scene, this.camera));
    // bride les reflets extrêmes (et NaN) pour que le bloom reste doux
    this.composer.addPass(new ShaderPass({
      uniforms: { tDiffuse: { value: null } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
      fragmentShader: `uniform sampler2D tDiffuse; varying vec2 vUv;
        void main(){ vec4 c=texture2D(tDiffuse,vUv); vec3 col=c.rgb;
          if (!(col.r==col.r && col.g==col.g && col.b==col.b)) col=vec3(0.0);
          float m=max(col.r,max(col.g,col.b)); if (m>6.0) col*=6.0/m;
          gl_FragColor=vec4(col,c.a); }`,
    }));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(w, h), 1.0, 0.12, 0.72);
    this.composer.addPass(this.bloom);
    // moins de poids sur les niveaux les plus flous (évite les halos carrés)
    this.bloom.compositeMaterial.uniforms.bloomFactors.value = [1.0, 0.85, 0.5, 0.18, 0.06];
    this.composer.addPass(new OutputPass());

    addEventListener('resize', () => this._resize());
  }

  _resize() {
    const el = this.container;
    const w = el.clientWidth || innerWidth || 390, h = el.clientHeight || innerHeight || 844;
    if (w === this._w && h === this._h) return;
    this._w = w; this._h = h;
    this.Hv = 390 * h / w;
    this.renderer.setSize(w, h, false);
    this.composer.setSize(w, h);
  }

  // ------------------------------------------------------------------ génération du circuit
  _generate() {
    const { W, H, R } = this;
    const g = 5, cols = Math.floor(W / g), rows = Math.floor(H / g);
    const occ = new Uint8Array(cols * rows);
    const diag = new Set();
    const idx = (c, r) => r * cols + c;
    const comps = [], rects = [];

    const overlaps = (x, y, w, h, m) => rects.some((q) => x - m < q.x + q.w && x + w + m > q.x && y - m < q.y + q.h && y + h + m > q.y);
    const place = (type, w, h, props = {}, m = 10, at = null, tries = 300) => {
      for (let i = 0; i < (at ? 1 : tries); i++) {
        const cx = at ? at[0] : 16 + w / 2 + R() * (W - 32 - w);
        const cy = at ? at[1] : 16 + h / 2 + R() * (H - 32 - h);
        if (overlaps(cx - w / 2, cy - h / 2, w, h, m)) continue;
        const c = Object.assign({ type, cx, cy, w, h }, props);
        rects.push({ x: cx - w / 2, y: cy - h / 2, w, h });
        comps.push(c);
        return c;
      }
      return null;
    };
    // trous de fixation
    const holes = [[11, 11], [W - 11, 11], [11, H - 11], [W - 11, H - 11]];
    holes.forEach(([x, y]) => rects.push({ x: x - 9, y: y - 9, w: 18, h: 18 }));

    const soc = this.soc = place('soc', 96, 96, {}, 22, [W / 2, H * 0.42]);
    place('mem', 64, 34, {}, 14, [W / 2, H * 0.42 + 48 + 34]);
    place('heatsink', 66, 48, {}, 16);
    for (let i = 0; i < 4; i++) { const s = 40 + Math.round(R() * 14); place('qfp', s, s, {}, 18); }
    for (let i = 0; i < 3; i++) {
      const rr = 13 + R() * 4, t = rr * 0.36, up = R() < 0.55;
      const fw = 2 * (rr + t) + 4;
      place('toroid', fw, up ? 2 * t + 8 : fw, { rr, t, up }, 10);
    }
    for (let i = 0; i < 10; i++) { const rr = 5.5 + R() * 5; place('cap', 2 * rr + 3, 2 * rr + 3, { rr, hh: 10 + R() * 16 }, 7); }
    for (let i = 0; i < 3; i++) place('inductor', 22, 22, {}, 10);
    for (let i = 0; i < 11; i++) { const rot = R() < 0.5; place('soic', rot ? 15 : 27, rot ? 27 : 15, { rot }, 12); }
    for (let i = 0; i < 2; i++) place('header', 12, 52, {}, 10);
    for (let i = 0; i < 2; i++) place('crystal', 18, 9, {}, 8);
    const LEDC = [0x30ff60, 0xff3030, 0x3aa0ff, 0xffb020, 0x30ff60, 0xff2a8a];
    for (let i = 0; i < 6; i++) place('led', 5, 3, { color: LEDC[i] }, 8);

    // occupation de la grille (empreinte + 3 unités pour les pattes)
    const markRect = (x0, y0, x1, y1, v) => {
      for (let r = Math.max(0, Math.floor(y0 / g)); r <= Math.min(rows - 1, Math.floor(y1 / g)); r++)
        for (let c = Math.max(0, Math.floor(x0 / g)); c <= Math.min(cols - 1, Math.floor(x1 / g)); c++) occ[idx(c, r)] = v;
    };
    for (const c of comps) markRect(c.cx - c.w / 2 - 3.5, c.cy - c.h / 2 - 3.5, c.cx + c.w / 2 + 3.5, c.cy + c.h / 2 + 3.5, 1);
    holes.forEach(([x, y]) => markRect(x - 9, y - 9, x + 9, y + 9, 1));

    // pattes des boîtiers (positions en coordonnées carte)
    const pitch = 2.5;
    for (const c of comps) {
      c.pins = [];
      const sides = c.type === 'soc' || c.type === 'qfp' ? [0, 2, 4, 6]
        : c.type === 'soic' ? (c.rot ? [0, 4] : [2, 6])
        : c.type === 'mem' ? [0, 4] : [];
      for (const s of sides) {
        const horiz = s === 2 || s === 6;              // côté haut/bas : pattes réparties en x
        const len = horiz ? c.w : c.h;
        const n = Math.floor((len - 5) / pitch);
        const start = -((n - 1) * pitch) / 2;
        for (let i = 0; i < n; i++) {
          const o = start + i * pitch;
          const [dx, dy] = D8[s];
          c.pins.push({ x: c.cx + (horiz ? o : dx * c.w / 2), y: c.cy + (horiz ? dy * c.h / 2 : o), side: s, i });
        }
      }
    }

    // routage des pistes : marcheurs sur grille à 45°
    const canStep = (c, r, d) => {
      const [dx, dy] = D8[d], nc = c + dx, nr = r + dy;
      if (nc < 1 || nr < 1 || nc >= cols - 1 || nr >= rows - 1) return false;
      if (occ[idx(nc, nr)]) return false;
      if (dx && dy && diag.has(Math.min(c, nc) + ',' + Math.min(r, nr))) return false;
      return true;
    };
    const doStep = (c, r, d) => {
      const [dx, dy] = D8[d], nc = c + dx, nr = r + dy;
      occ[idx(nc, nr)] = 2;
      if (dx && dy) diag.add(Math.min(c, nc) + ',' + Math.min(r, nr));
      return [nc, nr];
    };
    const mkSched = (d0, L, turny = 1) => {
      const s = []; let d = d0, next = 2 + Math.floor(R() * 10 / turny);
      for (let i = 0; i < L; i++) {
        if (i === next) {
          let nd = (d + (R() < 0.5 ? 1 : 7)) % 8;
          const diff = Math.min((nd - d0 + 8) % 8, (d0 - nd + 8) % 8);
          if (diff > 2) nd = (d + (nd === (d + 1) % 8 ? 7 : 1)) % 8;
          d = nd; next = i + 3 + Math.floor(R() * 16 / turny);
        }
        s.push(d);
      }
      return s;
    };
    const walk = (c, r, sched, maxLen) => {
      if (c < 1 || r < 1 || c >= cols - 1 || r >= rows - 1 || occ[idx(c, r)]) return null;
      occ[idx(c, r)] = 2;
      const path = [[c, r]];
      for (let i = 0; i < maxLen; i++) {
        let d = sched[i];
        if (!canStep(c, r, d)) {                     // tente une déviation à 45° avant d'abandonner
          const alt = R() < 0.5 ? [(d + 1) % 8, (d + 7) % 8] : [(d + 7) % 8, (d + 1) % 8];
          d = alt.find((a) => canStep(c, r, a));
          if (d === undefined) break;
          for (let j = i + 1; j < sched.length; j++) sched[j] = d;
        }
        [c, r] = doStep(c, r, d);
        path.push([c, r]);
      }
      return path;
    };
    const simplify = (pts) => {
      const out = [pts[0]];
      for (let i = 1; i < pts.length - 1; i++) {
        const a = out[out.length - 1], b = pts[i], n = pts[i + 1];
        const d1x = Math.sign(b[0] - a[0]), d1y = Math.sign(b[1] - a[1]), d2x = Math.sign(n[0] - b[0]), d2y = Math.sign(n[1] - b[1]);
        if (d1x !== d2x || d1y !== d2y) out.push(b);
      }
      out.push(pts[pts.length - 1]);
      return out;
    };
    const traces = [];
    const addTrace = (pts, props) => {
      if (pts.length < 2) return null;
      const lens = [0];
      for (let i = 1; i < pts.length; i++) lens.push(lens[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      const t = Object.assign({ pts, lens, total: lens[lens.length - 1] }, props);
      if (t.total < 6) return null;
      traces.push(t);
      return t;
    };
    const cc = (c, r) => [(c + 0.5) * g, (r + 0.5) * g];

    // départs depuis les pattes : un bus par côté de boîtier
    const chipOrder = comps.filter((c) => c.pins.length).sort((a, b) => (a.type === 'soc' ? -1 : b.type === 'soc' ? 1 : 0));
    for (const c of chipOrder) {
      const bySide = {};
      c.pins.forEach((p) => (bySide[p.side] = bySide[p.side] || []).push(p));
      for (const s in bySide) {
        const side = +s;
        const L = 20 + Math.floor(R() * 70);
        const sched = mkSched(side, 200, c.type === 'soc' ? 0.8 : 1);
        const prob = c.type === 'soc' ? 0.7 : 0.5;
        for (const p of bySide[s]) {
          if (p.i % 2 || R() > prob) continue;
          const [dx, dy] = D8[side];
          let x = p.x + dx * 3, y = p.y + dy * 3, cell = null;
          for (let k = 0; k < 4; k++) {
            x += dx * g * 0.6; y += dy * g * 0.6;
            const ci = Math.floor(x / g), ri = Math.floor(y / g);
            if (ci >= 1 && ri >= 1 && ci < cols - 1 && ri < rows - 1 && !occ[idx(ci, ri)]) { cell = [ci, ri]; break; }
          }
          if (!cell) continue;
          const len = Math.max(4, L + Math.floor((R() - 0.5) * 30));
          const path = walk(cell[0], cell[1], sched.slice(), len);
          if (!path) continue;
          const pts = [[p.x + dx * 2.2, p.y + dy * 2.2], ...simplify(path.map(([a, b]) => cc(a, b)))];
          const soc = c.type === 'soc';
          addTrace(pts, {
            w: soc ? 1.25 : 1.1 + R() * 0.5,
            glow: soc ? (R() < 0.12 ? 'p' : 'c') : (R() < 0.15 ? 'p' : R() < 0.55 ? 'c' : 'd'),
            fromSoc: soc, startPad: true,
          });
        }
      }
    }
    // pistes d'alimentation larges depuis condensateurs / selfs
    for (const c of comps.filter((c) => c.type === 'cap' || c.type === 'inductor' || c.type === 'toroid')) {
      const n = 1 + Math.floor(R() * 2);
      for (let k = 0; k < n; k++) {
        const side = [0, 2, 4, 6][Math.floor(R() * 4)], [dx, dy] = D8[side];
        const ci = Math.floor((c.cx + dx * (c.w / 2 + 6)) / g), ri = Math.floor((c.cy + dy * (c.h / 2 + 6)) / g);
        const path = walk(ci, ri, mkSched(side, 120, 0.6), 10 + Math.floor(R() * 40));
        if (path) addTrace([[c.cx + dx * c.w * 0.3, c.cy + dy * c.h * 0.3], ...simplify(path.map(([a, b]) => cc(a, b)))], { w: 2.6 + R() * 1.6, glow: R() < 0.4 ? 'c' : 'd', startPad: false, power: true });
      }
    }
    // pistes libres pour remplir
    for (let i = 0; i < 900 && traces.length < 520; i++) {
      const c = 1 + Math.floor(R() * (cols - 2)), r = 1 + Math.floor(R() * (rows - 2));
      if (occ[idx(c, r)]) continue;
      const d = Math.floor(R() * 8);
      const path = walk(c, r, mkSched(d, 120), 5 + Math.floor(R() * 45));
      if (path && path.length > 3) addTrace(simplify(path.map(([a, b]) => cc(a, b))), { w: 0.9 + R() * 0.6, glow: R() < 0.35 ? 'c' : R() < 0.08 ? 'p' : 'd', startPad: false });
    }

    // composants CMS (résistances, condensateurs) dans les cases libres
    const smd = [];
    for (let i = 0; i < 4000 && smd.length < 300; i++) {
      const c = 1 + Math.floor(R() * (cols - 3)), r = 1 + Math.floor(R() * (rows - 3));
      const vert = R() < 0.5;
      const c2 = vert ? c : c + 1, r2 = vert ? r + 1 : r;
      if (occ[idx(c, r)] || occ[idx(c2, r2)]) continue;
      occ[idx(c, r)] = 3; occ[idx(c2, r2)] = 3;
      const kind = R() < 0.55 ? 'res' : 'mlcc';
      smd.push({ x: (c + (vert ? 0.5 : 1)) * g, y: (r + (vert ? 1 : 0.5)) * g, vert, kind });
    }
    // vias de couture
    const vias = [];
    for (let r = 2; r < rows - 2; r += 3) for (let c = 2; c < cols - 2; c += 3) if (!occ[idx(c, r)] && R() < 0.22) vias.push(cc(c, r));

    Object.assign(this, { comps, traces, smd, vias, holes, g });
  }

  // ------------------------------------------------------------------ textures de la carte
  _buildBoard() {
    const { W, H, R, comps, traces, smd, vias, holes } = this;
    const K = Math.min(3, 4096 / H);
    const TW = Math.round(W * K), TH = Math.round(H * K);
    const mk = () => { const c = document.createElement('canvas'); c.width = TW; c.height = TH; return c; };
    const A = mk(), E = mk(), B = mk(), M = mk();
    const a = A.getContext('2d'), e = E.getContext('2d'), b = B.getContext('2d'), m = M.getContext('2d');
    for (const x of [a, e, b, m]) { x.setTransform(K, 0, 0, K, 0, 0); x.lineJoin = 'round'; x.lineCap = 'round'; }

    // fond : vernis épargne bleu nuit, fibre de verre
    const grd = a.createLinearGradient(0, 0, W, H);
    grd.addColorStop(0, '#061224'); grd.addColorStop(0.5, '#081a31'); grd.addColorStop(1, '#05101f');
    a.fillStyle = grd; a.fillRect(0, 0, W, H);
    for (let i = 0; i < 14000; i++) {
      a.fillStyle = R() < 0.5 ? `rgba(110,170,255,${R() * 0.045})` : `rgba(0,0,0,${R() * 0.12})`;
      a.fillRect(R() * W, R() * H, 0.3 + R() * 1.4, 0.3 + R() * 1.4);
    }
    // trame de tissage très légère
    a.strokeStyle = 'rgba(120,170,230,0.025)'; a.lineWidth = 0.35;
    for (let x = 0; x < W; x += 1.6) { a.beginPath(); a.moveTo(x, 0); a.lineTo(x, H); a.stroke(); }
    e.fillStyle = '#000'; e.fillRect(0, 0, W, H);
    b.fillStyle = '#000'; b.fillRect(0, 0, W, H);
    m.fillStyle = 'rgb(0,140,0)'; m.fillRect(0, 0, W, H);       // G = rugosité, B = métal

    // plans de masse (cuivre sous vernis), en damier hachuré
    for (let i = 0; i < 5; i++) {
      const x = R() * W * 0.8, y = R() * H * 0.85, w = 50 + R() * 90, h = 40 + R() * 120;
      a.fillStyle = 'rgba(16,48,82,0.35)'; a.fillRect(x, y, w, h);
      b.fillStyle = 'rgba(70,70,70,0.6)'; b.fillRect(x, y, w, h);
    }

    const stroke = (ctx, pts) => { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]); ctx.stroke(); };
    const glowCol = { c: 'rgba(60,175,255,0.95)', p: 'rgba(255,50,140,0.95)', d: 'rgba(40,120,210,0.16)' };

    // isolation autour des pistes (vernis plus sombre)
    a.strokeStyle = 'rgba(2,8,16,0.55)';
    for (const t of traces) { a.lineWidth = t.w + 1.6; stroke(a, t.pts); }
    for (const t of traces) {
      a.strokeStyle = '#0f3a62'; a.lineWidth = t.w; stroke(a, t.pts);
      a.strokeStyle = 'rgba(120,190,255,0.22)'; a.lineWidth = t.w * 0.35; stroke(a, t.pts);
      b.strokeStyle = '#6a6a6a'; b.lineWidth = t.w; stroke(b, t.pts);
      m.strokeStyle = 'rgb(0,95,70)'; m.lineWidth = t.w; stroke(m, t.pts);
      e.strokeStyle = glowCol[t.glow]; e.lineWidth = t.w * (t.glow === 'd' ? 0.7 : 0.55); stroke(e, t.pts);
    }
    const via = (x, y, r, glow) => {
      a.fillStyle = '#c29b4e'; a.beginPath(); a.arc(x, y, r, 0, 7); a.fill();
      a.fillStyle = '#020407'; a.beginPath(); a.arc(x, y, r * 0.45, 0, 7); a.fill();
      b.fillStyle = '#fff'; b.beginPath(); b.arc(x, y, r, 0, 7); b.fill();
      b.fillStyle = '#000'; b.beginPath(); b.arc(x, y, r * 0.45, 0, 7); b.fill();
      m.fillStyle = 'rgb(0,70,255)'; m.beginPath(); m.arc(x, y, r, 0, 7); m.fill();
      if (glow) { e.fillStyle = glow; e.beginPath(); e.arc(x, y, r * 0.9, 0, 7); e.fill(); }
    };
    const viaGlow = { c: 'rgba(150,225,255,1)', p: 'rgba(255,110,180,1)', d: 'rgba(60,140,230,0.35)' };
    for (const t of traces) {
      const end = t.pts[t.pts.length - 1];
      via(end[0], end[1], t.power ? 2.4 : 1.7, viaGlow[t.glow]);
      if (!t.startPad) via(t.pts[0][0], t.pts[0][1], t.power ? 2.4 : 1.7, viaGlow[t.glow]);
    }
    for (const [x, y] of vias) via(x, y, 1.3, R() < 0.3 ? 'rgba(60,150,240,0.4)' : null);

    // pastilles des boîtiers
    const pad = (x, y, w, h, glow) => {
      a.fillStyle = '#c9a457'; a.fillRect(x - w / 2, y - h / 2, w, h);
      b.fillStyle = '#ddd'; b.fillRect(x - w / 2, y - h / 2, w, h);
      m.fillStyle = 'rgb(0,80,255)'; m.fillRect(x - w / 2, y - h / 2, w, h);
      if (glow) { e.fillStyle = glow; e.fillRect(x - w / 2, y - h / 2, w, h); }
    };
    for (const c of comps) {
      for (const p of c.pins) {
        const horiz = p.side === 2 || p.side === 6, [dx, dy] = D8[p.side];
        const glow = c.type === 'soc' ? 'rgba(255,40,110,0.85)' : null;
        pad(p.x + dx * 1.6, p.y + dy * 1.6, horiz ? 1.3 : 3.6, horiz ? 3.6 : 1.3, glow);
      }
      if (c.type === 'cap') { pad(c.cx - c.rr * 0.45, c.cy, 2, 3); pad(c.cx + c.rr * 0.45, c.cy, 2, 3); }
    }
    for (const s of smd) {
      const o = s.kind === 'res' ? 2.1 : 1.7;
      if (s.vert) { pad(s.x, s.y - o, 2.2, 1.4); pad(s.x, s.y + o, 2.2, 1.4); }
      else { pad(s.x - o, s.y, 1.4, 2.2); pad(s.x + o, s.y, 1.4, 2.2); }
    }
    // trous de fixation
    for (const [x, y] of holes) {
      a.fillStyle = '#b8954a'; a.beginPath(); a.arc(x, y, 7.5, 0, 7); a.fill();
      m.fillStyle = 'rgb(0,60,255)'; m.beginPath(); m.arc(x, y, 7.5, 0, 7); m.fill();
      b.fillStyle = '#fff'; b.beginPath(); b.arc(x, y, 7.5, 0, 7); b.fill();
      e.strokeStyle = 'rgba(60,170,255,0.5)'; e.lineWidth = 0.6; e.beginPath(); e.arc(x, y, 8.6, 0, 7); e.stroke();
    }

    // sérigraphie
    const ink = 'rgba(205,220,235,0.55)';
    a.strokeStyle = ink; a.fillStyle = ink; a.lineWidth = 0.45;
    b.strokeStyle = 'rgba(255,255,255,0.18)'; b.lineWidth = 0.45;
    const counts = {};
    const pre = { soc: 'U', mem: 'U', qfp: 'U', soic: 'U', cap: 'C', toroid: 'L', inductor: 'L', header: 'J', crystal: 'Y', led: 'D', heatsink: 'HS' };
    a.font = '600 3.3px Helvetica, Arial, sans-serif'; a.textBaseline = 'bottom';
    for (const c of comps) {
      const o = c.pins.length ? 4.5 : 2;
      const x = c.cx - c.w / 2 - o, y = c.cy - c.h / 2 - o, w = c.w + o * 2, h = c.h + o * 2;
      if (c.type === 'cap') { a.beginPath(); a.arc(c.cx, c.cy, c.rr + 1.2, 0, 7); a.stroke(); }
      else { a.strokeRect(x, y, w, h); b.strokeRect(x, y, w, h); }
      if (c.pins.length) { a.beginPath(); a.arc(x + 2, y + 2, 0.8, 0, 7); a.fill(); }
      const p = pre[c.type] || 'X';
      counts[p] = (counts[p] || 0) + 1;
      c.ref = p + counts[p];
      a.fillText(c.ref, x, y - 0.6);
    }
    a.font = '600 2.2px Helvetica, Arial, sans-serif'; a.textBaseline = 'middle';
    let rc = 1, cc2 = 1;
    for (const s of smd) {
      if (R() < 0.35) a.fillText(s.kind === 'res' ? 'R' + rc : 'C' + (100 + cc2), s.x + (s.vert ? 2 : -3), s.y + (s.vert ? 0 : -3));
      if (s.kind === 'res') rc++; else cc2++;
    }
    a.font = '700 5px Helvetica, Arial, sans-serif'; a.textBaseline = 'alphabetic';
    a.fillText('AURA-TRONIC  REV 0.07', 26, H - 6);
    a.font = '600 3.2px Helvetica, Arial, sans-serif';
    a.fillText('MB-007  •  2026-11  •  6 LAYERS  •  94V-0', 26, H - 13);
    a.save(); a.translate(W - 6, H - 30); a.rotate(-Math.PI / 2); a.fillText('Q-LAB  //  DO NOT OPEN', 0, 0); a.restore();
    // mires de calage
    for (const [x, y] of [[26, 26], [W - 26, H - 30], [W - 26, 26]]) {
      a.fillStyle = '#cfa75a'; a.beginPath(); a.arc(x, y, 1.6, 0, 7); a.fill();
      a.strokeStyle = 'rgba(0,0,0,0.6)'; a.lineWidth = 1.2; a.beginPath(); a.arc(x, y, 3.2, 0, 7); a.stroke();
    }
    // halo rose sous le processeur
    const s = this.soc;
    const hg = e.createRadialGradient(s.cx, s.cy, s.w * 0.3, s.cx, s.cy, s.w * 0.75);
    hg.addColorStop(0, 'rgba(255,40,120,0.0)'); hg.addColorStop(0.7, 'rgba(255,40,120,0.25)'); hg.addColorStop(1, 'rgba(255,40,120,0)');
    e.fillStyle = hg; e.fillRect(s.cx - s.w, s.cy - s.h, s.w * 2, s.h * 2);

    const aniso = this.renderer.capabilities.getMaxAnisotropy();
    const Al = mk(), al = Al.getContext('2d');
    const base = Math.round(255 * this.opts.substrate);
    al.fillStyle = `rgb(${base},${base},${base})`; al.fillRect(0, 0, TW, TH);
    al.globalCompositeOperation = 'lighter'; al.drawImage(B, 0, 0); al.drawImage(B, 0, 0);
    const tex = (c, srgb) => { const t = new THREE.CanvasTexture(c); if (srgb) t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = aniso; return t; };
    const mat = this.boardMat = new THREE.MeshStandardMaterial({
      map: tex(A, true), emissiveMap: tex(E, true), emissive: 0xffffff, emissiveIntensity: 1.25,
      alphaMap: tex(Al), transparent: true, depthWrite: true,
      bumpMap: tex(B), bumpScale: 2.2, roughnessMap: tex(M), metalnessMap: tex(M), roughness: 1, metalness: 1,
    });
    this.boardU = { uReveal: { value: 0 }, uSoc: { value: new THREE.Vector2(s.cx / W, 1 - s.cy / H) }, uSize: { value: new THREE.Vector2(W, H) }, uTime: { value: 0 } };
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, this.boardU);
      sh.fragmentShader = 'uniform float uReveal; uniform vec2 uSoc; uniform vec2 uSize; uniform float uTime;\n' +
        sh.fragmentShader.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
          float dSoc = length((vEmissiveMapUv - uSoc) * uSize);
          float front = 1.0 - smoothstep(uReveal - 70.0, uReveal, dSoc);
          float wave = exp(-pow((dSoc - uReveal + 20.0) / 18.0, 2.0)) * 2.5;
          float breathe = 0.82 + 0.18 * sin(uTime * 1.7 - dSoc * 0.045);
          totalEmissiveRadiance *= front * breathe + wave * step(0.001, uReveal) * (1.0 - step(2000.0, uReveal));`);
    };
    const board = new THREE.Mesh(new THREE.PlaneGeometry(W, H), mat);
    board.position.z = this.bz;
    board.receiveShadow = true;
    this.scene.add(board);
    // tranche de la carte (épaisseur 1,6 mm)
  }

  // ------------------------------------------------------------------ composants en relief
  _labelTex(lines, opts = {}) {
    const c = document.createElement('canvas'); c.width = opts.w || 256; c.height = opts.h || 256;
    const x = c.getContext('2d');
    x.fillStyle = opts.bg || '#0c0e11'; x.fillRect(0, 0, c.width, c.height);
    // grain du plastique
    for (let i = 0; i < 1500; i++) { x.fillStyle = `rgba(255,255,255,${Math.random() * 0.025})`; x.fillRect(Math.random() * c.width, Math.random() * c.height, 1, 1); }
    x.fillStyle = opts.fg || 'rgba(200,205,215,0.7)';
    x.textAlign = 'center'; x.textBaseline = 'middle';
    const fs = opts.fs || c.height / 7;
    lines.forEach((l, i) => { x.font = `${i === 0 ? 700 : 500} ${fs * (i === 0 ? 1.15 : 0.9)}px Helvetica, Arial, sans-serif`; x.fillText(l, c.width / 2, c.height / 2 + (i - (lines.length - 1) / 2) * fs * 1.35); });
    if (opts.dot) { x.beginPath(); x.arc(c.width * 0.13, c.height * 0.13, c.width * 0.04, 0, 7); x.fillStyle = 'rgba(0,0,0,0.6)'; x.fill(); x.strokeStyle = 'rgba(255,255,255,0.08)'; x.stroke(); }
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
    return t;
  }

  _buildComponents() {
    const { W, H, R, bz, comps, smd, holes } = this;
    const S = this.scene;
    const wx = (x) => x - W / 2, wy = (y) => H / 2 - y;
    const shadow = (o) => { o.castShadow = true; o.receiveShadow = true; return o; };
    const plastic = new THREE.MeshStandardMaterial({ color: 0x0c0e11, roughness: 0.62, metalness: 0.05 });
    const tin = new THREE.MeshStandardMaterial({ color: 0xd2d5da, roughness: 0.28, metalness: 1 });
    const gold = new THREE.MeshStandardMaterial({ color: 0xe0b45a, roughness: 0.25, metalness: 1 });
    const copper = new THREE.MeshStandardMaterial({ color: 0xc8743a, roughness: 0.3, metalness: 1 });
    const alu = new THREE.MeshStandardMaterial({ color: 0xc8ccd2, roughness: 0.32, metalness: 1 });
    const anod = new THREE.MeshStandardMaterial({ color: 0x1a2a3e, roughness: 0.38, metalness: 0.85 });
    const box = new THREE.BoxGeometry(1, 1, 1);
    const pinMats = [];
    const m4 = new THREE.Matrix4(), qI = new THREE.Quaternion(), v = new THREE.Vector3(), sc = new THREE.Vector3();
    const partNo = () => 'AT' + Math.floor(100 + R() * 900) + String.fromCharCode(65 + Math.floor(R() * 26));
    const dateCode = () => String(2400 + Math.floor(R() * 260));
    const chipBody = (c, hgt, lift, labelLines, opts = {}) => {
      const top = new THREE.MeshStandardMaterial({ map: this._labelTex(labelLines, { dot: true, ...opts }), roughness: 0.55, metalness: 0.05 });
      const mesh = shadow(new THREE.Mesh(box, [plastic, plastic, plastic, plastic, top, plastic]));
      mesh.scale.set(c.w, c.h, hgt);
      mesh.position.set(wx(c.cx), wy(c.cy), bz + lift + hgt / 2);
      S.add(mesh);
      return mesh;
    };
    const gullPins = (c, bodyH, lift) => {
      for (const p of c.pins) {
        const horiz = p.side === 2 || p.side === 6, [dx, dy] = D8[p.side];
        // pied posé sur la pastille
        v.set(wx(p.x + dx * 1.9), wy(p.y + dy * 1.9), bz + 0.25);
        sc.set(horiz ? 0.75 : 2.2, horiz ? 2.2 : 0.75, 0.45);
        pinMats.push(m4.clone().compose(v, qI, sc));
        // épaule qui remonte dans le boîtier
        v.set(wx(p.x + dx * 0.55), wy(p.y + dy * 0.55), bz + lift + bodyH * 0.35);
        sc.set(horiz ? 0.75 : 1.4, horiz ? 1.4 : 0.75, lift + 0.6);
        pinMats.push(m4.clone().compose(v, qI, sc));
      }
    };

    for (const c of comps) {
      const X = wx(c.cx), Y = wy(c.cy);
      switch (c.type) {
        case 'soc': {
          // substrat + capot métallique avec puce lumineuse
          const sub = shadow(new THREE.Mesh(box, new THREE.MeshStandardMaterial({ color: 0x0a1a24, roughness: 0.45, metalness: 0.2 })));
          sub.scale.set(c.w - 6, c.h - 6, 2.4); sub.position.set(X, Y, bz + 1.2 + 1.2); S.add(sub);
          gullPins(c, 2.4, 1.0);
          const lidW = c.w * 0.7;
          const dc = document.createElement('canvas'); dc.width = dc.height = 512;
          const d = dc.getContext('2d');
          d.fillStyle = '#000'; d.fillRect(0, 0, 512, 512);
          d.strokeStyle = 'rgba(70,190,255,0.9)'; d.lineWidth = 2;
          for (let i = 0; i < 64; i++) {                       // pistes qui rayonnent depuis le cœur
            const ang = (i / 64) * Math.PI * 2, r0 = 60, r1 = 120 + R() * 110;
            d.beginPath(); d.moveTo(256 + Math.cos(ang) * r0, 256 + Math.sin(ang) * r0);
            const mid = r0 + (r1 - r0) * 0.5;
            const a2 = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4);
            d.lineTo(256 + Math.cos(ang) * mid, 256 + Math.sin(ang) * mid);
            d.lineTo(256 + Math.cos(ang) * mid + Math.cos(a2) * (r1 - mid), 256 + Math.sin(ang) * mid + Math.sin(a2) * (r1 - mid));
            d.stroke();
            d.fillStyle = 'rgba(160,230,255,1)'; d.beginPath(); d.arc(256 + Math.cos(ang) * mid + Math.cos(a2) * (r1 - mid), 256 + Math.sin(ang) * mid + Math.sin(a2) * (r1 - mid), 3, 0, 7); d.fill();
          }
          const cg = d.createRadialGradient(256, 256, 10, 256, 256, 90);
          cg.addColorStop(0, 'rgba(220,250,255,1)'); cg.addColorStop(0.4, 'rgba(60,190,255,0.9)'); cg.addColorStop(1, 'rgba(0,80,200,0)');
          d.fillStyle = cg; d.fillRect(150, 150, 212, 212);
          d.strokeStyle = 'rgba(150,230,255,1)'; d.lineWidth = 3; d.strokeRect(206, 206, 100, 100);
          d.font = '700 26px Helvetica, Arial'; d.fillStyle = 'rgba(120,210,255,0.5)'; d.textAlign = 'center';
          d.fillText('AURA  A7', 256, 440); d.font = '500 16px Helvetica, Arial'; d.fillText('007-QX  ' + dateCode(), 256, 466);
          const dieTex = new THREE.CanvasTexture(dc); dieTex.colorSpace = THREE.SRGBColorSpace; dieTex.anisotropy = 8;
          this.lidMat = new THREE.MeshStandardMaterial({ color: 0x1c3550, roughness: 0.22, metalness: 0.9, emissive: 0xffffff, emissiveMap: dieTex, emissiveIntensity: 1.4 });
          const lid = shadow(new THREE.Mesh(box, [anod, anod, anod, anod, this.lidMat, anod]));
          lid.scale.set(lidW, lidW, 3.6); lid.position.set(X, Y, bz + 3.6 + 1.8); S.add(lid);
          // petits condensateurs de découplage sur le substrat
          for (let i = 0; i < 16; i++) {
            const side = i % 4, o = (Math.floor(i / 4) - 1.5) * 9;
            const e = (c.w - 6) / 2 - 4;
            const px = side === 0 ? e : side === 1 ? -e : o, py = side === 2 ? e : side === 3 ? -e : o;
            const cap = shadow(new THREE.Mesh(box, new THREE.MeshStandardMaterial({ color: 0x7a5a3a, roughness: 0.5 })));
            cap.scale.set(side < 2 ? 1.4 : 2.8, side < 2 ? 2.8 : 1.4, 1.2); cap.position.set(X + px, Y + py, bz + 3.6 + 0.6); S.add(cap);
          }
          break;
        }
        case 'mem': chipBody(c, 2.6, 0.8, ['AT-RAM', '16Gb LPDDR6', dateCode()]); gullPins(c, 2.6, 0.8); break;
        case 'qfp': chipBody(c, 3.0, 0.9, [partNo(), 'ARM-M7', dateCode()]); gullPins(c, 3.0, 0.9); break;
        case 'soic': {
          const lt = c.rot ? ['', partNo(), ''] : [partNo(), dateCode()];
          const m = chipBody(c, 2.2, 0.7, lt, { w: c.rot ? 128 : 256, h: c.rot ? 256 : 128, fs: 26 });
          gullPins(c, 2.2, 0.7);
          break;
        }
        case 'heatsink': {
          chipBody({ ...c, w: c.w - 10, h: c.h - 10 }, 1.6, 0.6, ['']);
          const base = shadow(new THREE.Mesh(box, anod)); base.scale.set(c.w, c.h, 3); base.position.set(X, Y, bz + 2.2 + 1.5); S.add(base);
          const n = 11, fh = 20;
          for (let i = 0; i < n; i++) {
            const f = shadow(new THREE.Mesh(box, anod));
            f.scale.set(1.5, c.h, fh); f.position.set(X - c.w / 2 + 1 + i * ((c.w - 2) / (n - 1)), Y, bz + 5.2 + fh / 2); S.add(f);
          }
          break;
        }
        case 'cap': {
          const sideC = document.createElement('canvas'); sideC.width = 256; sideC.height = 64;
          const sx = sideC.getContext('2d');
          const sleeve = R() < 0.5 ? '#0b1626' : '#101013';
          sx.fillStyle = sleeve; sx.fillRect(0, 0, 256, 64);
          sx.fillStyle = '#8a95a8'; sx.fillRect(0, 0, 44, 64);
          sx.fillStyle = sleeve; for (let k = 0; k < 4; k++) sx.fillRect(14, 6 + k * 15, 16, 4);
          sx.fillStyle = 'rgba(200,210,225,0.7)'; sx.font = '600 12px Helvetica'; sx.fillText('470µF 16V', 80, 38);
          const st = new THREE.CanvasTexture(sideC); st.colorSpace = THREE.SRGBColorSpace;
          const topC = document.createElement('canvas'); topC.width = topC.height = 128;
          const tx = topC.getContext('2d');
          const tg = tx.createRadialGradient(64, 64, 4, 64, 64, 64); tg.addColorStop(0, '#e6e8ec'); tg.addColorStop(1, '#9aa0a8');
          tx.fillStyle = tg; tx.fillRect(0, 0, 128, 128);
          tx.strokeStyle = 'rgba(40,45,55,0.8)'; tx.lineWidth = 4;
          tx.beginPath(); tx.moveTo(64, 20); tx.lineTo(64, 108); tx.moveTo(20, 64); tx.lineTo(108, 64); tx.stroke();
          const tt = new THREE.CanvasTexture(topC); tt.colorSpace = THREE.SRGBColorSpace;
          const geo = new THREE.CylinderGeometry(c.rr, c.rr, c.hh, 40, 1);
          const cyl = shadow(new THREE.Mesh(geo, [
            new THREE.MeshStandardMaterial({ map: st, roughness: 0.35, metalness: 0.1 }),
            new THREE.MeshStandardMaterial({ map: tt, roughness: 0.3, metalness: 1 }),
            plastic,
          ]));
          cyl.rotation.x = Math.PI / 2; cyl.rotation.y = R() * Math.PI * 2;
          cyl.position.set(X, Y, bz + c.hh / 2 + 0.6); S.add(cyl);
          const ring = new THREE.Mesh(new THREE.TorusGeometry(c.rr * 0.97, 0.45, 8, 40), alu);
          ring.position.set(X, Y, bz + c.hh + 0.4); S.add(ring);
          break;
        }
        case 'toroid': {
          const g = new THREE.Group();
          const core = shadow(new THREE.Mesh(new THREE.TorusGeometry(c.rr, c.t * 0.82, 20, 64), new THREE.MeshStandardMaterial({ color: 0x23302a, roughness: 0.7 })));
          const wire = shadow(new THREE.Mesh(new THREE.TubeGeometry(new TorusHelix(c.rr, c.t, 34), 34 * 18, 0.62, 6, true), copper));
          g.add(core, wire);
          if (c.up) { g.rotation.x = Math.PI / 2; g.position.set(X, Y, bz + c.rr + c.t + 0.5); }
          else g.position.set(X, Y, bz + c.t + 0.5);
          g.rotation.z = (R() - 0.5) * 0.2;
          S.add(g);
          break;
        }
        case 'inductor': {
          const m = chipBody(c, 9, 0.2, ['220'], { bg: '#26282c', fg: 'rgba(230,230,230,0.6)', fs: 60 });
          m.material[4].roughness = 0.85;
          break;
        }
        case 'header': {
          const m = shadow(new THREE.Mesh(box, plastic)); m.scale.set(c.w, c.h, 7); m.position.set(X, Y, bz + 3.5); S.add(m);
          for (let i = 0; i < 10; i++) for (let j = 0; j < 2; j++) {
            const p = shadow(new THREE.Mesh(box, gold)); p.scale.set(1.1, 1.1, 13);
            p.position.set(X + (j - 0.5) * 5, Y + (i - 4.5) * 5, bz + 6.5); S.add(p);
          }
          break;
        }
        case 'crystal': {
          const cap = shadow(new THREE.Mesh(new THREE.CapsuleGeometry(3.4, 10, 8, 20), tin));
          cap.rotation.z = Math.PI / 2; cap.scale.set(1, 1, 0.75); cap.position.set(X, Y, bz + 2.8); S.add(cap);
          break;
        }
        case 'led': {
          const body = shadow(new THREE.Mesh(box, new THREE.MeshStandardMaterial({ color: 0xeeeeee, roughness: 0.4 })));
          body.scale.set(4.2, 2.6, 1.1); body.position.set(X, Y, bz + 0.6); S.add(body);
          const lm = new THREE.MeshStandardMaterial({ color: c.color, emissive: c.color, emissiveIntensity: 3, roughness: 0.2 });
          const lens = new THREE.Mesh(box, lm); lens.scale.set(3, 2, 0.8); lens.position.set(X, Y, bz + 1.5); S.add(lens);
          const pl = new THREE.PointLight(c.color, 0, 40, 2); pl.position.set(X, Y, bz + 4); S.add(pl);
          (this.leds = this.leds || []).push({ mat: lm, light: pl, ph: R() * 10, f: 0.6 + R() * 2.5, kind: Math.floor(R() * 3) });
          break;
        }
      }
    }

    // pattes (instanciées)
    const pins = new THREE.InstancedMesh(box, tin, pinMats.length);
    pinMats.forEach((mm, i) => pins.setMatrixAt(i, mm));
    pins.castShadow = true; pins.receiveShadow = true;
    S.add(pins);

    // composants CMS instanciés : corps + terminaisons étamées
    const bodies = new THREE.InstancedMesh(box, new THREE.MeshStandardMaterial({ roughness: 0.55, metalness: 0.05 }), smd.length);
    const ends = new THREE.InstancedMesh(box, tin, smd.length * 2);
    const col = new THREE.Color();
    smd.forEach((s, i) => {
      const res = s.kind === 'res';
      const L = res ? 4 : 3.2, Wd = res ? 2 : 1.6, Ht = res ? 0.9 : 1.3;
      v.set(wx(s.x), wy(s.y), bz + Ht / 2 + 0.15);
      sc.set(s.vert ? Wd : L - 1.2, s.vert ? L - 1.2 : Wd, Ht);
      bodies.setMatrixAt(i, m4.compose(v, qI, sc));
      bodies.setColorAt(i, res ? col.set(0x15171a) : col.setHSL(0.08, 0.35, 0.28 + R() * 0.1));
      for (let k = 0; k < 2; k++) {
        const o = (k ? 1 : -1) * (L / 2 - 0.4);
        v.set(wx(s.x + (s.vert ? 0 : o)), wy(s.y + (s.vert ? o : 0)), bz + Ht / 2 + 0.15);
        sc.set(s.vert ? Wd : 0.8, s.vert ? 0.8 : Wd, Ht + 0.05);
        ends.setMatrixAt(i * 2 + k, m4.compose(v, qI, sc));
      }
    });
    bodies.castShadow = ends.castShadow = true; bodies.receiveShadow = true;
    S.add(bodies, ends);

    // vis de fixation
    for (const [x, y] of holes) {
      const head = shadow(new THREE.Mesh(new THREE.CylinderGeometry(5.2, 5.6, 2.6, 32), alu));
      head.rotation.x = Math.PI / 2; head.position.set(wx(x), wy(y), bz + 1.3); S.add(head);
      const slotM = new THREE.MeshStandardMaterial({ color: 0x050505, roughness: 0.9 });
      const rot = R() * Math.PI;
      for (let k = 0; k < 2; k++) {
        const sl = new THREE.Mesh(box, slotM); sl.scale.set(7, 1.1, 0.4);
        sl.rotation.z = rot + k * Math.PI / 2; sl.position.set(wx(x), wy(y), bz + 2.65); S.add(sl);
      }
    }
  }

  // ------------------------------------------------------------------ parois du boîtier
  _buildCavity() {
    const { W, H, bz } = this;
    const depth = -bz;
    // aluminium brossé (stries dans le sens de la profondeur)
    const brushed = (vertical) => {
      const c = document.createElement('canvas'); c.width = c.height = 256;
      const x = c.getContext('2d');
      x.fillStyle = '#3a4048'; x.fillRect(0, 0, 256, 256);
      for (let i = 0; i < 256; i++) {
        x.fillStyle = `rgba(${Math.random() < 0.5 ? '255,255,255' : '0,0,0'},${Math.random() * 0.07})`;
        if (vertical) x.fillRect(i, 0, 1, 256); else x.fillRect(0, i, 256, 1);
      }
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
    };
    // reflet de la lueur de la carte au pied des parois ; "at" = côté de la texture qui touche la carte
    const glow = (at) => {
      const c = document.createElement('canvas'); c.width = c.height = 128;
      const x = c.getContext('2d');
      const v = at === 'u0' ? [0, 0, 128, 0] : at === 'u1' ? [128, 0, 0, 0] : at === 'v0' ? [0, 128, 0, 0] : [0, 0, 0, 128];
      const gr = x.createLinearGradient(...v);
      gr.addColorStop(0, 'rgba(70,150,255,1)'); gr.addColorStop(0.18, 'rgba(40,100,220,0.45)'); gr.addColorStop(0.6, 'rgba(10,30,80,0.08)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
      x.fillStyle = '#000'; x.fillRect(0, 0, 128, 128); x.fillStyle = gr; x.fillRect(0, 0, 128, 128);
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
    };
    const add = (w, h, rx, ry, px, py, at, vertical) => {
      const mat = new THREE.MeshStandardMaterial({
        map: brushed(vertical), roughness: 0.48, metalness: 0.55,
        emissive: 0xffffff, emissiveMap: glow(at), emissiveIntensity: 0.55,
      });
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
      m.rotation.set(rx, ry, 0); m.position.set(px, py, bz / 2); m.receiveShadow = true;
      this.scene.add(m);
      (this.wallMats = this.wallMats || []).push(mat);
    };
    // gauche : u=1 côté carte ; droite : u=0 ; bas : v=1 ; haut : v=0 (en coordonnées de texture, v=0 en bas)
    add(depth, H, 0, Math.PI / 2, -W / 2, 0, 'u1', false);
    add(depth, H, 0, -Math.PI / 2, W / 2, 0, 'u0', false);
    add(W, depth, -Math.PI / 2, 0, 0, -H / 2, 'v1', true);
    add(W, depth, Math.PI / 2, 0, 0, H / 2, 'v0', true);
    // liseré de la découpe de l'écran
    const rim = new THREE.MeshStandardMaterial({ color: 0x9aa3ad, roughness: 0.25, metalness: 1 });
    const r = 1.6;
    [[W, r, 0, H / 2 - r / 2], [W, r, 0, -H / 2 + r / 2], [r, H, W / 2 - r / 2, 0], [r, H, -W / 2 + r / 2, 0]].forEach(([w, h, px, py]) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, 3), rim); m.position.set(px, py, -1.5); m.visible = this.opts.windowTilt; this.scene.add(m);
    });
    // fines bandes en saillie sur les parois (cadre interne) pour accrocher la lumière
    const ledge = new THREE.MeshStandardMaterial({ color: 0x2a2f36, roughness: 0.35, metalness: 0.9 });
    for (const z of [bz * 0.35, bz * 0.72]) {
      [[W, 3, 0, H / 2 - 1.5], [W, 3, 0, -H / 2 + 1.5], [3, H, W / 2 - 1.5, 0], [3, H, -W / 2 + 1.5, 0]].forEach(([w, h, px, py]) => {
        const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, 2), ledge); m.position.set(px, py, z); m.receiveShadow = true; m.visible = this.opts.windowTilt; this.scene.add(m);
      });
    }
  }

  // ------------------------------------------------------------------ couches internes du circuit
  // Couches de cuivre empilées sous la carte translucide : chacune est à une profondeur
  // différente, donc elles glissent de quelques points les unes par rapport aux autres.
  _buildInnerLayers() {
    const { W, H, bz } = this;
    const n = this.opts.layers, gap = this.opts.layerGap;
    if (!n) return;
    const tints = [[80, 190, 255], [70, 130, 255], [140, 90, 255], [60, 200, 220]];
    this.innerMats = [];
    for (let L = 0; L < n; L++) {
      const c = this._innerCanvas(L, tints[L % tints.length]);
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
      const mat = new THREE.MeshBasicMaterial({ map: t, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 1 });
      mat.userData.base = 1.25 - L * 0.28;
      const M = this.layerPad;      // marge : les bords restent couverts quand la couche glisse
      const m = new THREE.Mesh(new THREE.PlaneGeometry(W + 2 * M, H + 2 * M), mat);
      m.position.z = bz - (L + 1) * gap;
      this.scene.add(m);
      this.innerMats.push(mat);
      (this.innerLayers = this.innerLayers || []).push(m);
    }
    // fond et parois sous la carte
    const bottomZ = bz - (n + 1) * gap;
    const dark = new THREE.MeshStandardMaterial({ color: 0x05080e, roughness: 0.6, metalness: 0.4 });
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(W, H), dark);
    floor.position.z = bottomZ; this.scene.add(floor);
    const d = bz - bottomZ, zc = (bz + bottomZ) / 2;
    [[d, H, 0, Math.PI / 2, -W / 2, 0], [d, H, 0, -Math.PI / 2, W / 2, 0], [W, d, -Math.PI / 2, 0, 0, -H / 2], [W, d, Math.PI / 2, 0, 0, H / 2]]
      .forEach(([w, h, rx, ry, px, py]) => {
        const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), dark);
        m.rotation.set(rx, ry, 0); m.position.set(px, py, zc); this.scene.add(m);
      });
  }

  get layerPad() { return 48; }

  _innerCanvas(L, [r, g0, b]) {
    const M = this.layerPad, W = this.W + 2 * M, H = this.H + 2 * M;
    const R = mulberry32(this.opts.seed * 131 + L * 977 + 3);
    const K = 2, c = document.createElement('canvas');
    c.width = Math.round(W * K); c.height = Math.round(H * K);
    const x = c.getContext('2d');
    x.fillStyle = '#000'; x.fillRect(0, 0, c.width, c.height);
    x.setTransform(K, 0, 0, K, 0, 0); x.lineJoin = 'round'; x.lineCap = 'round';
    const g = 6, cols = Math.floor(W / g), rows = Math.floor(H / g);
    const occ = new Uint8Array(cols * rows);
    const free = (cc, rr) => cc > 0 && rr > 0 && cc < cols - 1 && rr < rows - 1 && !occ[rr * cols + cc];
    const main = L % 2 ? 0 : 2;                         // couches alternées : bus horizontaux / verticaux
    const ends = [];
    for (let k = 0; k < 140; k++) {
      const c0 = 1 + Math.floor(R() * (cols - 2)), r0 = 1 + Math.floor(R() * (rows - 2));
      let d0 = R() < 0.7 ? main : Math.floor(R() * 8);
      if (R() < 0.5) d0 = (d0 + 4) % 8;
      const width = R() < 0.15 ? 2.4 : 0.8 + R() * 0.7;
      const count = 1 + Math.floor(R() * 7);             // traces parallèles d'un même bus
      const sched = []; let d = d0, next = 4 + Math.floor(R() * 14);
      for (let i = 0; i < 160; i++) {
        if (i === next) { d = (d + (R() < 0.5 ? 1 : 7)) % 8; if (Math.min((d - d0 + 8) % 8, (d0 - d + 8) % 8) > 1) d = d0; next = i + 4 + Math.floor(R() * 18); }
        sched.push(d);
      }
      const len = 10 + Math.floor(R() * 70);
      const [px, py] = D8[(d0 + 2) % 8];
      for (let j = 0; j < count; j++) {
        let cc = c0 + px * j * 2, rr = r0 + py * j * 2;
        if (!free(cc, rr)) continue;
        occ[rr * cols + cc] = 1;
        const pts = [[(cc + 0.5) * g, (rr + 0.5) * g]];
        for (let i = 0; i < len - j; i++) {
          const [dx, dy] = D8[sched[i]];
          if (!free(cc + dx, rr + dy)) break;
          cc += dx; rr += dy; occ[rr * cols + cc] = 1;
          pts.push([(cc + 0.5) * g, (rr + 0.5) * g]);
        }
        if (pts.length < 3) continue;
        const a = 0.35 + R() * 0.45;
        x.strokeStyle = `rgba(${r},${g0},${b},${a * 0.35})`; x.lineWidth = width * 2.6;
        x.beginPath(); pts.forEach(([X, Y], i) => (i ? x.lineTo(X, Y) : x.moveTo(X, Y))); x.stroke();
        x.strokeStyle = `rgba(${r},${g0},${b},${a})`; x.lineWidth = width;
        x.beginPath(); pts.forEach(([X, Y], i) => (i ? x.lineTo(X, Y) : x.moveTo(X, Y))); x.stroke();
        ends.push(pts[0], pts[pts.length - 1]);
      }
    }
    for (const [X, Y] of ends) {
      x.fillStyle = `rgba(${Math.min(255, r + 80)},${Math.min(255, g0 + 60)},255,0.9)`;
      x.beginPath(); x.arc(X, Y, 1.4, 0, 7); x.fill();
    }
    // vias traversants : alignés sur ceux de la carte, ils relient visuellement les couches
    x.fillStyle = `rgba(${r},${g0},${b},0.8)`;
    for (const [X, Y] of this.vias) { if (R() < 0.6) { x.beginPath(); x.arc(X + M, Y + M, 1.1, 0, 7); x.fill(); } }
    for (const t of this.traces) if (t.glow !== 'd' && R() < 0.5) {
      const [X, Y] = t.pts[t.pts.length - 1]; x.beginPath(); x.arc(X + M, Y + M, 1.2, 0, 7); x.fill();
    }
    return c;
  }

  // ------------------------------------------------------------------ lumières
  _buildLights() {
    const { W, H, bz, soc } = this;
    const S = this.scene;
    S.add(new THREE.HemisphereLight(0x9cc4ff, 0x05080f, 0.12));
    const dl = this.sun = new THREE.DirectionalLight(0xe6efff, 1.35);
    dl.castShadow = true;
    dl.shadow.mapSize.set(2048, 2048);
    const ext = Math.max(W, H) / 2 + 30;
    Object.assign(dl.shadow.camera, { left: -ext, right: ext, top: ext, bottom: -ext, near: 100, far: 2000 });
    dl.shadow.bias = -0.0004; dl.shadow.normalBias = 0.4;
    dl.target.position.set(0, 0, bz);
    S.add(dl, dl.target);
    this.socLight = new THREE.PointLight(0x2fa8ff, 9000, 260, 2);
    this.socLight.position.set(soc.cx - W / 2, H / 2 - soc.cy, bz + 32);
    S.add(this.socLight);
    const other = this.comps.find((c) => c.type === 'qfp') || soc;
    this.pinkLight = new THREE.PointLight(0xff2a7a, 3500, 180, 2);
    this.pinkLight.position.set(other.cx - W / 2, H / 2 - other.cy, bz + 26);
    S.add(this.pinkLight);
  }

  // ------------------------------------------------------------------ impulsions de signal
  _buildPulses() {
    const P = 110, N = 12;
    this.trail = N;
    const pos = new Float32Array(P * N * 3), alpha = new Float32Array(P * N), size = new Float32Array(P * N), color = new Float32Array(P * N * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(alpha, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    geo.setAttribute('aColor', new THREE.BufferAttribute(color, 3).setUsage(THREE.DynamicDrawUsage));
    for (let i = 0; i < P; i++) for (let k = 0; k < N; k++) size[i * N + k] = k === 0 ? 7 : 4.5 * (1 - k / N) + 1.2;
    this.pulseU = { uScale: { value: 1 } };
    const mat = new THREE.ShaderMaterial({
      uniforms: this.pulseU, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `attribute float aAlpha; attribute float aSize; attribute vec3 aColor; varying float vA; varying vec3 vC; uniform float uScale;
        void main(){ vA=aAlpha; vC=aColor; vec4 mv=modelViewMatrix*vec4(position,1.0); gl_Position=projectionMatrix*mv; gl_PointSize = aAlpha > 0.001 ? uScale*aSize/(-mv.z) : 0.0; }`,
      fragmentShader: `varying float vA; varying vec3 vC;
        void main(){ float d=length(gl_PointCoord-0.5); float a=1.0-smoothstep(0.0,0.5,d); a*=a; gl_FragColor=vec4(vC*a*vA*2.2, 1.0); }`,
    });
    this.pulseGeo = geo;
    const pts = new THREE.Points(geo, mat); pts.frustumCulled = false; pts.renderOrder = 2;
    this.scene.add(pts);
    this.socTraces = this.traces.filter((t) => t.fromSoc);
    this.glowTraces = this.traces.filter((t) => t.glow !== 'd' && t.total > 25);
    this.pulses = Array.from({ length: P }, () => ({ alive: false, wait: this.R() * 2 }));
  }
  _spawn(p) {
    const R = this.R;
    const pool = R() < 0.6 && this.socTraces.length ? this.socTraces : this.glowTraces;
    const t = pool[Math.floor(R() * pool.length)];
    p.t = t; p.alive = true;
    p.dir = pool === this.socTraces ? 1 : (R() < 0.5 ? 1 : -1);
    p.s = p.dir > 0 ? 0 : t.total;
    p.speed = 70 + R() * 130;
    p.col = t.glow === 'p' ? PINK : R() < 0.15 ? WHITE : CYAN;
    p.fade = 0;
  }
  _pointAt(t, s, out) {
    s = Math.max(0, Math.min(t.total, s));
    const L = t.lens; let i = 1;
    while (i < L.length - 1 && L[i] < s) i++;
    const a = t.pts[i - 1], b = t.pts[i], f = (s - L[i - 1]) / ((L[i] - L[i - 1]) || 1);
    out[0] = a[0] + (b[0] - a[0]) * f; out[1] = a[1] + (b[1] - a[1]) * f;
    return out;
  }
  _updatePulses(dt) {
    const { W, H, bz, trail: N } = this;
    const pos = this.pulseGeo.attributes.position.array, al = this.pulseGeo.attributes.aAlpha.array, co = this.pulseGeo.attributes.aColor.array;
    const tmp = [0, 0];
    const sx = this.soc.cx, sy = this.soc.cy;
    this.pulses.forEach((p, i) => {
      if (!p.alive) {
        p.wait -= dt;
        for (let k = 0; k < N; k++) al[i * N + k] = 0;
        if (p.wait <= 0 && this.revealR > 60) this._spawn(p);
        return;
      }
      p.s += p.speed * p.dir * dt;
      p.fade = Math.min(1, p.fade + dt * 4);
      const done = p.dir > 0 ? p.s - N * 2.2 > p.t.total : p.s + N * 2.2 < 0;
      for (let k = 0; k < N; k++) {
        const s = p.s - p.dir * k * 2.2;
        const j = i * N + k;
        if (s < 0 || s > p.t.total) { al[j] = 0; continue; }
        this._pointAt(p.t, s, tmp);
        pos[j * 3] = tmp[0] - W / 2; pos[j * 3 + 1] = H / 2 - tmp[1]; pos[j * 3 + 2] = bz + 0.9;
        const rv = Math.hypot(tmp[0] - sx, tmp[1] - sy) < this.revealR - 30 ? 1 : 0;
        al[j] = Math.pow(1 - k / N, 1.6) * p.fade * rv;
        co[j * 3] = p.col.r; co[j * 3 + 1] = p.col.g; co[j * 3 + 2] = p.col.b;
      }
      if (done) { p.alive = false; p.wait = this.R() * 0.8; }
    });
    this.pulseGeo.attributes.position.needsUpdate = true;
    this.pulseGeo.attributes.aAlpha.needsUpdate = true;
    this.pulseGeo.attributes.aColor.needsUpdate = true;
  }

  // ------------------------------------------------------------------ poussière en suspension
  _buildDust() {
    const { W, H, bz, R } = this;
    const n = 170, pos = new Float32Array(n * 3), ph = new Float32Array(n), sz = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      pos[i * 3] = (R() - 0.5) * W; pos[i * 3 + 1] = (R() - 0.5) * H; pos[i * 3 + 2] = bz + 8 + R() * (-bz - 20);
      ph[i] = R() * 100; sz[i] = 0.8 + R() * 1.8;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aPh', new THREE.BufferAttribute(ph, 1));
    geo.setAttribute('aSize', new THREE.BufferAttribute(sz, 1));
    this.dustU = { uTime: { value: 0 }, uScale: { value: 1 }, uOn: { value: 0 } };
    const mat = new THREE.ShaderMaterial({
      uniforms: this.dustU, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `attribute float aPh; attribute float aSize; uniform float uTime; uniform float uScale; varying float vA;
        void main(){ vec3 p=position; float t=uTime*0.15+aPh;
          p += vec3(sin(t*1.3)*6.0+sin(t*0.37)*9.0, cos(t*1.1)*6.0+sin(t*0.29)*8.0, sin(t*0.8)*5.0);
          vec4 mv=modelViewMatrix*vec4(p,1.0); gl_Position=projectionMatrix*mv;
          vA = 0.5+0.5*sin(t*3.0+aPh); gl_PointSize = uScale*aSize/(-mv.z); }`,
      fragmentShader: `varying float vA; uniform float uOn;
        void main(){ float d=length(gl_PointCoord-0.5); float a=1.0-smoothstep(0.0,0.5,d); gl_FragColor=vec4(vec3(0.55,0.75,1.0)*a*vA*0.35*uOn,1.0); }`,
    });
    const pts = new THREE.Points(geo, mat); pts.frustumCulled = false; pts.renderOrder = 3;
    this.scene.add(pts);
  }

  // ------------------------------------------------------------------ boucle
  _updateCamera() {
    const D = this.opts.eyeDist, cam = this.camera;
    const eye = this._eye || (this._eye = new THREE.Vector3());
    eye.set(0, 0, D).applyQuaternion(this.q);
    // Par défaut la caméra reste fixe (pas de bascule générale, bords invisibles) :
    // seules les couches internes glissent, du décalage qu'elles auraient en vraie parallaxe
    // par rapport à la carte du dessus.
    const camEye = this._camEye || (this._camEye = new THREE.Vector3());
    if (this.opts.windowTilt) camEye.copy(eye); else camEye.set(0, 0, D);
    if (!this.opts.windowTilt && this.innerLayers) {
      const dB = -this.bz, kB = dB / (D + dB);
      for (const m of this.innerLayers) {
        const dL = -m.position.z;
        const k = (dL / (D + dL) - kB) * (D + dL) / D * this.opts.layerShift;
        m.position.x = eye.x * k;
        m.position.y = eye.y * k;
      }
    }
    const n = 10, hw = this.W / 2, hh = this.Hv / 2;
    cam.position.copy(camEye); cam.quaternion.identity(); cam.updateMatrixWorld();
    // sans bascule, le cadre de l'écran est posé sur la carte : elle remplit exactement l'écran
    const zWin = this.opts.windowTilt ? camEye.z : camEye.z - this.bz;
    cam.projectionMatrix.makePerspective((-hw - camEye.x) * n / zWin, (hw - camEye.x) * n / zWin, (hh - camEye.y) * n / zWin, (-hh - camEye.y) * n / zWin, n, 8000);
    cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
    // la lumière est fixe dans la pièce : vue du téléphone, elle tourne comme l'œil
    const L = this._L || (this._L = new THREE.Vector3());
    L.set(0.42, 0.62, 1).normalize().applyQuaternion(this.q);
    this.sun.position.set(L.x * 900, L.y * 900, this.bz + L.z * 900);
    // taille des points en pixels : échelle écran × distance de l'œil
    const pxPerUnit = this.renderer.domElement.height / this.Hv;
    this.pulseU.uScale.value = pxPerUnit * zWin;
    this.dustU.uScale.value = pxPerUnit * zWin;
  }

  _frame(dt) {
    this.time += dt;
    const t = this.time;
    this.q.slerp(this.qTarget, 1 - Math.exp(-dt * 14));
    this._updateCamera();

    // mise sous tension : l'onde part du processeur
    let power = 1;
    if (this.powerT >= 0) {
      if (!this.powerT0) this.powerT0 = performance.now();
      this.powerT = (performance.now() - this.powerT0) / 1000;      // horloge réelle
      this.revealR = Math.max(0, (this.powerT - 0.25) * 300);
      power = Math.min(1, this.powerT / 1.2);
      if (this.revealR > 2000) this.powerT = -1;
    } else this.revealR = 1e4;
    this.boardU.uReveal.value = this.revealR;
    this.boardU.uTime.value = t;
    this.renderer.toneMappingExposure = 0.35 + 0.65 * power;
    this.dustU.uTime.value = t; this.dustU.uOn.value = power;

    const socOn = Math.min(1, this.revealR / 60);
    const flick = 0.85 + 0.1 * Math.sin(t * 9.3) + 0.05 * Math.sin(t * 23.7);
    this.socLight.intensity = 9000 * socOn * flick;
    this.pinkLight.intensity = 3500 * Math.min(1, this.revealR / 200) * (0.8 + 0.2 * Math.sin(t * 1.3));
    this.lidMat.emissiveIntensity = (1.1 + 0.5 * Math.sin(t * 2.2)) * socOn;
    for (let i = 0; i < (this.innerMats || []).length; i++) {
      const m = this.innerMats[i];
      m.opacity = m.userData.base * Math.min(1, Math.max(0, (this.revealR - 80 - i * 60) / 300)) * (0.85 + 0.15 * Math.sin(t * 1.1 + i * 2.1));
    }
    for (const m of this.wallMats) m.emissiveIntensity = 0.55 * Math.min(1, this.revealR / 400) * (0.9 + 0.1 * Math.sin(t * 1.7));

    for (const l of this.leds || []) {
      let on;
      if (l.kind === 0) on = Math.sin(t * l.f + l.ph) > 0.3 ? 1 : 0.04;                  // clignote
      else if (l.kind === 1) on = Math.random() < 0.18 ? 1 : 0.1;                         // activité
      else on = 0.5 + 0.5 * Math.sin(t * l.f * 0.6 + l.ph);                              // respiration
      on *= Math.min(1, this.revealR / 300);
      l.mat.emissiveIntensity = 0.2 + 4 * on;
      l.light.intensity = 300 * on;
    }
    this._updatePulses(dt);
    this.composer.render(dt);
  }
}
