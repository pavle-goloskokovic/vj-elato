// A stage is two decks of <video> elements and a canvas that composites them. The
// player owns one filling the window; the controller owns one for its live
// previews. Both run the same code, so what the controller shows is what the
// projector gets.
//
// A deck whose video WebGL may read (local file, same-origin URL) is drawn on
// the canvas with the full effect chain. A deck fed by a stream from a host
// without CORS headers is left as a visible <video> layer with CSS filters:
// video A sits under the canvas, video B above it.
//
// Safe loading: each deck has an active element and a standby one. A new clip
// loads into the standby element while the current clip keeps playing, and the
// two swap only once the new one reports it can play. A clip that fails or
// times out leaves the current picture untouched and reports the error, so a
// bad link never turns the projector black.

import { createRenderer, crossfadeWeights, rotateFill, strobeLit, beatsNow } from './gl.js';
import { TV_DEFAULTS } from './tv.js';
import { GEN_DEFAULTS, GEN_BY_ID, drawText, drawLogo, genExtraValues } from './generators.js';
import { createMilk, milkCard } from './milk.js';
import { hillShape, ground } from './flight.js';

export const DEFAULT_PARAMS = {
  opacity: 1, speed: 1, loop: true, fit: 'contain', blend: 'normal',
  hue: 0, saturate: 1, contrast: 1, brightness: 1, invert: 0, blur: 0,
  // WebGL only
  zoom: 1, rotate: 0, pixelate: 0, rgbShift: 0, posterize: 0, threshold: 0, mirror: 0, kaleido: 0,
  cropX: 0, cropY: 0,
  palette: 0, edges: 0, halftone: 0, dither: 0, ledWall: 0, ripple: 0, spiral: 0, glitch: 0,
  ascii: 0, riso: 0, warp: 0, radialBlur: 0, stretch: 0, stretchGrid: 0, interference: 0, grain: 0, lumalines: 0, scanMod: 0, fisheye: 0, photocopy: 0, glow: 0, rays: 0, glass: 0, rim: 0, colorCast: 0, relief: 0,
  drift: 0, bump: 0, hatch: 0, tiles: 0, lens: 0, displace: 0,
  crossPush: 0, crossKey: 0, crossTint: 0,          // the other deck acting on this one
  crossMosh: 0, crossMoshBlock: 0.35,               // this picture carried along by the other deck's movement; the size of the blocks it moves in
  crossMoshBy: 'other', crossMoshBloom: 0,          // whose movement: the other deck's or (melt) this deck's own; bloom: the last movement applied over and over
  bypass: false,                                    // the deck drawn without its effects, the sliders left as they are
  ...GEN_DEFAULTS,     // a generator's sliders (three, up to seven), its resolution and its text: genA..genG, genRes, genText; flight's controls and HUD
};
export const DEFAULT_MASTER = {
  crossfade: 0, blackout: false, feedback: 0, fbZoom: 1, fbRotate: 0, fbHue: 0, strobe: 0, scale: 0.75,
  // The tempo, tapped in by hand: beats a minute, and the moment of one beat (on the computer's
  // clock, which the player and the preview share, so both blink together). strobeBeat: the
  // strobe goes by the beat, one blink every so many beats (0 = by the strobe slider's own rate).
  bpm: 120, beatAt: 0, strobeBeat: 0,
  bypass: false,       // the output without the master effects, the sliders left as they are
  fbKey: 0, fbX: 0, fbY: 0, fbTilt: 0, fbBlur: 0,     // feedback: luma key, vanishing point, camera tilt, blur in the loop
  camSmear: 0,                                        // old video camera: lights smear down their column
  vhs: 0, vhsTrack: 0, vhsDetail: 0,                  // worn tape, its mistracking band, the camera's bright rim on edges
  crt: 0, crtCurve: 0, crtType: 0, crtConv: 0,        // picture tube: scanlines and mask, bulge, kind of tube, convergence error
  ...TV_DEFAULTS,      // the TV set: tvSignal, tvVHold, tvHHold, tvGhost, tvDelay, tvHum, tvBright
};

// Hosts known to send CORS headers on their video files. archive.org is NOT
// one: its redirect carries Access-Control-Allow-Origin but the storage node
// that serves the bytes does not, so a crossorigin request fails outright.
const CORS_HOSTS = [];

export function canUseGl(source) {
  if (source.kind === 'file' || source.kind === 'gen' || source.kind === 'cam' || source.kind === 'image') return true;
  try {
    const u = new URL(source.url, location.href);
    if (u.origin === location.origin) return true;
    return CORS_HOSTS.some((re) => re.test(u.hostname));
  } catch { return false; }
}

