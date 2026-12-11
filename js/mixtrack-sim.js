// The on-screen Numark Mixtrack Pro (mixtrack.html): every control the unit has, sending the MIDI
// bytes the unit sends (numbers from its device file, midi/numark-mixtrack-pro.json) to the
// controller over the tab-to-tab bus, and showing the lights the controller sends back. The
// controller takes it as its MIDI device (midi.js useSim), so the device file's roles, soft takeover,
// the shift layer, the flight generator's controls and the LEDs all work as with the hardware.
//
// Bus: midisim-hello { device } (on open and on each ping until taken) / midi { data } / midisim-bye
// out; midisim-taken, midi-led { data }, ping in.

import { createBus } from './bus.js';

const DEVICE = 'numark-mixtrack-pro.json';
const W = 1160;
const bus = createBus('midisim');
const unit = document.getElementById('unit'), statusEl = document.getElementById('status'), lastEl = document.getElementById('last');

// Where each control sits on the unit, by id; deck A's side here, deck B's mirrored. [x, y, kind, ...]
// kinds: btn, round (a round button), enc, knob, led, vfader (top, bottom), hfader (left, right), jog (radius)
const DECK = {
  'bend+': [45, 62, 'btn', '+'], 'bend-': [45, 104, 'btn', '−'], pitchled: [45, 150, 'led', 'pitch'], pitch: [45, 0, 'vfader', 195, 520],
  delete: [125, 40, 'btn', 'delete'], hot1: [185, 40, 'btn', '1'], hot2: [245, 40, 'btn', '2'], hot3: [305, 40, 'btn', '3'],
  fx: [125, 95, 'btn', 'fx'], select: [200, 95, 'enc', 'select'], ctrl1: [265, 95, 'enc', 'ctrl 1'], ctrl2: [330, 95, 'enc', 'ctrl 2'],
  mode: [125, 150, 'btn', 'mode'], loopin: [185, 150, 'btn', 'loop in'], loopout: [245, 150, 'btn', 'loop out'], reloop: [305, 150, 'btn', 'reloop'],
  keylock: [385, 150, 'btn', 'keylock'], scratch: [400, 235, 'btn', 'scratch'],
  jog: [255, 360, 'jog', 125],
  sync: [125, 565, 'btn', 'sync'], cuebtn: [190, 565, 'round', 'cue'], play: [255, 565, 'round', '▶❚❚'], stutter: [320, 565, 'btn', 'stutter'],
};
const MIXER = {
  'browse.turn': [580, 50, 'enc', 'browse'], 'led.folder': [532, 50, 'led', 'folder'], 'led.file': [628, 50, 'led', 'file'],
  'A.load': [495, 108, 'btn', 'load A'], back: [580, 108, 'btn', 'back'], 'B.load': [665, 108, 'btn', 'load B'],
  cuegain: [540, 168, 'knob', 'cue gain'], cuemix: [620, 168, 'knob', 'cue mix'],
  'A.treble': [520, 232, 'knob', 'treble'], 'A.mid': [520, 290, 'knob', 'mid'], 'A.bass': [520, 348, 'knob', 'bass'],
  'B.treble': [640, 232, 'knob', 'treble'], 'B.mid': [640, 290, 'knob', 'mid'], 'B.bass': [640, 348, 'knob', 'bass'],
  'A.cue': [520, 398, 'btn', 'cue A'], 'B.cue': [640, 398, 'btn', 'cue B'],
  'A.fader': [520, 0, 'vfader', 428, 540], 'B.fader': [640, 0, 'vfader', 428, 540],
  xfader: [580, 588, 'hfader', 490, 670],
};

let dev = null, taken = false, lastPing = 0;
const els = {};                  // control id -> its element (for tests)
const byNote = new Map();        // note number -> [element]
const send = (data) => { bus.send('midi', { data }); lastEl.textContent = data.join(' '); };
const ccOf = (c, v) => send([0xB0 | ((c.ch || 1) - 1), c.num, v]);
const noteOf = (c, v) => send([0x90 | ((c.ch || 1) - 1), c.num, v]);
// relative ticks as the unit sends them: two's complement, a few at a time (midi.js ticks())
function sendTicks(c, t) {
  while (t) { const n = Math.max(-20, Math.min(20, t)); ccOf(c, n > 0 ? n : 128 + n); t -= n; }
}