const cssBlend = (b) => (b === 'add' ? 'plus-lighter' : b);
const ANIMATED_RE = /^[^?#]*\.(gif|webp|png|apng|avif)([?#]|$)/i;      // the picture formats that can hold an animation
const LOAD_TIMEOUT = { file: 15000, url: 45000, cam: 30000 };

const DECK_KEPT = new Set(['opacity', 'speed', 'loop', 'fit', 'blend', 'cropX', 'cropY', 'genA', 'genB', 'genC', 'genText', 'bypass']);
const MASTER_KEPT = ['crossfade', 'blackout', 'scale', 'bpm', 'beatAt', 'bypass'];

export class Stage {
  // opts: { videos: {A, B}, canvas, layout: (stage) => ({ canvas: [w, h], fbo: [w, h], panes: {out, A?, B?} }), onEvent?, milk? }
  // milk: this stage draws MilkDrop itself (the player); without it a card stands in (the controller's preview)
  constructor(opts) {
    this.milkOn = !!opts.milk;
    this.videos = opts.videos;                      // the active element per deck
    this.standby = {};                              // the element the next clip loads into
    this.canvas = opts.canvas;
    this.layoutFn = opts.layout;
    this.onEvent = opts.onEvent || null;
    this.renderer = opts.canvas ? createRenderer(opts.canvas) : null;
    this.decks = {
      A: { params: { ...DEFAULT_PARAMS }, meta: null, error: null, in: 0, out: null, skips: [], mode: 'css', pending: null, loadSeq: 0 },
      B: { params: { ...DEFAULT_PARAMS }, meta: null, error: null, in: 0, out: null, skips: [], mode: 'css', pending: null, loadSeq: 0 },
    };
    this.master = { ...DEFAULT_MASTER };
    this.enabled = true;          // false = previews off: videos paused, nothing drawn
    this.fps = 0;
    this._frames = 0; this._fpsAt = performance.now();
    this._layout = null;
    for (const name of ['A', 'B']) {
      const v = this.videos[name];
      this._prepElement(v);
      this.standby[name] = this._makeStandby(v);
      this._watchActive(name, v);
    }
    this._loopTimer = setInterval(() => this._checkOut(), 40);
    this.relayout();
    this._raf = requestAnimationFrame((t) => this._frame(t));
  }

  get info() { return this.renderer ? this.renderer.info : null; }
  get elements() { return [...Object.values(this.videos), ...Object.values(this.standby)]; }

  _prepElement(v) { v.muted = true; v.playsInline = true; v.preload = 'auto'; }
  _makeStandby(v) {
    const s = v.cloneNode(false);
    s.removeAttribute('id'); s.removeAttribute('src');
    s.dataset.standby = '1';
    s.style.cssText = v.style.cssText;
    s.style.zIndex = getComputedStyle(v).zIndex;
    s.style.opacity = 0;
    this._prepElement(s);
    v.insertAdjacentElement('afterend', s);
    return s;
  }
  // errors on the element that is on screen (a stream dying mid-play)
  _watchActive(name, v) {
    v.onerror = () => {
      if (this.videos[name] !== v) return;
      const e = v.error;
      this.decks[name].error = e ? `media error ${e.code}${e.message ? ': ' + e.message : ''}` : 'media error';
      if (this.onEvent) this.onEvent({ deck: name, type: 'error', why: this.decks[name].error });
      if (e && e.code === 2) this._retry(name, v, v.currentTime, !this.decks[name].playing);    // the browser pauses an element that failed: go by what was asked for
    };
  }
  // A stream that died of the network while on screen (media error 2) is asked for again from
  // where it stood, for as long as it takes: after 1 s, then 2, 4 and every 5 s from there. The
  // count starts afresh after a quiet minute. The last frame stays up meanwhile; loading
  // anything else onto the deck ends it.
  _retry(name, v, at, paused) {
    const d = this.decks[name];
    if (Date.now() - (d.retryAt || 0) > 60000) d.retries = 0;
    if (!d.source || d.source.kind !== 'url') return;
    const n = d.retries = (d.retries || 0) + 1, token = d.loadSeq;
    d.retryAt = Date.now();
    setTimeout(() => {
      if (this.videos[name] !== v || d.loadSeq !== token) return;      // something else was loaded meanwhile
      d.retryAt = Date.now();
      if (this.onEvent && (n <= 3 || n % 20 === 0)) this.onEvent({ deck: name, type: 'retry', why: `asking for the clip again (try ${n})` });
      this.load(name, d.source, { ...(d.meta || {}), time: at, paused }, { v, at, paused });
    }, Math.min(5000, 1000 * 2 ** (n - 1)));
  }
  _release(v) {
    v.pause();
    if (v._objectUrl) { URL.revokeObjectURL(v._objectUrl); v._objectUrl = null; }
    if (v.srcObject) { for (const t of v.srcObject.getTracks()) t.stop(); v.srcObject = null; }      // lets go of a camera
    v.removeAttribute('src'); v.load();
    v.style.opacity = 0; v.style.visibility = '';
  }

  relayout() {
    if (!this.renderer) return;
    const l = this.layoutFn(this);
    this._layout = l;
    this.renderer.setCanvasSize(l.canvas[0], l.canvas[1]);
    this.renderer.resize(l.fbo[0], l.fbo[1]);
  }

  // Load into the standby element; swap in when it can play. meta: { title, in, out, skips, time, paused, ... }
  load(name, source, meta, again) {
    const d = this.decks[name];
    const nv = this.standby[name];
    if (d.pending) { d.pending.cancel(); d.pending = null; }
    const token = ++d.loadSeq;
    if (source.kind === 'gen') { this._loadGen(name, source, meta || null); return; }
    if (source.kind === 'image') { this._loadImage(name, source, meta || null, token); return; }
    this._release(nv);
    const wantGl = !!this.renderer && canUseGl(source);
    if (wantGl && source.kind === 'url') nv.crossOrigin = 'anonymous'; else nv.removeAttribute('crossorigin');
    const cam = source.kind === 'cam';
    if (cam) { /* the stream is asked for below, once there is a pending load to hand it to */ }
    else if (source.kind === 'file') { nv._objectUrl = URL.createObjectURL(source.file); nv.src = nv._objectUrl; }
    else nv.src = source.url;
    if (!cam) nv.load();
    // seek to the start position once the metadata is in: set earlier, the load algorithm
    // that is still running from load() can reset it to 0
    const startAt = cam ? 0 : (meta && meta.time) || (meta && meta.in) || 0;
    if (startAt) {
      const seekStart = () => { nv.currentTime = startAt; };
      if (nv.readyState >= 1) seekStart(); else nv.addEventListener('loadedmetadata', seekStart, { once: true });
    }
    const finish = () => { clearTimeout(timer); nv.removeEventListener('canplay', onReady); nv.removeEventListener('error', onError); };
    const fail = (why) => {
      if (!d.pending || d.pending.token !== token) return;
      finish(); d.pending = null; d.error = why; this._release(nv);
      if (again) { this._retry(name, again.v, again.at, again.paused); return; }      // a failed retry is not news: the next one follows
      if (this.onEvent) this.onEvent({ deck: name, type: 'loadfail', why, meta });
    };
    const onReady = () => { if (d.pending && d.pending.token === token) { finish(); this._commit(name); } };
    const onError = () => { const e = nv.error; fail(e ? `media error ${e.code}${e.message ? ': ' + e.message : ''}` : 'could not load'); };
    // A camera's clock starts when the browser hands the stream over, not before: until then the
    // browser may be asking whether this window may use it, and that question can stand for as
    // long as it takes (full screen hides it). The deck says it is waiting (`asking`) meanwhile.
    const arm = () => setTimeout(() => fail('no data from the source (timed out)'), LOAD_TIMEOUT[source.kind] || LOAD_TIMEOUT.url);
    let timer = cam ? 0 : arm();
    nv.addEventListener('canplay', onReady);
    nv.addEventListener('error', onError);
    d.pending = { token, source, meta: meta || null, wantGl, el: nv, asking: cam, cancel: () => { finish(); this._release(nv); } };
    if (cam) this._openCamera(name, source, nv, token, fail, () => { d.pending.asking = false; timer = arm(); });
    else if (nv.readyState >= 3) onReady();
  }

  // A live camera: the browser hands over a stream, the element plays it like a clip without an
  // end. Each load opens its own stream, so both decks (and the preview) can show one camera.
  _openCamera(name, source, nv, token, fail, granted) {
    const d = this.decks[name], md = navigator.mediaDevices;
    if (!md || !md.getUserMedia) { fail('this browser gives no camera access here'); return; }
    const stop = (s) => { for (const t of s.getTracks()) t.stop(); };
    md.getUserMedia({ audio: false, video: { deviceId: source.deviceId ? { exact: source.deviceId } : undefined, width: { ideal: 1280 }, height: { ideal: 720 } } }).then((stream) => {
      if (!d.pending || d.pending.token !== token) { stop(stream); return; }      // another load took over meanwhile
      granted();
      nv.srcObject = stream;
      const track = stream.getVideoTracks()[0];
      if (track) track.addEventListener('ended', () => {
        if (this.videos[name] !== nv || nv.srcObject !== stream) return;
        d.error = 'camera disconnected';
        if (this.onEvent) this.onEvent({ deck: name, type: 'error', why: d.error });
      });
      const p = nv.play(); if (p) p.catch(() => {});
    }, (e) => {
      const why = e && e.name === 'NotAllowedError' ? 'camera access was not allowed in this tab'
        : e && (e.name === 'NotFoundError' || e.name === 'OverconstrainedError') ? 'camera not found (unplugged?)'
        : e && e.name === 'NotReadableError' ? 'camera is in use by another program'
        : 'camera: ' + ((e && e.message) || e);
      fail(why);
    });
  }

  // A still picture as a deck's source: a one-frame clip. It is read into the deck's texture once
  // and then takes the looks, the crossfader and the master chain like any clip. WebGL has to be
  // allowed to read it, so a picture from another site is asked for with CORS (the controller
  // sends it through the local proxy when there is one, which makes it same-origin).
  _loadImage(name, source, meta, token) {
    const d = this.decks[name];
    const fail = (why) => {
      if (!d.pending || d.pending.token !== token) return;
      clearTimeout(timer); d.pending = null; d.error = why;
      if (this.onEvent) this.onEvent({ deck: name, type: 'loadfail', why, meta });
    };
    const img = new Image();
    const timer = setTimeout(() => fail('no data from the source (timed out)'), LOAD_TIMEOUT.url);
    d.pending = { token, source, meta, wantGl: true, el: null, cancel: () => { clearTimeout(timer); img.onload = img.onerror = null; img.removeAttribute('src'); } };
    if (!this.renderer) { fail('pictures need WebGL'); return; }
    let cross = false;
    try { cross = new URL(source.url, location.href).origin !== location.origin; } catch { /* a bad URL fails below */ }
    if (cross) img.crossOrigin = 'anonymous';
    img.onerror = () => fail(cross ? 'could not load the picture (its site may not let other pages read it; the local server gets round that)' : 'could not load the picture');
    img.onload = () => {
      if (!d.pending || d.pending.token !== token) return;
      clearTimeout(timer); d.pending = null;
      this._release(this.videos[name]);
      this._dropMilk(name);
      d.meta = meta; d.error = null; d.source = source; d.in = 0; d.out = null; d.skips = []; d.mode = 'gl'; d.gen = null;
      this._dropStill(name);
      d.still = { el: img, paused: !!(meta && meta.paused), drawn: false, anim: null };
      if (ANIMATED_RE.test(source.url) || /[?&]url=[^&]*\.(gif|webp|png|apng|avif)(&|$)/i.test(source.url)) this._animate(name, source.url, d.still);
      this.applyCss(name);
      if (this.onEvent) this.onEvent({ deck: name, type: 'loaded', meta });
    };
    img.src = source.url;
  }

  _dropStill(name) {
    const st = this.decks[name].still;
    if (st && st.anim) { try { st.anim.decoder.close(); } catch { /* already closed */ } }
    this.decks[name].still = null;
  }
  // An animated picture (GIF, animated WebP, APNG, AVIF) plays like a clip that loops: the
  // browser's ImageDecoder hands out its frames one by one with their own durations, and each is
  // read into the deck's texture when its time comes. The still shown meanwhile is its first
  // frame; where ImageDecoder is missing, or the picture has one frame, it simply stays a still.
  async _animate(name, url, still) {
    if (typeof ImageDecoder === 'undefined') return;
    try {
      const res = await fetch(url);
      if (!res.ok) return;
      const type = (res.headers.get('content-type') || '').split(';')[0].trim() || 'image/gif';
      if (!(await ImageDecoder.isTypeSupported(type))) return;
      const decoder = new ImageDecoder({ data: await res.arrayBuffer(), type });
      await decoder.tracks.ready; await decoder.completed;      // the track list first, then the frame count is final
      const track = decoder.tracks.selectedTrack;
      if (this.decks[name].still !== still || !track || !track.animated || track.frameCount < 2) { decoder.close(); return; }
      // t: the animation's own clock in seconds; due: when the frame `next` is to be shown
      still.anim = { decoder, count: track.frameCount, next: 0, t: 0, due: 0, last: performance.now(), busy: false };
    } catch (e) { console.warn('animated picture: stays a still', e); }
  }
  _stepAnim(name, now) {
    const d = this.decks[name], still = d.still, a = still.anim;
    if (!still.paused) a.t += Math.max(0, now - a.last) / 1000 * (d.params.speed || 1);
    a.last = now;
    if (a.busy || a.t < a.due) return;
    if (a.t - a.due > 1) a.due = a.t;                 // was not drawn for a while (hidden tab, faded out): go on from here
    a.busy = true;
    a.decoder.decode({ frameIndex: a.next }).then((r) => {
      const f = r.image;
      if (d.still === still) {
        this.renderer.upload(name, f);
        a.due += Math.max(0.02, (f.duration || 100000) / 1e6);      // a frame without a duration gets the customary tenth of a second
        a.next = (a.next + 1) % a.count;
      }
      f.close(); a.busy = false;
    }, () => { a.busy = false; a.next = 0; a.due = a.t + 0.5; });
  }

  // A generator needs no loading: it takes the deck at once, and the clip that was there is let go.
  _loadGen(name, source, meta) {
    const d = this.decks[name];
    if (!this.renderer || !GEN_BY_ID[source.gen]) {
      d.error = this.renderer ? `unknown generator "${source.gen}"` : 'generators need WebGL';
      if (this.onEvent) this.onEvent({ deck: name, type: 'loadfail', why: d.error, meta });
      return;
    }
    this._release(this.videos[name]);
    d.meta = meta; d.error = null; d.source = source; d.in = 0; d.out = null; d.skips = []; d.mode = 'gl'; this._dropStill(name);
    this._dropMilk(name);
    d.gen = { id: source.gen, t: (meta && meta.time) || 0, at: Date.now(), paused: !this.enabled || !!(meta && meta.paused) };
    if (GEN_BY_ID[source.gen].uses === 'milk' && this.milkOn) d.gen.milk = createMilk(640, 360);          // sized to the picture at its first frame
    this.applyCss(name);
    if (this.onEvent) this.onEvent({ deck: name, type: 'loaded', meta });
  }
  // A generator's clock runs on the wall clock, not on drawn frames: `t` is its time at the moment
  // `at`, and it has moved on at the deck's speed since. A player in a hidden tab draws nothing,
  // but its generator still is where it should be, and the preview following it never jumps back.
  _genTime(name) {
    const d = this.decks[name], g = d.gen;
    return g.paused ? g.t : g.t + (Date.now() - g.at) / 1000 * (d.params.speed || 1);
  }
  _genSet(name, t, paused) {
    const g = this.decks[name].gen;
    g.t = Math.max(0, t); g.at = Date.now();
    if (paused !== undefined) g.paused = paused;
  }
  // A deck that showed MilkDrop lets its instance go: each holds about 100 MB and a WebGL context of its own.
  _dropMilk(name) { const g = this.decks[name].gen; if (g && g.milk) { g.milk.dispose(); g.milk = null; } }
  // What the renderer needs to draw this frame of a deck's generator.
  _genFrame(name, p) {          // p: the deck's params as the sound has moved them for this frame
    const d = this.decks[name], g = GEN_BY_ID[d.gen.id];
    let image = null;
    if (g.uses === 'logo') {
      const cv = d.gen.canvas || (d.gen.canvas = drawLogo(document.createElement('canvas')));
      image = { el: cv, w: cv.width, h: cv.height, stamp: 'logo' };
    } else if (g.uses === 'text') {
      const text = String(p.genText ?? '');
      if (d.gen.text !== text) { d.gen.text = text; d.gen.canvas = drawText(d.gen.cv || (d.gen.cv = document.createElement('canvas')), text); }
      if (d.gen.canvas) image = { el: d.gen.canvas, w: d.gen.canvas.width, h: d.gen.canvas.height, stamp: 'text:' + text };
    }
    // the flight generator's camera: the last pose sent, carried on along its velocity until the next
    let cam = null;
    const fc = d.gen.cam;
    if (fc) { const k = Math.min(0.25, (performance.now() - fc.at) / 1000); cam = { pos: fc.pos.map((v, i) => v + fc.vel[i] * k), rot: fc.rot, fade: fc.fade }; }
    const res = g.res ? Math.min(1, Math.max(0.1, p.genRes ?? GEN_DEFAULTS.genRes)) : 1;
    const hills = g.flight ? hillShape(p) : null;
    // its HUD (hud.js), drawn into the picture over the hills unless its light is down to 0
    let hud = null;
    const light = Math.min(1, Math.max(0, p.hudLight ?? GEN_DEFAULTS.hudLight));
    if (cam && light > 0) {
      hud = { pos: cam.pos, rot: cam.rot, vel: fc.vel, agl: cam.pos[1] - ground(cam.pos[0], cam.pos[2], hills), alpha: fc.alpha, stall: fc.stall, grounded: fc.grounded,
        real: fc.real, input: fc.input, time: performance.now() / 1000, light, hue: p.hudHue ?? GEN_DEFAULTS.hudHue };
    }
    if (g.uses === 'milk') {
      const idx = p.g_mPreset ?? 5, m = d.gen.milk;
      if (m) {          // drawn here: at the size of the picture, on to the next frame unless paused, fed what the controller hears
        const [fw, fh] = this._layout.fbo, now = performance.now();
        m.size(Math.max(160, Math.min(1280, Math.round(fw))), Math.max(90, Math.min(720, Math.round(fh))));
        m.preset(idx, p.g_mBlend ?? 2);
        if (!d.gen.paused || !m.frames) m.draw(this.wave && now - this.audioAt < 500 ? this.wave : null, (now - (d.gen.milkAt || now)) / 1000 * (p.speed || 1));
        d.gen.milkAt = now;
        if (m.frames) image = { el: m.canvas, w: m.canvas.width, h: m.canvas.height, stamp: 'milk:' + m.frames };
      } else {          // not drawn on this stage: a card with the preset's name
        if (d.gen.cardFor !== idx) { d.gen.canvas = milkCard(d.gen.cv || (d.gen.cv = document.createElement('canvas')), idx); d.gen.cardFor = idx; }
        image = { el: d.gen.canvas, w: 640, h: 360, stamp: 'milkcard:' + idx };
      }
    }
    return { id: d.gen.id, time: this._genTime(name), a: p.genA, b: p.genB, c: p.genC, x: genExtraValues(d.gen.id, p), image, cam, res, hills, hud };
  }
  // A pose of the plane of a deck's flight generator (flight.js): { pos, rot, vel, fade }, and for
  // its HUD { alpha, stall, grounded, real, input }.
  setFlight(name, m) {
    const g = this.decks[name] && this.decks[name].gen;
    if (g && g.id === 'flight') g.cam = { pos: m.pos, rot: m.rot, vel: m.vel || [0, 0, 0], fade: m.fade || 0, at: performance.now(),
      alpha: m.alpha || 0, stall: !!m.stall, grounded: !!m.grounded, real: !!m.real, input: m.input || {} };
  }
  // A still of a generator for its library card, as a data URL ('' without WebGL).
  genThumb(id, w = 160, h = 90) {
    const g = GEN_BY_ID[id];
    if (!this.renderer || !g) return '';
    let image = null;
    if (g.uses === 'text') { const cv = drawText(document.createElement('canvas'), GEN_DEFAULTS.genText); image = { el: cv, w: cv.width, h: cv.height, stamp: 'thumb-text' }; }
    if (g.uses === 'logo') { const cv = drawLogo(document.createElement('canvas')); image = { el: cv, w: cv.width, h: cv.height, stamp: 'logo' }; }
    if (g.uses === 'milk') { const cv = milkCard(document.createElement('canvas'), 5); image = { el: cv, w: 640, h: 360, stamp: 'milkcard:thumb' }; }
    const px = this.renderer.genThumb({ id, time: 4.2, a: 0.5, b: 0.5, c: 0.5, image }, w, h);
    if (!px) return '';
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    cv.getContext('2d').putImageData(new ImageData(px, w, h), 0, 0);
    return cv.toDataURL('image/jpeg', 0.75);
  }
  // Keep a generator in step with another stage's (the controller's preview follows the player).
  syncGen(name, time, paused) {
    const g = this.decks[name].gen;
    if (!g) return;
    const now = this._genTime(name), stop = !!paused || !this.enabled;
    if (Math.abs(now - time) > 0.3) this._genSet(name, time, stop);
    else if (stop !== g.paused) this._genSet(name, now, stop);
  }

  _commit(name) {
    const d = this.decks[name], p = d.pending;
    d.pending = null;
    const old = this.videos[name], nv = p.el;
    this.videos[name] = nv; this.standby[name] = old;
    // the id (and with it the page's CSS rules and anyone's querySelector) follows the active element
    const id = old.id; old.removeAttribute('id'); if (id) nv.id = id;
    nv.dataset.standby = ''; old.dataset.standby = '1';
    d.meta = p.meta; d.error = null; d.source = p.source;
    d.in = (p.meta && p.meta.in) || 0; d.out = (p.meta && p.meta.out) || null;
    d.skips = (p.meta && p.meta.skips) || [];
    this._dropMilk(name);
    d.mode = p.wantGl ? 'gl' : 'css'; d.gen = null; this._dropStill(name);
    this._release(old);
    this._watchActive(name, nv);
    this.applyCss(name);
    if (this.enabled && !(p.meta && p.meta.paused)) this.play(name); else { nv.pause(); d.playing = false; }
    if (this.onEvent) this.onEvent({ deck: name, type: 'loaded', meta: p.meta });
  }

  play(name) {
    const g = this.decks[name].gen, st = this.decks[name].still;
    if (st) { st.paused = false; return; }                 // a still has nothing to run; the flag only answers the play button
    if (g) { if (g.paused) this._genSet(name, g.t, false); return; }
    this.decks[name].playing = true;                       // what was asked for, whatever the element says later
    const p = this.videos[name].play(); if (p) p.catch(() => {});
  }
  pause(name) { const d = this.decks[name]; d.playing = false; if (d.still) d.still.paused = true; else if (d.gen) this._genSet(name, this._genTime(name), true); else this.videos[name].pause(); }
  restart(name) { const d = this.decks[name]; if (d.still) d.still.paused = false; else if (d.gen) this._genSet(name, 0, false); else { this.videos[name].currentTime = d.in; this.play(name); } }
  // Scrubbing sends a seek for every step of the slider or the jog. A video can only do one at a
  // time, and each new one throws away the work of the one before, so a burst never arrived
  // anywhere: the picture stalled. One seek runs at a time; while it does, only the latest wish is kept.
  seek(name, t) {
    const d = this.decks[name];
    if (d.still) return;
    if (d.gen) { this._genSet(name, t); return; }
    const v = this.videos[name];
    if (!v.seeking) { d.seekTo = null; v.currentTime = t; return; }
    d.seekTo = t;
    if (d.seekEl === v) return;                                   // already waiting on this element
    d.seekEl = v;
    v.addEventListener('seeked', () => {
      d.seekEl = null;
      if (this.videos[name] !== v || d.seekTo == null) return;    // another clip was loaded meanwhile
      const next = d.seekTo; d.seekTo = null; this.seek(name, next);
    }, { once: true });
  }
  setParams(name, params) {
    if ('speed' in params && this.decks[name].gen) this._genSet(name, this._genTime(name));   // the time so far was at the old speed
    Object.assign(this.decks[name].params, params); this.applyCss('A'); this.applyCss('B');
  }
  setMaster(params) {
    const scaleChanged = 'scale' in params && params.scale !== this.master.scale;
    Object.assign(this.master, params);
    this.applyCss('A'); this.applyCss('B');
    if (scaleChanged) this.relayout();
  }
  // ---------- bypass ----------
  // A deck, or the master, as it is without its effects: every effect at rest, and kept only what is
  // not an effect (how much of the deck shows, its speed and fit, a generator's own settings; the
  // crossfader, blackout, the tempo).
  _plain(p) {
    const out = { ...DEFAULT_PARAMS };
    for (const k in p) if (DECK_KEPT.has(k) || k.startsWith('g_')) out[k] = p[k];
    return out;
  }
  _plainMaster(m) {
    const out = { ...DEFAULT_MASTER };
    for (const k of MASTER_KEPT) if (k in m) out[k] = m[k];
    return out;
  }

  // ---------- sliders that follow the sound ----------
  // The controller listens to the music and sends what it hears thirty times a second (setAudio:
  // low, mid, high, beat, each 0..1), and says which sliders follow which of them (setMods: key
  // "A.zoom" or "M.feedback" -> { src, amt, min, max, wrap }). The slider's own value stays what it
  // is; each frame is drawn with the value moved by amt of the slider's range times the level.
  // "tempo" needs no sound: a pulse on every tapped beat. Sound that stops arriving counts as silence.
  setAudio(levels, wave) { this.audio = levels; this.wave = wave || null; this.audioAt = performance.now(); }          // wave: 1024 bytes of the sound itself, for MilkDrop
  setMods(mods) {
    this.mods = { A: [], B: [], M: [] };
    for (const [key, m] of Object.entries(mods || {})) {
      const [which, name] = key.split('.');
      if (this.mods[which] && m && m.src && m.amt) this.mods[which].push({ key: name, ...m });
    }
  }
  _moved(which, params) {
    const list = this.mods && this.mods[which];
    if (!list || !list.length) return params;
    const heard = this.audio && performance.now() - this.audioAt < 500 ? this.audio : null;
    let out = params;
    for (const m of list) {
      const level = m.src === 'tempo' ? Math.pow(1 - ((beatsNow(this.master) % 1) + 1) % 1, 3) : heard ? (heard[m.src] || 0) : 0;
      if (!level || typeof params[m.key] !== 'number') continue;
      const span = m.max - m.min;
      let v = params[m.key] + m.amt * level * span;
      v = m.wrap && span > 0 ? m.min + ((((v - m.min) % span) + span) % span) : Math.min(m.max, Math.max(m.min, v));
      if (out === params) out = { ...params };
      out[m.key] = v;
    }
    return out;
  }

  setEnabled(on) {
    this.enabled = on;
    for (const name of ['A', 'B']) { if (on) { if (this.decks[name].meta) this.play(name); } else this.pause(name); }
    if (!on && this.renderer) this.renderer.clear();
  }

  // CSS side: opacity/filters on the video layers, and the canvas blend mode
  // when deck B is on the canvas above a CSS deck A.
  applyCss(name) {
    const v = this.videos[name], d = this.decks[name], p = d.params.bypass ? this._plain(d.params) : d.params;
    const [mA, mB] = crossfadeWeights(this.master.crossfade, this.decks.B.params.blend);
    const mix = name === 'A' ? mA : mB;
    if (d.mode === 'gl' || !d.meta) {
      v.style.opacity = 0;
      v.style.filter = 'none';
      v.style.transform = 'none';
      v.style.clipPath = '';
    } else {
      v.style.opacity = (p.opacity * mix).toFixed(3);
      v.style.filter = [
        p.hue ? `hue-rotate(${p.hue}deg)` : '',
        p.saturate !== 1 ? `saturate(${p.saturate})` : '',
        p.contrast !== 1 ? `contrast(${p.contrast})` : '',
        p.brightness !== 1 ? `brightness(${p.brightness})` : '',
        p.invert ? `invert(${p.invert})` : '',
        p.blur ? `blur(${p.blur}px)` : '',
      ].filter(Boolean).join(' ') || 'none';
      // CSS cannot re-fit a cropped picture; trim the bars and scale up so cover still fills
      const cx = Math.min(0.45, p.cropX || 0), cy = Math.min(0.45, p.cropY || 0);
      const k = p.fit === 'cover' ? 1 / (1 - 2 * Math.max(cx, cy)) : 1;
      v.style.clipPath = cx || cy ? `inset(${cy * 100}% ${cx * 100}%)` : '';
      const ca = v.clientWidth / v.clientHeight, ta = (v.videoWidth * (1 - 2 * cx)) / (v.videoHeight * (1 - 2 * cy));
      const fill = rotateFill(p.rotate || 0, ca, ta, p.fit === 'cover');     // grown so a turned picture leaves no corner bare
      v.style.transform = `scale(${(p.zoom || 1) * k * fill}) rotate(${p.rotate || 0}deg)`;
    }
    this.standby[name].style.opacity = 0;
    v.playbackRate = p.speed;
    v.loop = p.loop && !d.out;
    v.classList.toggle('cover', p.fit === 'cover');
    if (name === 'B') v.style.mixBlendMode = cssBlend(p.blend);
    if (this.canvas) {
      const A = this.decks.A, B = this.decks.B;
      this.canvas.style.mixBlendMode = (A.mode === 'css' && A.meta && B.mode === 'gl') ? cssBlend(B.params.blend) : 'normal';
    }
  }

  _checkOut() {
    for (const name of ['A', 'B']) {
      const d = this.decks[name], v = this.videos[name];
      if (d.out && v.currentTime >= d.out) {
        if (d.params.loop) v.currentTime = d.in; else v.pause();
        continue;
      }
      if (d.skips && d.skips.length && !v.seeking) {
        const t = v.currentTime;
        const s = d.skips.find(([a, b]) => t >= a && t < b - 0.05);
        if (s) {
          const end = d.out || (isFinite(v.duration) ? v.duration : Infinity);
          if (s[1] >= end - 0.1) { if (d.params.loop) v.currentTime = d.in; else v.pause(); }
          else v.currentTime = s[1];
        }
      }
    }
  }

  _frame(now) {
    this._raf = requestAnimationFrame((t) => this._frame(t));
    if (!this.enabled) return;
    // strobe for CSS-mode decks: blink the video layer itself
    const master = this.master.bypass ? this._plainMaster(this.master) : this._moved('M', this.master);
    const lit = strobeLit(master, now / 1000);
    for (const name of ['A', 'B']) {
      const v = this.videos[name];
      if (this.decks[name].mode === 'css') v.style.visibility = lit ? '' : 'hidden';
      else if (v.style.visibility) v.style.visibility = '';
    }
    if (!this.renderer) return;
    const decks = {};
    let anyGl = false;
    // A deck the crossfader (or its opacity) has faded out entirely, and that no pane shows on its
    // own, is not drawn at all: no video upload, no generator, no effect pass. On the player that
    // is half the work whenever the fader rests at one end.
    const mixW = crossfadeWeights(this.master.crossfade, this.decks.B.params.blend);
    for (const name of ['A', 'B']) {
      const d = this.decks[name], v = this.videos[name];
      let active = false, gen = null;
      const params = d.params.bypass ? this._plain(d.params) : this._moved(name, d.params);          // as the sound moves them, for this frame; or plain, bypassed
      const op = this.decks[name === 'A' ? 'B' : 'A'].params;
      const lent = (op.crossPush || 0) !== 0 || (op.crossKey || 0) !== 0 || (op.crossTint || 0) > 0 || ((op.crossMosh || 0) > 0 && op.crossMoshBy !== 'self');      // the other deck reads this one: it is drawn though nobody sees it
      const seen = lent || !!this._layout.panes[name] || mixW[name === 'A' ? 0 : 1] * (params.opacity ?? 1) > 0;
      if (!seen) { /* skipped */ }
      else if (d.gen) {                                      // a generator: its own clock, at the deck's speed
        gen = this._genFrame(name, params); active = true;
      } else if (d.still) {                                  // a still: read into the deck's texture once
        if (!d.still.drawn && !this.renderer.upload(name, d.still.el)) { d.error = 'the picture cannot be read by WebGL'; d.still = null; d.meta = null; }
        else { d.still.drawn = true; active = true; if (d.still.anim) this._stepAnim(name, now); }
      } else if (d.mode === 'gl' && v.readyState >= 2) {
        if (this.renderer.upload(name, v)) { active = true; d.frameOf = v; }
        else { d.mode = 'css'; this.applyCss(name); }      // tainted after all: fall back
      } else if (d.mode === 'gl' && d.frameOf === v) {
        active = true;                                       // seeking or waiting for data: hold the last frame instead of going black
      }
      anyGl = anyGl || d.mode === 'gl';
      decks[name] = { params, active, gen };
    }
    if (anyGl) this.renderer.render(decks, master, now / 1000, this._layout.panes);
    else this.renderer.clear();
    this._frames++;
    if (now - this._fpsAt > 1000) { this.fps = Math.round(this._frames * 1000 / (now - this._fpsAt)); this._frames = 0; this._fpsAt = now; }
  }

  status() {
    const decks = {};
    for (const name of ['A', 'B']) {
      const d = this.decks[name], v = this.videos[name];
      decks[name] = {
        time: d.still ? (d.still.anim ? d.still.anim.t : 0) : d.gen ? this._genTime(name) : v.currentTime, duration: d.still || d.gen || !isFinite(v.duration) ? null : v.duration,
        paused: d.still ? d.still.paused : d.gen ? d.gen.paused : v.paused, ready: d.still || d.gen ? true : v.readyState >= 2, error: d.error, mode: d.mode,
        loading: d.pending ? (d.pending.meta && d.pending.meta.key) || true : null, asking: !!(d.pending && d.pending.asking),
        meta: d.meta, params: d.params,
      };
    }
    return { decks, master: this.master, fps: this.fps, gpu: this.info };
  }
}