// what a control does, from the device file's roles, for its tooltip
function describe(id) {
  const c = dev.controls[id], r = dev.roles[id];
  const what = (r) => !r ? '' : r.do === 'none' ? (r.led ? 'light only' : 'nothing') : [r.do, r.deck, r.param || r.cmd || r.part || '', r.value !== undefined ? '= ' + r.value : ''].filter(Boolean).join(' ');
  let t = c.label + (r ? '\n→ ' + what(r) : '') + (r && r.shift ? '\nwith scratch held (shift) → ' + what(r.shift) : '');
  return t + `\n${c.msg} ${c.num}`;
}

const capture = (el, e) => { try { el.setPointerCapture(e.pointerId); } catch { /* a pointer the browser does not track */ } };
function place(el, x, y) { el.style.left = x + 'px'; el.style.top = y + 'px'; }
function label(el, text, below = 30) { const l = document.createElement('span'); l.className = 'lbl'; l.textContent = text; l.style.top = below + 'px'; el.appendChild(l); return l; }

function button(id, x, y, text, round) {
  const c = dev.controls[id], el = document.createElement('div');
  el.className = 'c btn' + (round ? ' round' : ''); el.textContent = text; place(el, x, y); el.title = describe(id);
  if (c.num < 0) { el.classList.add('disabled'); el.title += '\n(its note was never captured from the unit: it sends nothing)'; return el; }
  let down = false, latched = false;
  const press = (on) => { if (down === on) return; down = on; el.classList.toggle('down', on); noteOf(c, on ? 127 : 0); };
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (e.button === 2 || e.ctrlKey) { latched = !latched; el.classList.toggle('latched', latched); press(latched); return; }      // latch: held down until clicked again
    if (latched) { latched = false; el.classList.remove('latched'); press(false); return; }
    capture(el, e); press(true);
  });
  const up = () => { if (!latched) press(false); };
  el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  addLed(c.num, el);
  return el;
}
function addLed(num, el) { if (!byNote.has(num)) byNote.set(num, []); byNote.get(num).push(el); }

// an absolute knob: drag up to turn it up, the wheel steps it, a double-click centres it
function knob(id, x, y, text) {
  const c = dev.controls[id], el = document.createElement('div');
  el.className = 'c knob'; place(el, x, y); el.title = describe(id);
  const mark = document.createElement('i'); el.appendChild(mark);
  const lbl = label(el, text, 46);
  let v = 64;
  const show = () => { mark.style.transform = `rotate(${(v / 127 - 0.5) * 270}deg)`; lbl.textContent = text + ' ' + v; };
  const set = (n) => { n = Math.max(0, Math.min(127, Math.round(n))); if (n !== v) { v = n; ccOf(c, v); } show(); };
  let from = null;
  el.addEventListener('pointerdown', (e) => { e.preventDefault(); capture(el, e); from = { y: e.clientY, v }; });
  el.addEventListener('pointermove', (e) => { if (from) set(from.v + (from.y - e.clientY) / scale * 127 / 160); });
  el.addEventListener('pointerup', () => { from = null; }); el.addEventListener('pointercancel', () => { from = null; });
  el.addEventListener('wheel', (e) => { e.preventDefault(); set(v + (e.deltaY < 0 ? 2 : -2)); }, { passive: false });
  el.addEventListener('dblclick', () => set(64));
  show();
  return el;
}

// an endless encoder: drag or scroll for ticks; the browse knob is pressed by a click without a drag
function encoder(id, x, y, text, pressId) {
  const c = dev.controls[id], el = document.createElement('div');
  el.className = 'c enc' + (pressId ? ' press' : ''); place(el, x, y); el.title = describe(id) + (pressId ? '\n\nclick: ' + describe(pressId) : '');
  const mark = document.createElement('i'); el.appendChild(mark); label(el, text, 42);
  let angle = 0, acc = 0, from = null, moved = 0;
  const turn = (t) => { if (!t) return; angle += t * 12; mark.style.transform = `rotate(${angle}deg)`; sendTicks(c, t); };
  el.addEventListener('pointerdown', (e) => { e.preventDefault(); capture(el, e); from = e.clientY; moved = 0; });
  el.addEventListener('pointermove', (e) => {
    if (from === null) return;
    acc += (from - e.clientY) / scale; moved += Math.abs(from - e.clientY); from = e.clientY;
    const t = Math.trunc(acc / 6); acc -= t * 6; turn(t);
  });
  el.addEventListener('pointerup', () => {
    if (from !== null && moved < 3 && pressId) { const p = dev.controls[pressId]; noteOf(p, 127); setTimeout(() => noteOf(p, 0), 80); }
    from = null;
  });
  el.addEventListener('pointercancel', () => { from = null; });
  el.addEventListener('wheel', (e) => { e.preventDefault(); turn(e.deltaY < 0 ? 1 : -1); }, { passive: false });
  return el;
}

// a fader: vertical (top is 127) or horizontal (right is 127); a double-click centres one that rests there
function fader(id, x, a, b, horizontal, text, start) {
  const c = dev.controls[id], el = document.createElement('div');
  el.className = 'fader ' + (horizontal ? 'h' : 'v'); el.title = describe(id);
  if (horizontal) { el.style.left = a + 'px'; el.style.width = (b - a) + 'px'; el.style.top = (x - 5) + 'px'; }
  else { el.style.top = a + 'px'; el.style.height = (b - a) + 'px'; el.style.left = (x - 5) + 'px'; }
  const cap = document.createElement('div'); cap.className = 'cap'; el.appendChild(cap);
  const lbl = label(el, text, horizontal ? 18 : (b - a) + 6);
  let v = start;
  const show = () => {
    const k = v / 127;
    if (horizontal) cap.style.left = (k * (b - a)) + 'px'; else cap.style.top = ((1 - k) * (b - a)) + 'px';
    lbl.textContent = text + ' ' + v;
  };
  const set = (n) => { n = Math.max(0, Math.min(127, Math.round(n))); if (n !== v) { v = n; ccOf(c, v); } show(); };
  const at = (e) => { const r = el.getBoundingClientRect(); return horizontal ? (e.clientX - r.left) / r.width * 127 : (1 - (e.clientY - r.top) / r.height) * 127; };
  let dragging = false;
  el.addEventListener('pointerdown', (e) => { e.preventDefault(); capture(el, e); dragging = true; set(at(e)); });
  el.addEventListener('pointermove', (e) => { if (dragging) set(at(e)); });
  el.addEventListener('pointerup', () => { dragging = false; }); el.addEventListener('pointercancel', () => { dragging = false; });
  if (start === 64) el.addEventListener('dblclick', () => set(64));
  show();
  return el;
}

// a jog wheel: turned round by dragging on it (clockwise: forward), or scrolled; touching its top
// sends the touch note, as the unit's touch-sensitive platter does
function jog(id, touchId, x, y, r) {
  const c = dev.controls[id], t = dev.controls[touchId], el = document.createElement('div');
  el.className = 'c jog'; place(el, x, y); el.title = describe(id) + '\n\n' + describe(touchId);
  el.style.width = el.style.height = 2 * r + 'px';
  const mark = document.createElement('div'); mark.className = 'mark'; mark.style.transformOrigin = `50% ${r - 6}px`; el.appendChild(mark);
  let angle = 0, acc = 0, last = null;
  const centre = () => { const b = el.getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; };
  const turn = (deg) => {
    angle += deg; mark.style.transform = `rotate(${angle}deg)`;
    acc += deg; const n = Math.trunc(acc / 3); acc -= n * 3; sendTicks(c, n);
  };
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault(); capture(el, e);
    const [cx, cy] = centre(); last = Math.atan2(e.clientY - cy, e.clientX - cx);
    el.classList.add('touch'); if (t && t.num >= 0) noteOf(t, 127);
  });
  el.addEventListener('pointermove', (e) => {
    if (last === null) return;
    const [cx, cy] = centre(), a = Math.atan2(e.clientY - cy, e.clientX - cx);
    let d = a - last; if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI;
    last = a; turn(d * 180 / Math.PI);
  });
  const up = () => { if (last === null) return; last = null; el.classList.remove('touch'); if (t && t.num >= 0) noteOf(t, 0); };
  el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  el.addEventListener('wheel', (e) => { e.preventDefault(); turn(e.deltaY < 0 ? 6 : -6); }, { passive: false });
  return el;
}

function led(id, x, y, text) {
  const c = dev.controls[id], el = document.createElement('div');
  el.className = 'c led'; place(el, x, y); el.title = describe(id); label(el, text, 14);
  addLed(c.num, el);
  return el;
}

function build() {
  const make = (id, spec, mirror) => {
    if (!dev.controls[id]) return;
    let [x, y, kind, ...rest] = spec;
    if (mirror) x = W - x;
    let el;
    if (kind === 'btn' || kind === 'round') el = button(id, x, y, rest[0], kind === 'round');
    else if (kind === 'knob') el = knob(id, x, y, rest[0]);
    else if (kind === 'enc') el = encoder(id, x, y, rest[0], id === 'browse.turn' ? 'browse.press' : null);
    else if (kind === 'led') el = led(id, x, y, rest[0]);
    else if (kind === 'vfader') el = fader(id, x, rest[0], rest[1], false, id.endsWith('pitch') ? 'pitch' : id[0], id.endsWith('pitch') ? 64 : 127);
    else if (kind === 'hfader') el = fader(id, y, rest[0], rest[1], true, 'crossfader', 64);
    else if (kind === 'jog') el = jog(id, id[0] + '.jogtouch', x, y, rest[0]);
    if (el) { unit.appendChild(el); els[id] = el; }
  };
  for (const d of ['A', 'B']) for (const [k, spec] of Object.entries(DECK)) make(d + '.' + k, spec, d === 'B');
  for (const [id, spec] of Object.entries(MIXER)) make(id, spec, false);
  for (const [d, x] of [['A', 360], ['B', W - 380]]) { const n = document.createElement('div'); n.className = 'deckname'; n.textContent = d; n.style.left = x + 'px'; n.style.top = '470px'; unit.appendChild(n); }
}

// the unit scaled to fill the window
let scale = 1;
function fit() {
  const st = document.getElementById('stage').getBoundingClientRect();
  scale = Math.min((st.width - 16) / 1160, (st.height - 8) / 620);
  unit.style.transform = `scale(${scale})`;
}
window.addEventListener('resize', fit);

function paintStatus() {
  const live = taken && performance.now() - lastPing < 2000;
  statusEl.className = live ? 'on' : 'off';
  statusEl.textContent = live ? 'connected: the controller takes this as its Mixtrack Pro' : 'waiting for the controller (open controller.html in this browser)';
}
bus.on('ping', () => { lastPing = performance.now(); bus.send('midisim-hello', { device: DEVICE }); paintStatus(); });
bus.on('midisim-taken', (m) => { if (m.device === DEVICE) { taken = true; paintStatus(); } });
bus.on('midi-led', (m) => {
  const [, num, vel] = m.data || [];
  for (const el of byNote.get(num) || []) el.classList.toggle('lit', vel > 0);
});
setInterval(paintStatus, 1000);
window.addEventListener('pagehide', () => bus.send('midisim-bye', { device: DEVICE }));

dev = await (await fetch(new URL('../midi/' + DEVICE, import.meta.url), { cache: 'no-store' })).json();
build(); fit();
bus.send('midisim-hello', { device: DEVICE });
window.vjSim = { dev, send, sendTicks, els };          // for tests
