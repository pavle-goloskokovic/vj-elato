import { createBus } from './bus.js';
import { loadCatalogs, destockdAll, destockdCollection, spelunkrAll, miaAll, miaCollection, miaFromApi, fmtBytes, fmtTime } from './catalog.js';
import { supportsFolders, pickFolder, restoreFolder, requestAccess, scanFolder, scanServer, getFile, localThumb, saveCollections, COLLECTIONS_FILE } from './library.js';
import { Stage, DEFAULT_PARAMS, DEFAULT_MASTER } from './stage.js';
import { beatsNow } from './gl.js';
import { createSound } from './sound.js';
import { FLAT, cleanFit, isFlat } from './fit.js';
import { createLog } from './log.js';
import { createMidi } from './midi.js';
import { createLightShow } from './lightshow.js';
import { GENERATORS, GEN_BY_ID, genExtraDefaults } from './generators.js';
import { MILK_PRESETS } from './milkdrop-presets.js';
import { createFlight, hillShape } from './flight.js';

const log = createLog('controller');

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const bus = createBus('controller');
// "reset fx" on a deck puts every control back except loop and fit; on the master it
// leaves the crossfader, blackout and render size alone.
const KEEP_ON_RESET = new Set(['loop', 'fit', 'genA', 'genB', 'genC', 'genD', 'genE', 'genF', 'genG', 'genRes', 'flightReal', 'hudLight', 'hudHue', 'genText']);   // a generator's sliders shape the source, they are not effects
const KEEP_ON_MASTER_RESET = new Set(['crossfade', 'blackout', 'scale', 'bypass']);
const STORE_KEY = 'vj-elato-controller';

const state = {
  decks: {
    A: { clip: null, source: null, params: { ...DEFAULT_PARAMS }, playing: false, duration: 0 },
    B: { clip: null, source: null, params: { ...DEFAULT_PARAMS }, playing: false, duration: 0 },
  },
  master: { ...DEFAULT_MASTER },
  live: true,
  catalogs: null,
  library: null,          // { name, index, byUrl, byPath, files, handle }
  tab: 'destockd',
  lastStatus: 0,
  playerHasState: false,  // true once a live player has told us what it holds
  playerNeedsSync: false, // we synced a player while some clip's file was not yet reachable
  proxy: null,            // info from the local server's /proxy/info, when we run from it
  skipSegments: true,     // SponsorBlock: skip sponsor/intro/outro ranges in YouTube clips
  ytResults: [],          // last YouTube search
  ytBlocked: {},          // video id -> why YouTube will not play it here (age-restricted ...), learnt at the first try
};

// ---------- live preview stage ----------
const strip = $('#preview-strip');
const paneEls = { A: $('.pane[data-pane=A]', strip), out: $('.pane[data-pane=out]', strip), B: $('.pane[data-pane=B]', strip) };
const preview = new Stage({
  videos: { A: $('#pvA'), B: $('#pvB') },
  canvas: $('#preview-gl'),
  layout: () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const sr = strip.getBoundingClientRect();
    const rect = (el) => { const r = el.getBoundingClientRect(); return [Math.round((r.left - sr.left) * dpr), Math.round((r.top - sr.top) * dpr), Math.round(r.width * dpr), Math.round(r.height * dpr)]; };
    const out = rect(paneEls.out);
    // CSS-mode videos sit exactly over the output pane
    for (const v of strip.querySelectorAll('.css-clip')) {      // the boxes holding the video elements, active and standby alike
      const r = paneEls.out.getBoundingClientRect();
      Object.assign(v.style, { left: (r.left - sr.left - strip.clientLeft) + 'px', top: (r.top - sr.top - strip.clientTop) + 'px', width: r.width + 'px', height: r.height + 'px' });
    }
    return { canvas: [Math.round(sr.width * dpr), Math.round(sr.height * dpr)], fbo: [Math.max(out[2], 320), Math.max(out[3], 180)], panes: { out, A: rect(paneEls.A), B: rect(paneEls.B) } };
  },
});
// laid out in the next frame, not inside the observer: resizing there made Firefox report a "ResizeObserver loop" error at every start
let relayoutDue = 0;
new ResizeObserver(() => { if (!relayoutDue) relayoutDue = requestAnimationFrame(() => { relayoutDue = 0; preview.relayout(); }); }).observe(strip);
$('#live-preview').addEventListener('change', (e) => { state.live = e.target.checked; preview.setEnabled(state.live); persist(); });

// ---------- deck UI from template ----------
const deckEls = {};
for (const name of ['A', 'B']) {
  const el = $('#deck-template').content.firstElementChild.cloneNode(true);
  el.dataset.deck = name;
  $('.deck-name', el).textContent = name;
  $('.key', el).textContent = name === 'A' ? '1' : '2';
  if (name === 'A') $('.blend-only', el).remove();
  $('#decks').appendChild(el);
  deckEls[name] = el;
}

// A range with data-steps="0,3,4,6" is a stepped slider: its position is an
// index into that list, and data-labels gives the text shown for each step.
const steps = (input) => input.dataset.steps ? input.dataset.steps.split(',').map(Number) : null;
function readInput(input) {
  if (input.type === 'checkbox') return input.checked;
  if (input.tagName === 'SELECT') return isNaN(Number(input.value)) ? input.value : Number(input.value);
  if (input.type === 'color') return input.value;
  if (input.type === 'text') return input.value;
  const st = steps(input);
  if (st) return st[Math.min(st.length - 1, Math.max(0, Math.round(parseFloat(input.value))))];
  return parseFloat(input.value);
}
function showOutput(input) {
  if (input.type === 'color') { const out = input.parentElement.querySelector('output'); if (out) out.textContent = input.value; return; }
  // A slider is drawn as a bar, lit from its resting value to where it stands (--lo to --hi): from the
  // left end for most, from the middle for one that rests there, so a bar at rest is dark.
  if (input.type === 'range') {
    const min = parseFloat(input.min || 0), span = (parseFloat(input.max || 100) - min) || 1;
    const at = (parseFloat(input.value) - min) / span * 100, rest = (parseFloat(input.defaultValue) - min) / span * 100;
    const from = rest > 0.5 && rest < 99.5 ? rest : 0;
    input.style.setProperty('--lo', Math.min(at, from).toFixed(2) + '%'); input.style.setProperty('--hi', Math.max(at, from).toFixed(2) + '%');
  }
  const out = input.parentElement.querySelector('output');
  if (!out) return;
  const v = readInput(input);
  if (input.dataset.labels) { out.value = input.dataset.labels.split(',')[Math.round(parseFloat(input.value))] ?? String(v); return; }
  if (typeof v !== 'number') { out.value = ''; return; }
  if (input.dataset.unit === '%') { out.value = (v * 100).toFixed(1).replace(/\.0$/, '') + '%'; return; }
  const step = parseFloat(input.step || '1');
  out.value = step >= 1 ? String(v) : step >= 0.1 ? v.toFixed(1) : v.toFixed(2);
}
function bindInputs(root, attr, onChange) {
  for (const input of $$(`[${attr}]`, root)) {
    const key = input.getAttribute(attr);
    const fire = () => { showOutput(input); onChange(key, readInput(input)); };
    input.addEventListener('input', fire);
    input.addEventListener('change', fire);
    showOutput(input);
  }
}
function setInput(input, value) {
  const st = steps(input);
  if (input.type === 'checkbox') input.checked = !!value;
  else if (st) { const i = st.indexOf(Number(value)); input.value = i < 0 ? 0 : i; }
  else input.value = value;
  showOutput(input);
}

// A slider's name and value are written on its bar: the name's bare text gets an element to place.
for (const label of $$('.params label')) {
  const input = $('input[type=range], select, input[type=color]', label);          // a dropdown and a colour are bars too
  if (!input) continue;
  const name = document.createElement('span'); name.className = 'pname';
  while (label.firstChild && label.firstChild !== input) name.appendChild(label.firstChild);
  label.insertBefore(name, input);
}

for (const name of ['A', 'B']) {
  const el = deckEls[name];
  bindInputs(el, 'data-param', (key, value) => setParam(name, key, value));
  for (const btn of $$('[data-cmd]', el)) btn.addEventListener('click', () => command(btn.dataset.cmd, name));
  $('.reset', el).addEventListener('click', () => {
    for (const input of $$('[data-param]', el)) {
      const key = input.dataset.param;
      if (KEEP_ON_RESET.has(key) || key.startsWith('g_')) continue;          // a generator's settings shape the source, they are not effects
      setInput(input, DEFAULT_PARAMS[key]);
      setParam(name, key, DEFAULT_PARAMS[key]);
    }
  });
  $('.bars', el).addEventListener('click', () => {
    const input = $('[data-param=cropX]', el);
    const v = state.decks[name].params.cropX ? 0 : 0.125;
    setInput(input, v); setParam(name, 'cropX', v);
  });
  const scrub = $('.scrub', el);
  scrub.addEventListener('input', () => {
    const dur = state.decks[name].duration;
    if (dur) { const t = (scrub.value / 1000) * dur; bus.send('seek', { deck: name, time: t }); preview.seek(name, t); }
  });
}
// The generator row of a deck: shown while the deck holds a generator, its sliders named after
// what they do in that generator, the text box only for the one that draws text.
function showGenControls(name) {
  const el = deckEls[name], clip = state.decks[name].clip;
  const g = clip && clip.gen ? GEN_BY_ID[clip.gen] : null;
  $('.gen-params', el).classList.toggle('hidden', !g);
  if (!g) return;
  // the fixed sliders (three, up to seven) are for the generators written here, each shown when the generator names it; one made from an ISF shader has only its own settings
  $$('.gen-label', el).forEach((s, i) => { s.textContent = g.params[i] || ''; s.closest('label').classList.toggle('hidden', !g.params[i]); });
  $('.gen-text', el).classList.toggle('hidden', g.uses !== 'text');
  $('.gen-res', el).classList.toggle('hidden', !g.res);
  $$('.flight-only', el).forEach((l) => l.classList.toggle('hidden', !g.flight));
  // the generator's further settings: a row each under the three sliders, made when the generator changes
  const box = $('.gen-params', el);
  // Every generator is laid out alike: what shapes and moves it first, then what colours it. For
  // the ones written here that is the first two sliders, their further shape settings, then the
  // third slider (always the colour) and further colour settings.
  if (box.dataset.gen !== g.id) {
    for (const row of $$('.gen-x', box)) row.remove();
    box.dataset.gen = g.id;
    const third = $('[data-param=genC]', box).closest('label'), text = $('.gen-text', box);
    for (const e of g.extra || []) for (const row of genRows(name, e)) box.insertBefore(row, e.group === 'colour' ? text : third);
  }
  for (const input of $$('.gen-x [data-param]', box)) { const v = state.decks[name].params[input.dataset.param]; if (v !== undefined) setInput(input, v); else showOutput(input); }
}
// One further setting of a generator as rows of the deck's list: a slider, a two-position slider
// for a switch, a dropdown for a choice, a colour well, two sliders for a point. They carry
// data-param like every other row, so the knobs' cursor, the sound and the saved state take them as they are.
function genRows(name, e) {
  const key = 'g_' + e.key, esc = escapeHtml;
  const slider = (k, label, lo, hi, d, more = '') => `<label class="gen-x"><span class="pname">${esc(label)}</span><input type="range" data-param="${k}" min="${lo}" max="${hi}" step="${+((hi - lo) / 200).toPrecision(2) || 0.01}" value="${d}"${more}><output></output></label>`;
  const html = e.type === 'float' ? slider(key, e.label, e.min, e.max, e.default)
    : e.type === 'bool' ? `<label class="gen-x"><span class="pname">${esc(e.label)}</span><input type="range" data-param="${key}" min="0" max="1" step="1" value="${e.default ? 1 : 0}" data-steps="0,1" data-labels="off,on"><output></output></label>`
    : e.type === 'long' ? `<label class="gen-x"><span class="pname">${esc(e.label)}</span><select data-param="${key}">${e.values.map((v, i) => `<option value="${v}"${v === e.default ? ' selected' : ''}>${esc(e.labels[i])}</option>`).join('')}</select></label>`
    : e.type === 'color' ? `<label class="gen-x"><span class="pname">${esc(e.label)}</span><input type="color" data-param="${key}" value="${esc(e.default)}"><output></output></label>`
    : slider(key + 'X', e.label + ' x', e.min[0], e.max[0], e.default[0]) + slider(key + 'Y', e.label + ' y', e.min[1], e.max[1], e.default[1]);
  const tmp = document.createElement('div'); tmp.innerHTML = html;
  const rows = [...tmp.children];
  for (const row of rows) {
    const input = $('[data-param]', row);
    const fire = () => { showOutput(input); setParam(name, input.dataset.param, readInput(input)); };
    input.addEventListener('input', fire); input.addEventListener('change', fire);
    showOutput(input);
  }
  return rows;
}
function command(cmd, name) {
  bus.send(cmd, { deck: name });
  if (cmd === 'play') preview.play(name); else if (cmd === 'pause') preview.pause(name); else if (cmd === 'restart') preview.restart(name);
  state.decks[name].playing = cmd !== 'pause';
  persist();
}
// ---------- bypass and random ----------
// Bypass: the deck (or the master) is drawn without its effects while its button is on; nothing is
// reset, so switching it off brings the look back. Random: a few of the deck's effects are thrown
// to strong values and the rest put to rest, for a look nobody would have dialled in.
function paintBypass() {
  for (const n of ['A', 'B']) $('.bypass', deckEls[n]).classList.toggle('on', !!state.decks[n].params.bypass);
  $('#master-bypass').classList.toggle('on', !!state.master.bypass);
}
const RANDOM_LEFT = new Set(['opacity', 'speed', 'cropX', 'cropY', 'brightness', 'contrast', 'zoom', 'threshold', 'invert']);      // not thrown: what could leave the deck black, blank or off the screen
function randomFx(name, how = {}) {          // how: { count, strength } from the autopilot; by hand two to four effects at strong values
  const el = deckEls[name];
  const all = $$('.params:not(.gen-params) input[type=range][data-param]', el).filter((i) => !i.disabled && !RANDOM_LEFT.has(i.dataset.param) && !i.dataset.param.startsWith('cross'));
  const pick = new Set();
  const count = how.count ?? 2 + Math.floor(Math.random() * 3), strength = how.strength ?? 1;
  while (pick.size < Math.min(count, all.length)) pick.add(all[Math.floor(Math.random() * all.length)]);
  for (const input of all) {
    const key = input.dataset.param, st = steps(input);
    let v = DEFAULT_PARAMS[key];
    if (pick.has(input)) {
      if (st) { const others = st.filter((x) => x !== v); v = others[Math.floor(Math.random() * others.length)]; }
      else {
        const lo = parseFloat(input.min), hi = parseFloat(input.max), step = parseFloat(input.step) || 0.01, far = (0.3 + 0.6 * Math.random()) * strength;
        v = lo < 0 ? (Math.random() < 0.5 ? lo : hi) * far : lo + (hi - lo) * far;          // a slider that goes both ways: either way
        v = Math.round(v / step) * step;
      }
    }
    if (state.decks[name].params[key] === v) continue;
    setInput(input, v); setParam(name, key, v);
  }
  log.info('fx.random', `deck ${name}: ${[...pick].map((i) => i.dataset.param).join(', ')}`);
}
function setParam(name, key, value) {
  state.decks[name].params[key] = value;
  bus.send('deck', { deck: name, params: { [key]: value } });
  preview.setParams(name, { [key]: value });
  persist();
}
function setMaster(key, value) {
  state.master[key] = value;
  bus.send('master', { params: { [key]: value } });
  if (key !== 'scale') preview.setMaster({ [key]: value });   // the preview keeps its own small render size
  persist();
}
bindInputs(document, 'data-master', setMaster);
for (const n of ['A', 'B']) {
  $('.bypass', deckEls[n]).addEventListener('click', () => { setParam(n, 'bypass', !state.decks[n].params.bypass); paintBypass(); });
  $('.rand', deckEls[n]).addEventListener('click', () => randomFx(n));
}
$('#master-bypass').addEventListener('click', () => { setMaster('bypass', !state.master.bypass); paintBypass(); });
window.vjFxButtons = { random: randomFx };          // for tests

// ---------- tempo ----------
// The music's tempo is tapped in by hand: the taps of a run (one that pauses for two seconds
// starts anew) give the beats a minute, from the first to the last of up to eight, and the last
// tap is where a beat falls. One tap alone only moves the beat, which is how a tempo that has
// drifted off the music is put back on it. What goes by the beat (the strobe) reads both.
const tapBtn = $('#tap'), bpmField = $('#bpm');
let taps = [];
function setTempo(bpm, beatAt) {
  if (bpm != null) setMaster('bpm', Math.round(Math.max(40, Math.min(240, bpm)) * 10) / 10);
  if (beatAt != null) setMaster('beatAt', beatAt);
  showTempo();
}
function showTempo() { if (document.activeElement !== bpmField) bpmField.value = state.master.bpm; }
function tapTempo() {
  const now = Date.now();
  if (taps.length && now - taps[taps.length - 1] > 2000) taps = [];
  taps.push(now); if (taps.length > 8) taps.shift();
  setFollow(false);          // the hand takes over
  setTempo(taps.length > 1 ? 60000 * (taps.length - 1) / (now - taps[0]) : null, now);
  if (taps.length === 4) log.info('tempo.tap', `${state.master.bpm} BPM`);
}
tapBtn.addEventListener('click', tapTempo);
bpmField.addEventListener('change', () => { const v = parseFloat(bpmField.value); if (v > 0) { setFollow(false); setTempo(v, null); } bpmField.blur(); });

// Following the music: the beats the listening hears (sound.js) steer the tempo while they come
// evenly. Their spacing, taken as the middle one of the last few, gives a tempo; it is read as
// the half, the same or the double of the tempo that is set, whichever is nearest, so half and
// double stay as chosen. When it fits none of those for several beats running, the music has
// changed and its own tempo is taken. Each even beat also pulls the place of the beat a third of
// the way onto itself. Uneven or missing beats change nothing: the tempo runs on as it was.
const followBtn = $('#follow');
const follow = { on: false, heard: [], lockedAt: 0, off: 0 };
function setFollow(on) {
  if (follow.on === on) return;
  follow.on = on; follow.heard = []; follow.lockedAt = 0; follow.off = 0;
  followBtn.classList.toggle('on', on); followBtn.classList.remove('locked');
  if (on) log.info('tempo.follow', 'following the music');
}
function heardBeat(at) {
  if (!follow.on) return;
  const h = follow.heard; h.push(at); if (h.length > 9) h.shift();
  const gaps = h.slice(1).map((t, i) => t - h[i]).filter((g) => g > 240 && g < 1500);
  if (gaps.length < 4) return;
  const mid = [...gaps].sort((a, b) => a - b)[gaps.length >> 1];
  const even = gaps.filter((g) => Math.abs(g - mid) < mid * 0.08).length;
  if (even < Math.max(4, gaps.length - 2) || Math.abs(gaps[gaps.length - 1] - mid) > mid * 0.08) return;      // not a steady beat, or this one came out of step
  let heard = 60000 / mid;
  while (heard < 70) heard *= 2; while (heard > 180) heard /= 2;          // a beat heard at 60 or at 200 is taken as 120 or 100
  const now = state.master.bpm;
  let fit = null;
  for (const k of [1, 2, 0.5]) if (Math.abs(heard * k - now) < now * 0.08 && (fit == null || Math.abs(heard * k - now) < Math.abs(heard * fit - now))) fit = k;
  if (fit == null) { if (++follow.off < 4) return; fit = 1; }             // another tempo altogether, four beats running: the music has changed
  follow.off = 0;
  const bpm = Math.abs(heard * fit - now) > now * 0.08 ? heard * fit : now + (heard * fit - now) * 0.3;
  // where the clock stands at this beat, in its own beats: a heard beat belongs on a whole one (on a half one when the clock runs at half)
  const beatMs = 60000 / bpm, pos = (at - (state.master.beatAt || at)) / beatMs, step = Math.min(1, fit), err = pos - Math.round(pos / step) * step;
  setTempo(bpm, (state.master.beatAt || at) + err * beatMs * (follow.lockedAt ? 0.3 : 1));
  follow.lockedAt = at; followBtn.classList.add('locked');
}
setInterval(() => { if (follow.on && follow.lockedAt && Date.now() - follow.lockedAt > 2500) { follow.lockedAt = 0; followBtn.classList.remove('locked'); } }, 500);
followBtn.addEventListener('click', async () => {
  if (follow.on) { setFollow(false); return; }
  if (!state.sound.on) await soundSwitch(true);          // following needs the listening
  if (state.sound.on) setFollow(true);
});
$('#bpm-half').addEventListener('click', () => setTempo(state.master.bpm / 2, null));
$('#bpm-double').addEventListener('click', () => setTempo(state.master.bpm * 2, null));
// the tap button blinks on the beat, stronger on every fourth, so the tempo can be checked against the music by eye
setInterval(() => {
  const b = beatsNow(state.master), on = state.master.beatAt > 0 && ((b % 1) + 1) % 1 < 0.2;
  tapBtn.classList.toggle('beat', on); tapBtn.classList.toggle('bar', on && ((Math.floor(b) % 4) + 4) % 4 === 0);
}, 30);
// MilkDrop's "change every": this page picks another preset when the time is up and sets it like a hand would, so the player follows
setInterval(() => {
  for (const n of ['A', 'B']) {
    const d = state.decks[n], every = milkOn(n) ? Number(d.params.g_mEvery) || 0 : 0;
    if (!every || !d.playing) { d.milkAt = Date.now(); continue; }
    if (Date.now() - (d.milkAt || 0) < every * 1000) continue;
    d.milkAt = Date.now();
    const input = $('[data-param=g_mPreset]', deckEls[n]); if (!input) continue;
    let next = Math.floor(Math.random() * (input.options.length - 1)); if (next >= input.selectedIndex) next++;
    input.selectedIndex = next; input.dispatchEvent(new Event('change', { bubbles: true }));
  }
}, 500);
window.vjGen = { px: (id, x) => preview.renderer.genThumb({ id, time: 4.2, a: 0.5, b: 0.5, c: 0.5, x }, 96, 54) };          // for tests/isf_order.py: one small still of a generator with settings x
window.vjTempo = { tap: tapTempo, set: setTempo, follow: setFollow, heard: heardBeat, state: follow };          // for tests
window.vjStateBeatAt = () => state.master.beatAt;

// ---------- sound ----------
// This page listens (sound.js) and tells the player and its own preview what it hears; which
// slider follows what is kept here (state.mods: "A.zoom" -> { src, amt, min, max, wrap }) and sent
// along. The slider itself stays where it was put: the sound moves the picture, not the control.
state.mods = {}; state.sound = { on: false, device: '', gain: 1 };
const soundBtn = $('#sound-on'), soundIn = $('#sound-in'), soundNote = $('#sound-note'), meters = Object.fromEntries($$('.sound .meter').map((m) => [m.dataset.src, $('i', m)]));
const SOUND_HINT = 'right-click a slider to make it follow the sound';
const milkOn = (n) => !!(state.decks[n].clip && state.decks[n].clip.gen === 'milkdrop');
const sound = createSound((levels, wave) => {
  bus.send('audio', wave ? { levels, wave } : { levels }); preview.setAudio(levels);
  sound.state.wantWave = milkOn('A') || milkOn('B');          // the sound itself goes along only while a deck shows MilkDrop
  for (const k in meters) meters[k].style.width = Math.round((levels[k] || 0) * 100) + '%';
}, (at) => heardBeat(at));
function sendMods() { bus.send('mods', { mods: state.mods }); preview.setMods(state.mods); }
function paintMods() {
  for (const el of $$('.params label[data-mod]')) delete el.dataset.mod;
  for (const [key, m] of Object.entries(state.mods)) { const el = modInput(key); if (el) el.closest('label').dataset.mod = m.src; }
}
const modInput = (key) => { const [w, k] = key.split('.'); return w === 'M' ? $(`.master-params [data-master=${k}]`) : $(`.params [data-param=${k}]`, deckEls[w]); };
const modKey = (input) => (input.dataset.master ? 'M.' + input.dataset.master : input.closest('.deck').dataset.deck + '.' + input.dataset.param);
// a slider the sound can move: a plain one, not one of a few fixed steps, and not the clip's speed
const canFollow = (input) => input.type === 'range' && !steps(input) && (input.dataset.param || input.dataset.master) && input.dataset.param !== 'speed' && !!input.closest('.params');
function setMod(input, src, amt) {
  const key = modKey(input);
  if (!src || !amt) delete state.mods[key];
  else state.mods[key] = { src, amt, min: parseFloat(input.min), max: parseFloat(input.max), ...('wrap' in input.dataset ? { wrap: true } : {}) };
  sendMods(); paintMods(); persist();
}
function clearMods(which) { for (const k of Object.keys(state.mods)) if (k.startsWith(which + '.')) delete state.mods[k]; sendMods(); paintMods(); persist(); }
async function soundSwitch(on) {
  if (on) {
    const ok = await sound.start(state.sound.device);
    state.sound.on = ok; soundNote.textContent = ok ? SOUND_HINT : sound.state.error; soundNote.classList.toggle('bad', !ok);
    if (ok) { log.info('sound.on', 'listening'); listInputs(); } else log.warn('sound.fail', sound.state.error || '');
  } else { sound.stop(); state.sound.on = false; soundNote.textContent = SOUND_HINT; setFollow(false); }
  soundBtn.classList.toggle('on', state.sound.on); soundBtn.textContent = state.sound.on ? 'listening' : 'listen';
  persist();
}
async function listInputs() {
  const list = await sound.inputs();
  soundIn.innerHTML = '<option value="">default input</option>' + list.map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}</option>`).join('');
  soundIn.value = list.some((d) => d.id === state.sound.device) ? state.sound.device : '';
}
soundBtn.addEventListener('click', () => soundSwitch(!state.sound.on));
soundIn.addEventListener('change', () => { state.sound.device = soundIn.value; if (state.sound.on) soundSwitch(true); else persist(); });
$('#sound-gain').addEventListener('input', (e) => { state.sound.gain = parseFloat(e.target.value); sound.setGain(state.sound.gain); showOutput(e.target); persist(); });
// what a slider follows: right-click it
const modPop = $('#mod-pop'), modAmt = $('#mod-amt');
let modFor = null;
function openMod(input, x, y) {
  modFor = input;
  const m = state.mods[modKey(input)] || { src: '', amt: 0.3 };
  $('.mod-title', modPop).textContent = `${($('.pname', input.closest('label')) || input.closest('label')).textContent.trim()} follows`;
  for (const b of $$('.mod-src button', modPop)) b.classList.toggle('on', b.dataset.src === m.src);
  modAmt.value = Math.round(m.amt * 100); modAmt.nextElementSibling.textContent = modAmt.value + '%';
  modPop.classList.remove('hidden');
  modPop.style.left = Math.max(6, Math.min(window.innerWidth - modPop.offsetWidth - 6, x)) + 'px';
  modPop.style.top = Math.max(6, Math.min(window.innerHeight - modPop.offsetHeight - 6, y)) + 'px';
}
const closeMod = () => { modPop.classList.add('hidden'); modFor = null; };
document.addEventListener('contextmenu', (e) => {
  const label = e.target.closest('.params label'), input = label && $('input[type=range]', label);
  if (!input || !canFollow(input)) return;
  e.preventDefault(); openMod(input, e.clientX, e.clientY);
});
modPop.addEventListener('click', (e) => {
  const b = e.target.closest('.mod-src button'); if (!b || !modFor) return;
  setMod(modFor, b.dataset.src, parseFloat(modAmt.value) / 100 || 0.3);
  if (!b.dataset.src) closeMod(); else for (const x of $$('.mod-src button', modPop)) x.classList.toggle('on', x === b);
});
modAmt.addEventListener('input', () => {
  modAmt.nextElementSibling.textContent = modAmt.value + '%';
  const m = modFor && state.mods[modKey(modFor)]; if (m) setMod(modFor, m.src, parseFloat(modAmt.value) / 100);
});
document.addEventListener('mousedown', (e) => { if (modFor && !modPop.contains(e.target)) closeMod(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modFor) closeMod(); });
$('#master-reset').addEventListener('click', () => clearMods('M'));
for (const n of ['A', 'B']) $('.reset', deckEls[n]).addEventListener('click', () => clearMods(n));          // reset fx also lets go of the sound
window.vjSound = { sound, set: (which, key, src, amt) => setMod(modInput(which + '.' + key), src, amt), feed: (levels) => { bus.send('audio', { levels }); preview.setAudio(levels); } };      // for tests
$('#master-reset').addEventListener('click', () => {
  for (const input of $$('.master-params [data-master]')) {
    const key = input.dataset.master;
    if (KEEP_ON_MASTER_RESET.has(key)) continue;
    setInput(input, DEFAULT_MASTER[key]);
    setMaster(key, DEFAULT_MASTER[key]);
  }
});

// Push the whole state object into the inputs (after a restore).
function syncInputs() {
  for (const name of ['A', 'B']) {
    for (const input of $$('[data-param]', deckEls[name])) if (!input.dataset.param.startsWith('g_')) setInput(input, state.decks[name].params[input.dataset.param]);
    preview.setParams(name, state.decks[name].params);
    const d = state.decks[name];
    $('.title', deckEls[name]).textContent = d.clip ? d.clip.title : 'empty';
    setPaneThumb(name, d.clip);
    showGenControls(name);
  }
  for (const input of $$('[data-master]')) setInput(input, state.master[input.dataset.master]);
  showTempo();
  paintScenes();
  paintBypass();
  paintFit();
  paintMods(); preview.setMods(state.mods); $('#sound-gain').value = state.sound.gain; showOutput($('#sound-gain')); sound.setGain(state.sound.gain);
  const { scale, ...rest } = state.master; preview.setMaster(rest);
  $('#live-preview').checked = state.live; preview.setEnabled(state.live);
}

// ---------- persistence (survives a controller reload) ----------
const serializeClip = (c) => c && { ...c, local: undefined, localPath: c.local ? c.local.path : c.localPath };
let persistTimer;
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const decks = {};
    for (const name of ['A', 'B']) {
      const d = state.decks[name];
      decks[name] = { clip: serializeClip(d.clip), params: d.params, playing: d.playing };
    }
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ decks, master: state.master, live: state.live, skipSegments: state.skipSegments, show: state.show, mods: state.mods, sound: state.sound, fit: { ...state.fit, grid: false }, auto: state.auto, scenes: state.scenes, sceneScope: state.sceneScope })); } catch { /* storage blocked */ }
  }, 300);
}
function loadPersisted() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch { return null; }
}

// ---------- player link ----------
const playerPill = $('#player-status'), gpuStatus = $('#gpu-status');

// Offline awareness: the catalog tabs then list only what the stick holds, YouTube says so,
// and the header shows it. Loads of streams still go through the safe load, which keeps the
// current clip on screen when a source does not answer.
state.online = navigator.onLine !== false;
function setOnline(on) {
  state.online = on;
  log[on ? 'info' : 'warn']('network', on ? 'online' : 'offline');
  $('#net-status').classList.toggle('hidden', on);
  if (state.tab !== 'url') render();
}
window.addEventListener('online', () => setOnline(true));
window.addEventListener('offline', () => setOnline(false));
// Held for as long as this tab is open: the player asks for it to tell a closed controller from
// one that is only in the background, where timers are throttled and the pings come late.
if (navigator.locks) navigator.locks.request('vj-elato-controller', { mode: 'shared' }, () => new Promise(() => {}));
bus.on('hello', () => sendSync());
bus.on('status', onStatus);
bus.on('state', (m) => { adoptPlayerState(m); onStatus(m); });
setInterval(() => bus.send('ping'), 500);   // message handlers are not throttled in hidden tabs; timers are
setInterval(() => {
  const now = Date.now(), on = now - state.lastStatus < 2000;
  for (const [id, p] of players) if (now - p.at > 2000) players.delete(id);
  const many = players.size > 1;
  playerPill.textContent = !on ? 'no player' : many ? `${players.size} players open` : 'player connected';
  playerPill.className = 'pill ' + (!on ? 'off' : many ? 'warn' : 'on');
  playerPill.title = many ? 'More than one player window is open. Each one draws the whole show, which costs frame rate, and a camera may open in only one of them. The decks here follow the one in full screen (else the visible one, else the one opened first). Close the others unless they are meant.' : '';
  if (many !== manyPlayers) { manyPlayers = many; if (many) log.warn('player.many', `${players.size} player windows are open`); }
  if (!on) { gpuStatus.textContent = ''; state.playerHasState = false; }
}, 500);

// Several player windows may be open (one left behind in another tab, or one per screen). Each
// reports its own decks, and one of them may have failed where another plays: taken in turn, the
// reports made a deck flip between playing and failed four times a second and a fresh load look
// failed at once. So the decks here follow one player only: the one in full screen, else a
// visible one, else the one opened first.
const players = new Map();
let manyPlayers = false;
function leadPlayer(m) {
  const now = Date.now(), id = m.id || 'one';
  players.set(id, { at: now, rank: (m.fullscreen ? 2 : 0) + (m.visible === false ? 0 : 1), since: m.since || 0 });
  let lead = id;
  for (const [k, p] of players) {
    if (now - p.at > 2000) continue;
    const q = players.get(lead);
    if (p.rank > q.rank || (p.rank === q.rank && p.since < q.since)) lead = k;
  }
  return lead === id;
}
function onStatus(m) {
  state.lastStatus = Date.now();
  if (!leadPlayer(m)) return;
  for (const name of ['A', 'B']) updateDeckStatus(name, m.decks[name]);
  gpuStatus.textContent = m.gpu ? `${m.fps || 0} fps · ${m.gpu.replace(/^ANGLE \((.*)\)$/, '$1').split(',').slice(0, 2).join(',').slice(0, 48)}` : 'no WebGL';
}

function updateDeckStatus(name, s) {
  if (!s) return;
  const el = deckEls[name], d = state.decks[name];
  d.duration = s.duration || 0;
  // frozen = not paused, ready, but the time has not moved for ~3 s (a stick clip whose data vanished)
  if (!s.paused && s.ready && d.lastTime === s.time && s.time > 0 && !(d.clip && d.clip.gen)) d.frozenSince = d.frozenSince || Date.now(); else d.frozenSince = 0;
  const stuckNow = !!(d.frozenSince && Date.now() - d.frozenSince > 3000);
  if (stuckNow && !d.stuck) log.warn('clip.stall', `deck ${name} frozen at ${s.time.toFixed(1)} s`, { title: d.clip && d.clip.title, via: d.source && d.source.via });
  if (s.error && s.error !== d.lastError) log.error('clip.error', `deck ${name}: ${s.error}`, { title: d.clip && d.clip.title });
  d.stuck = stuckNow;
  d.lastError = s.error || null;
  d.lastTime = s.time || 0;          // used to resume a reloaded player where it was
  $('.t', el).textContent = fmtTime(s.time);
  $('.d', el).textContent = fmtTime(s.duration);
  const scrub = $('.scrub', el);
  if (!scrub.matches(':active') && s.duration) scrub.value = Math.round((s.time / s.duration) * 1000);
  const badge = $('.badge', paneEls[name]);
  // A clip we sent is "pending" until the player says it plays. The player keeps the previous
  // clip on screen meanwhile; if the new one fails, fall back to the previous clip here too.
  if (d.pendingClip) {
    if (s.loading && s.asking) {      // the player's browser is asking whether it may use the camera, and full screen hides the question
      badge.textContent = 'camera: waiting to be allowed in the player window (leave full screen there and allow it)'; badge.className = 'badge error';
      if (!d.askLogged) { d.askLogged = true; log.warn('cam.asking', `deck ${name}: the player window is waiting for camera permission`, { title: d.pendingClip.title }); }
    }
    else if (s.loading) { badge.textContent = 'loading ' + sourceLabel(d.source) + '…'; badge.className = 'badge'; }
    else if (s.error && !(s.meta && s.meta.key === d.pendingClip.key)) {
      const failed = d.pendingClip;
      d.clip = d.prevClip; d.source = d.prevSource; d.pendingClip = null;
      $('.title', deckEls[name]).textContent = d.clip ? d.clip.title : 'empty';
      setPaneThumb(name, d.clip);
      showGenControls(name);
      badge.textContent = `could not load "${failed.title}": ${s.error}`; badge.className = 'badge error';
      log.error('clip.loadfail', `deck ${name}: "${failed.title}" ${s.error}`, { url: failed.url, kind: d.source && d.source.kind, via: d.source && d.source.via });
      persist();
    } else if (s.meta && s.meta.key === d.pendingClip.key) { d.pendingClip = null; }
  }
  if (d.pendingClip) { /* badge already says loading */ }
  else if (s.error) { badge.textContent = s.error; badge.className = 'badge error'; }
  else if (d.clip) {
    badge.className = 'badge';
    badge.textContent = sourceLabel(d.source) + stallNote(d.clip, d.source) + (s.paused ? ' · paused' : s.ready ? '' : ' · buffering');
  } else badge.textContent = '';
  $('.mode', el).textContent = d.clip ? (s.mode === 'gl' ? 'webgl' : 'css only') : '';
  $('.mode', el).title = s.mode === 'gl' ? 'All effects available' : 'This source does not allow WebGL to read it (no CORS). Only the basic filters apply.';
  d.mode = s.mode;
  const anyGl = ['A', 'B'].some((n) => state.decks[n].clip && state.decks[n].mode === 'gl');
  const anyClip = ['A', 'B'].some((n) => state.decks[n].clip);
  $('#master-hint').classList.toggle('hidden', anyGl || !anyClip);
  updateAvailability(name, s.mode, anyGl, anyClip);
  syncPreview(name, s);
  if (name === 'B') midi.refreshLeds();
}

// Grey out what cannot act: WebGL-only effects on a CSS deck, feedback and the TV set when no
// deck is on WebGL, and the transport of an empty deck. Parameters of an empty deck stay
// live so a deck can be preset before a clip is loaded. Everything the CSS path has
// (blur included) also exists in the shader, so nothing is disabled on a WebGL deck.
const GL_ONLY = new Set(['pixelate', 'rgbShift', 'posterize', 'threshold', 'mirror', 'kaleido', 'palette', 'edges', 'halftone', 'dither', 'ledWall', 'ripple', 'spiral', 'glitch',
  'ascii', 'riso', 'warp', 'radialBlur', 'stretch', 'stretchGrid', 'interference', 'grain', 'lumalines', 'scanMod', 'fisheye', 'photocopy', 'glow', 'rays', 'glass', 'rim', 'colorCast', 'relief', 'drift', 'bump', 'hatch', 'tiles', 'lens', 'displace', 'crossPush', 'crossKey', 'crossTint', 'crossMosh', 'crossMoshBlock', 'crossMoshBy', 'crossMoshBloom']);
const GL_MASTER = new Set(['feedback', 'fbZoom', 'fbRotate', 'fbHue', 'fbKey', 'fbX', 'fbY', 'fbTilt', 'fbBlur', 'camSmear', 'vhs', 'vhsTrack', 'vhsDetail', 'crt', 'crtCurve', 'crtType', 'crtConv', 'tvSignal', 'tvVHold', 'tvHHold', 'tvGhost', 'tvDelay', 'tvHum', 'tvBright']);
function setAvailable(input, on, why) {
  input.disabled = !on;
  const label = input.closest('label') || input;
  label.classList.toggle('off', !on);
  if (label.dataset.tip === undefined) label.dataset.tip = label.title;     // the control's own tooltip comes back with it
  label.title = on ? label.dataset.tip : why;
}
function updateAvailability(name, mode, anyGl, anyClip) {
  const el = deckEls[name], loaded = !!state.decks[name].clip;
  for (const input of $$('[data-param]', el)) {
    const k = input.dataset.param;
    const o = state.decks[name === 'A' ? 'B' : 'A'];
    // the mosh going by this deck's own movement needs no other deck; the choice of whose movement is always there
    if (k === 'crossMoshBy' || (k.startsWith('crossMosh') && state.decks[name].params.crossMoshBy === 'self')) setAvailable(input, !loaded || mode === 'gl', 'Needs WebGL: this deck plays a stream the browser cannot read. Use a stick clip or the local server.');
    else if (k.startsWith('cross')) setAvailable(input, (!loaded || mode === 'gl') && !!o.clip && o.mode === 'gl', 'The other deck acting on this one: both decks have to be drawn by WebGL (a stream the browser cannot read cannot act or be acted on), and the other deck needs a clip.');
    else if (GL_ONLY.has(k)) setAvailable(input, !loaded || mode === 'gl', 'Needs WebGL: this deck plays a stream the browser cannot read. Use a stick clip or the local server.');
  }
  for (const b of $$('[data-cmd], .scrub', el)) b.disabled = !loaded;
  if (loaded && (state.decks[name].clip.gen || state.decks[name].clip.cam || state.decks[name].clip.image)) $('.scrub', el).disabled = true;      // a generator, a camera or a still has no length to scrub
  for (const input of $$('[data-master]')) if (GL_MASTER.has(input.dataset.master)) setAvailable(input, !anyClip || anyGl, 'Feedback, camera, VHS, TV and CRT need a deck on WebGL.');
}

// Keep the preview in step with the player: nudge it when it drifts, but only
// into a range the element can actually seek to, at most every 2 s, and give
// up on a source that answers seeks by jumping to 0 (a host without Range
// support). The preview then simply free-runs from the start.
function syncPreview(name, s) {
  const d = state.decks[name], pv = preview.videos[name];
  if (d.clip && d.clip.gen) { if (state.live) preview.syncGen(name, s.time || 0, s.paused); return; }
  if (!state.live || !d.clip || d.clip.image || pv.readyState < 1 || !s.ready) return;
  if (s.paused && !pv.paused) pv.pause();
  if (!s.paused && pv.paused && !pv.ended) preview.play(name);
  if (s.paused || pv.seeking || d.noSeek || d.clip.cam) return;          // a camera is live on both sides: nothing to line up
  const drift = Math.abs(pv.currentTime - s.time);
  const now = Date.now();
  if (d.seekAt && now - d.seekAt < 2000) {
    if (d.seekTarget != null && !d.seekChecked && now - d.seekAt > 600) {
      d.seekChecked = true;
      if (Math.abs(pv.currentTime - d.seekTarget) > 1.5 && pv.currentTime < 0.5) d.noSeek = true;
    }
    return;
  }
  if (drift <= 0.6) return;
  let can = false;
  for (let i = 0; i < pv.seekable.length; i++) if (s.time >= pv.seekable.start(i) && s.time <= pv.seekable.end(i)) can = true;
  if (!can) return;
  d.seekAt = now; d.seekTarget = s.time; d.seekChecked = false;
  pv.currentTime = s.time;
}

// A running player answers 'state?' with what it holds; adopt it rather than
// restarting its clips.
function adoptPlayerState(m) {
  // A player that holds nothing was opened just now (both pages started together, the player first):
  // there is nothing to adopt, and taking its empty state left our saved clips on the decks without
  // ever loading them, marked "css only". It gets our saved set instead, as after its 'hello'.
  const holds = (n) => m.decks[n] && m.decks[n].meta && m.decks[n].meta.key;
  if (!holds('A') && !holds('B') && (state.decks.A.clip || state.decks.B.clip)) { sendSync(); loadPreviews(true); return; }
  state.playerHasState = true;
  for (const name of ['A', 'B']) {
    const s = m.decks[name];
    if (!s) continue;
    state.decks[name].params = { ...DEFAULT_PARAMS, ...s.params };
    state.decks[name].playing = !s.paused;
    if (s.meta && s.meta.key) {
      state.decks[name].clip = clipFromMeta(s.meta);
      state.decks[name].source = null;
    }
  }
  state.master = { ...DEFAULT_MASTER, ...m.master };
  syncInputs();
  loadPreviews(false);
  persist();
}

function sendSync() {
  const decks = {};
  for (const name of ['A', 'B']) {
    const d = state.decks[name];
    decks[name] = { params: d.params, source: d.source, meta: d.clip ? clipMeta(d.clip) : null, playing: d.playing, time: d.lastTime || preview.videos[name].currentTime || 0 };
  }
  bus.send('sync', { decks, master: state.master, mods: state.mods, fit: state.fit });
  state.playerHasState = true;
  state.playerNeedsSync = ['A', 'B'].some((n) => state.decks[n].clip && !state.decks[n].source);
}
const clipMeta = (c) => ({ skips: state.skipSegments && c.segments ? c.segments.map((s) => [s.start, s.end]) : [], key: c.key, title: c.title, thumb: c.thumb && !c.thumb.startsWith('blob:') ? c.thumb : '', url: c.url || null, localPath: c.local ? c.local.path : (c.localPath || null), in: c.in || 0, out: c.out || null, source: c.source, gen: c.gen || null, cam: c.cam || null, image: !!c.image });
const clipFromMeta = (m) => ({ key: m.key, title: m.title, thumb: m.thumb, url: m.url, localPath: m.localPath, in: m.in, out: m.out, source: m.source, gen: m.gen || undefined, cam: m.cam || undefined, image: m.image || undefined, youtube: m.source === 'youtube', segments: (m.skips || []).map(([start, end]) => ({ start, end })) });

$('#open-player').addEventListener('click', () => window.open('player.html', 'vj-elato-player'));

// ---------- resolving and loading clips ----------
async function resolveSource(clip) {
  if (clip.gen) return { kind: 'gen', gen: clip.gen };
  if (clip.cam) return { kind: 'cam', deviceId: clip.cam };
  if (clip.image) return state.proxy && /^https?:/.test(clip.url) && new URL(clip.url).origin !== location.origin ? { kind: 'image', url: proxyUrl(clip.url), via: 'proxy' } : { kind: 'image', url: clip.url };
  const local = clip.local
    || (state.library && clip.url && state.library.byUrl.get(clip.url))
    || (state.library && clip.localPath && state.library.byPath.get(clip.localPath));
  if (local && local.url) return { kind: 'url', url: local.url, via: 'stick' };
  if (local) {
    try { return { kind: 'file', file: await getFile(local) }; }
    catch (e) { console.warn('local file failed, falling back to URL', e); }
  }
  if (clip.url && state.proxy) return { kind: 'url', url: proxyUrl(clip.url), via: 'proxy' };
  if (clip.youtube) { alert('YouTube needs the local server with yt-dlp (run from the stick).'); return null; }
  if (clip.url) return { kind: 'url', url: clip.url };
  return null;
}
const IMAGE_RE = /^[^?#]*\.(png|jpe?g|gif|webp|avif|svg|bmp)([?#]|$)/i;
const YT_RE = /^(https?:\/\/)?(www\.|m\.)?(youtube\.com\/(watch\?.*v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/;
const proxyUrl = (u) => new URL('proxy?url=' + encodeURIComponent(u), location.href).href;

async function loadClip(name, clip) {
  const d = state.decks[name];
  // A MilkDrop preset's card: the deck holds "MilkDrop" whichever preset shows. On a deck that already does, the card only
  // changes the preset, which blends over; a fresh load would start the whole thing anew.
  let milkPreset = null;
  if (clip.gen === 'milkdrop' && clip.preset != null) {
    milkPreset = clip.preset; clip = genClip(GEN_BY_ID.milkdrop);
    if (d.clip && d.clip.gen === 'milkdrop' && !d.pendingClip) { setMilkPreset(name, milkPreset); log.info('clip.preset', `deck ${name}: MilkDrop preset ${MILK_PRESETS[milkPreset]}`); return; }
  }
  // the same clip asked for again while it is still on its way: the first request stands (starting over only makes a slow source slower)
  if (d.pendingClip && d.pendingClip.key && d.pendingClip.key === clip.key && Date.now() - (d.pendingAt || 0) < 45000) return;
  d.pendingAt = Date.now(); d.askLogged = false;
  const source = await resolveSource(clip);
  if (!source) { alert('This clip is not on the stick (or the folder is not connected) and has no URL.'); return; }
  if (clip.gen && !(d.clip && d.clip.gen === clip.gen)) {          // another generator: its further settings start at rest, the last one's are let go
    for (const k of Object.keys(d.params)) if (k.startsWith('g_')) delete d.params[k];
    const fresh = genExtraDefaults(clip.gen);
    if (milkPreset != null) fresh.g_mPreset = milkPreset;
    Object.assign(d.params, fresh);
    bus.send('deck', { deck: name, params: fresh }); preview.setParams(name, fresh);
    for (const k of Object.keys(state.mods)) if (k.startsWith(name + '.g_')) delete state.mods[k];
    sendMods();
  }
  if (!d.pendingClip) { d.prevClip = d.clip; d.prevSource = d.source; }     // what the player keeps showing meanwhile
  d.pendingClip = clip;
  d.clip = clip; d.source = source; d.playing = true; d.duration = 0; d.noSeek = false; d.seekAt = 0;
  bus.send('load', { deck: name, source, meta: clipMeta(clip) });
  log.info('clip.load', `deck ${name} <- ${clip.title}`, { source: clip.source, kind: source.kind, via: source.via, url: clip.url || clip.localPath });
  if (state.live) preview.load(name, source, clipMeta(clip));
  $('.title', deckEls[name]).textContent = clip.title;
  setPaneThumb(name, clip);
  showGenControls(name);
  const badge = $('.badge', paneEls[name]);
  badge.textContent = 'loading ' + sourceLabel(source) + '…'; badge.className = 'badge';
  persist();
}
// A proxied stream heavier than half the host's measured throughput may stall: warn on the badge.
function stallNote(clip, source) {
  if (!source || source.via !== 'proxy' || !state.proxy || !state.proxy.speed) return '';
  if (clip.stall) return ' · may stall';
  if (!clip.bytes || !clip.duration) return '';
  const host = (() => { try { const h = new URL(clip.url).hostname; return h.endsWith('archive.org') ? 'archive.org' : h.includes('youtube') ? 'youtube' : h; } catch { return ''; } })();
  const mbps = state.proxy.speed[host];
  if (!mbps) return '';
  return clip.bytes * 8 / clip.duration / 1e6 * 2 > mbps ? ' · may stall' : '';
}
const sourceLabel = (src) => !src ? '' : src.kind === 'gen' ? 'generator' : src.kind === 'cam' ? 'camera' : src.kind === 'image' ? 'picture' : src.kind === 'file' || src.via === 'stick' ? 'stick' : src.via === 'proxy' ? 'proxy' : 'stream';

// After a restore: feed the preview stage, and the player where it needs it.
// A clip that was reachable only as a stream (folder not yet reconnected)
// is upgraded to its stick file once the folder is back, so the WebGL
// effects return; the player is moved to the file at its current time.
async function loadPreviews(syncPlayer) {
  let changed = false;
  for (const name of ['A', 'B']) {
    const d = state.decks[name];
    if (!d.clip) continue;
    const hadStream = d.source && d.source.kind === 'url' && !d.source.via;
    if (!d.source || (hadStream && state.library)) {
      const src = await resolveSource(d.clip);
      if (!src || (hadStream && src.kind === 'url')) continue;      // nothing new
      d.source = src; d.noSeek = false; d.seekAt = 0; changed = true;
      if (hadStream && state.playerHasState) bus.send('load', { deck: name, source: src, meta: { ...clipMeta(d.clip), time: d.lastTime || 0, paused: !d.playing } });
    }
    if (d.source && state.live) preview.load(name, d.source, { ...clipMeta(d.clip), time: d.lastTime || 0, paused: !d.playing });
    $('.badge', paneEls[name]).textContent = sourceLabel(d.source);
    setPaneThumb(name, d.clip);
  }
  if (syncPlayer && changed && state.playerNeedsSync) sendSync();
  updateFolderHint();
}
function updateFolderHint() {
  const waiting = ['A', 'B'].some((n) => { const d = state.decks[n]; return d.clip && (!d.source || (d.source.kind === 'url' && d.clip.localPath)) && !state.library; });
  $('#folder-hint').classList.toggle('hidden', !waiting);
}

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input[type=search], input[type=url], input[type=text]')) return;
  if ((e.key === 'i' || e.key === 'I') && !e.ctrlKey && !e.metaKey && !e.altKey) setBar(!document.body.classList.contains('bar-off'));
  if (e.key === '1') toggleDeck('A');
  if (e.key === '2') toggleDeck('B');
  if ((e.key === 't' || e.key === 'T') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.target.matches('input[type=number]')) tapTempo();
  if (e.key === 'b' || e.key === 'B') { const cb = $('#blackout'); cb.checked = !cb.checked; setMaster('blackout', cb.checked); }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    if (e.target.matches('input[type=range]')) return;
    const cf = $('#crossfade');
    const v = Math.min(1, Math.max(0, parseFloat(cf.value) + (e.key === 'ArrowRight' ? 0.05 : -0.05)));
    setInput(cf, v); setMaster('crossfade', v); e.preventDefault();
  }
});
// The top bar is setup and status; during a show it is hidden and only warnings float in the corner.
// ---------- the fit to the wall ----------
// Where the output's four corners sit, the trim and the mask (fit.js) are kept here and sent to
// the player, which does the warping; the preview stays square. The pad shows the projector's
// whole picture with a margin round it, since a corner may be pulled a little outside.
state.fit = FLAT();
const fitPanel = $('#fit-panel'), fitPad = $('#fit-pad'), fitPins = $$('.pin', fitPad);
let fitSel = 0;
const PAD_LO = -0.15, PAD_SPAN = 1.3;          // the pad runs from -15 % to 115 % of the screen
function paintFit() {
  const f = state.fit;
  fitPins.forEach((p, i) => { p.style.left = (f.corners[i][0] - PAD_LO) / PAD_SPAN * 100 + '%'; p.style.top = (f.corners[i][1] - PAD_LO) / PAD_SPAN * 100 + '%'; p.classList.toggle('sel', i === fitSel); });
  $('#fit-quad').setAttribute('points', f.corners.map((c) => `${c[0] * 100},${c[1] * 100}`).join(' '));
  $('#fit-grid').checked = f.grid; $('#fit-mask').value = f.mask;
  $('#fit-trim').value = f.trim; $('#fit-trim').nextElementSibling.textContent = Math.round(f.trim * 100) + '%';
  $('#fit-toggle').classList.toggle('set', !isFlat(f) || f.trim > 0 || f.mask !== 'none');
}
function setFit(change, tell = true) {
  state.fit = cleanFit({ ...state.fit, ...change });
  paintFit(); persist();
  if (tell) bus.send('fit', { fit: state.fit });
}
function openFit(on) {
  fitPanel.classList.toggle('hidden', !on); $('#fit-toggle').classList.toggle('on', on);
  if (!on && state.fit.grid) setFit({ grid: false });          // the grid never stays up behind a closed panel
  if (on) { paintFit(); fitPad.focus(); }
}
$('#fit-toggle').addEventListener('click', () => openFit(fitPanel.classList.contains('hidden')));
$('#fit-close').addEventListener('click', () => openFit(false));
$('#fit-grid').addEventListener('change', (e) => setFit({ grid: e.target.checked }));
$('#fit-mask').addEventListener('change', (e) => setFit({ mask: e.target.value }));
$('#fit-trim').addEventListener('input', (e) => setFit({ trim: parseFloat(e.target.value) }));
$('#fit-reset').addEventListener('click', () => { setFit({ ...FLAT(), grid: state.fit.grid }); log.info('fit.reset', 'output fit reset'); });
const moveCorner = (i, x, y) => { const corners = state.fit.corners.map((c) => [...c]); corners[i] = [x, y]; setFit({ corners }); };
fitPad.addEventListener('pointerdown', (e) => {
  const r = fitPad.getBoundingClientRect(), at = (ev) => [PAD_LO + (ev.clientX - r.left) / r.width * PAD_SPAN, PAD_LO + (ev.clientY - r.top) / r.height * PAD_SPAN];
  const p = at(e);
  fitSel = state.fit.corners.reduce((best, c, i) => (Math.hypot(c[0] - p[0], c[1] - p[1]) < Math.hypot(state.fit.corners[best][0] - p[0], state.fit.corners[best][1] - p[1]) ? i : best), 0);
  fitPad.setPointerCapture(e.pointerId); fitPad.focus(); moveCorner(fitSel, ...p);
  const move = (ev) => moveCorner(fitSel, ...at(ev));
  const up = () => { fitPad.removeEventListener('pointermove', move); fitPad.removeEventListener('pointerup', up); log.info('fit.corner', `corner ${fitSel + 1} at ${state.fit.corners[fitSel].map((v) => v.toFixed(3)).join(', ')}`); };
  fitPad.addEventListener('pointermove', move); fitPad.addEventListener('pointerup', up);
  e.preventDefault();
});
fitPad.addEventListener('keydown', (e) => {
  const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (e.key === 'Tab') { fitSel = (fitSel + (e.shiftKey ? 3 : 1)) % 4; paintFit(); e.preventDefault(); return; }
  if (!d) return;
  const step = e.shiftKey ? 0.01 : 0.001, c = state.fit.corners[fitSel];
  moveCorner(fitSel, c[0] + d[0] * step, c[1] + d[1] * step);
  e.preventDefault(); e.stopPropagation();          // not the crossfader's arrows
});
bus.on('fit-set', (m) => { setFit(m.fit, false); });          // a corner dragged on the output itself
window.vjFit = { set: (change) => setFit(change), get: () => state.fit, open: openFit };          // for tests

// ---------- scenes ----------
// A scene is a look without its clips: the effects of both decks (the cross effects and the mosh
// among them, and deck B's blend mode), the master effects, and what follows the sound. Left out
// is what belongs to the playing, not to the look: opacity, speed, loop, fit, the crop, bypass;
// the crossfader, blackout, the render size, the tempo. A generator's own settings are kept with
// the generator's name and only brought back to a deck that holds that generator.
// Bringing a scene back writes every value like a hand would, and what the scene does not hold
// goes to rest: a scene is a whole look, not something laid over the one that is there.
const SCENES = 12, SCENE_DECK_LEFT = new Set(['opacity', 'speed', 'loop', 'fit', 'cropX', 'cropY', 'bypass', 'genA', 'genB', 'genC', 'genText']);
const SCENE_MASTER_LEFT = new Set(['crossfade', 'blackout', 'scale', 'bpm', 'beatAt', 'bypass']);
state.scenes = Array(SCENES).fill(null); state.sceneScope = { A: true, B: true, M: true };
const sceneRow = $('#scenes'), sceneSlots = $$('.slot', sceneRow), sceneMenu = $('#scene-menu');
let sceneNow = -1, sceneArmed = false, sceneUndo = null, sceneMenuFor = -1;
function paintScenes() {
  sceneSlots.forEach((b, i) => { const s = state.scenes[i]; b.textContent = s && s.name ? `${i + 1} ${s.name}` : String(i + 1); b.classList.toggle('full', !!s); b.classList.toggle('now', i === sceneNow); });
  $('#scene-store').classList.toggle('on', sceneArmed);
  for (const c of $$('[data-scope]', sceneRow)) c.checked = !!state.sceneScope[c.dataset.scope];
}
function sceneSnapshot(name) {
  const s = { name: name || '', gen: {}, mods: { ...state.mods } };
  for (const n of ['A', 'B']) {
    const p = state.decks[n].params, clip = state.decks[n].clip;
    s[n] = {};
    for (const k of Object.keys(DEFAULT_PARAMS)) if (!SCENE_DECK_LEFT.has(k)) s[n][k] = p[k] ?? DEFAULT_PARAMS[k];
    if (clip && clip.gen) { const g = {}; for (const k of Object.keys(p)) if (k.startsWith('g_') || /^gen[ABC]$/.test(k)) g[k] = p[k]; s.gen[n] = { id: clip.gen, params: g }; }
  }
  s.M = {};
  for (const k of Object.keys(DEFAULT_MASTER)) if (!SCENE_MASTER_LEFT.has(k)) s.M[k] = state.master[k] ?? DEFAULT_MASTER[k];
  return s;
}
function storeScene(i) {
  sceneUndo = { i, was: state.scenes[i] };
  state.scenes[i] = sceneSnapshot(state.scenes[i] && state.scenes[i].name);
  sceneNow = i; sceneArmed = false;
  $('#scene-undo').classList.toggle('hidden', !sceneUndo.was); clearTimeout(storeScene.t); storeScene.t = setTimeout(() => $('#scene-undo').classList.add('hidden'), 8000);
  paintScenes(); persist(); saveScenes(); log.info('scene.store', `scene ${i + 1} stored`);
}
// parts: which of A, B, M to change (the row's switches unless told otherwise: the autopilot asks for one deck only)
function recallScene(i, parts = state.sceneScope) {
  const s = state.scenes[i]; if (!s) return false;
  for (const n of ['A', 'B']) {
    if (!parts[n] || !s[n]) continue;
    const el = deckEls[n], p = state.decks[n].params, clip = state.decks[n].clip;
    const put = (k, v) => {
      const input = $(`[data-param=${k}]`, el);
      if (input && input.disabled) return;          // what cannot act just now (a cross effect beside a stream) is left as it is
      if (p[k] === v) return;
      if (input) setInput(input, v);
      setParam(n, k, v);
    };
    for (const k of Object.keys(DEFAULT_PARAMS)) if (!SCENE_DECK_LEFT.has(k)) put(k, k in s[n] ? s[n][k] : DEFAULT_PARAMS[k]);
    const g = s.gen && s.gen[n];
    if (g && clip && clip.gen === g.id) for (const [k, v] of Object.entries(g.params)) put(k, v);
    updateAvailability(n, state.decks[n].mode, ['A', 'B'].some((x) => state.decks[x].clip && state.decks[x].mode === 'gl'), ['A', 'B'].some((x) => state.decks[x].clip));      // "mosh by" decides which of its rows can act
  }
  if (parts.M && s.M) {
    for (const k of Object.keys(DEFAULT_MASTER)) {
      if (SCENE_MASTER_LEFT.has(k)) continue;
      const v = k in s.M ? s.M[k] : DEFAULT_MASTER[k], input = $(`[data-master=${k}]`);
      if ((input && input.disabled) || state.master[k] === v) continue;
      if (input) setInput(input, v);
      setMaster(k, v);
    }
    showTempo();
  }
  // what follows the sound, part by part
  for (const which of ['A', 'B', 'M']) {
    if (!parts[which]) continue;
    for (const k of Object.keys(state.mods)) if (k.startsWith(which + '.')) delete state.mods[k];
    for (const [k, m] of Object.entries(s.mods || {})) if (k.startsWith(which + '.') && modInput(k)) state.mods[k] = m;
  }
  sendMods(); paintMods();
  sceneNow = i; paintScenes(); persist();
  log.info('scene.recall', `scene ${i + 1}${s.name ? ' ' + s.name : ''}`);
  return true;
}
const sceneTouched = () => { if (sceneNow >= 0) { sceneNow = -1; paintScenes(); } };          // the look is no longer the scene's
document.addEventListener('input', (e) => { if (e.isTrusted && e.target.matches('[data-param], [data-master]')) sceneTouched(); }, true);
sceneRow.addEventListener('click', (e) => {
  const b = e.target.closest('.slot'); if (!b) return;
  const i = Number(b.dataset.i);
  if (e.shiftKey || sceneArmed) storeScene(i); else recallScene(i);
});
sceneRow.addEventListener('contextmenu', (e) => {
  const b = e.target.closest('.slot'); if (!b) return;
  e.preventDefault();
  const i = Number(b.dataset.i); if (!state.scenes[i]) return;
  sceneMenuFor = i; $('#scene-name').value = state.scenes[i].name || '';
  sceneMenu.classList.remove('hidden');
  sceneMenu.style.left = Math.max(6, Math.min(window.innerWidth - 260, e.clientX)) + 'px'; sceneMenu.style.top = (e.clientY + 8) + 'px';
  $('#scene-name').focus();
});
const closeSceneMenu = () => { $('#scene-name').blur(); sceneMenu.classList.add('hidden'); sceneMenuFor = -1; };          // blur: a hidden field would go on taking the keys
$('#scene-name').addEventListener('input', (e) => { if (state.scenes[sceneMenuFor]) { state.scenes[sceneMenuFor].name = e.target.value.trim(); paintScenes(); persist(); saveScenes(); } });
$('#scene-name').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') closeSceneMenu(); e.stopPropagation(); });
$('#scene-clear').addEventListener('click', () => { if (sceneMenuFor >= 0) { state.scenes[sceneMenuFor] = null; if (sceneNow === sceneMenuFor) sceneNow = -1; paintScenes(); persist(); saveScenes(); } closeSceneMenu(); });
document.addEventListener('mousedown', (e) => { if (sceneMenuFor >= 0 && !sceneMenu.contains(e.target)) closeSceneMenu(); });
$('#scene-store').addEventListener('click', () => { sceneArmed = !sceneArmed; paintScenes(); });
$('#scene-undo').addEventListener('click', () => { if (sceneUndo) { state.scenes[sceneUndo.i] = sceneUndo.was; sceneUndo = null; sceneNow = -1; $('#scene-undo').classList.add('hidden'); paintScenes(); persist(); saveScenes(); } });
for (const c of $$('[data-scope]', sceneRow)) c.addEventListener('change', () => { state.sceneScope[c.dataset.scope] = c.checked; persist(); });
// Alt with a number key: scenes 1 to 9, and 0 for the tenth
document.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey || !/^Digit\d$/.test(e.code) || e.target.matches('input[type=text], input[type=search], input[type=url], input[type=number]')) return;
  const i = (Number(e.code.slice(5)) + 9) % 10;
  if (e.shiftKey) storeScene(i); else recallScene(i);
  e.preventDefault();
});
// kept in the library folder too when the local server runs (clips/vj-elato-scenes.json), and as a file to carry about
const cleanScenes = (list) => { const out = Array(SCENES).fill(null); if (Array.isArray(list)) list.slice(0, SCENES).forEach((s, i) => { if (s && typeof s === 'object' && s.A && s.B && s.M) out[i] = s; }); return out; };
let scenesSaving = 0;
function saveScenes() {
  clearTimeout(scenesSaving);
  scenesSaving = setTimeout(() => { fetch(new URL('scenes', location.href), { method: 'POST', body: JSON.stringify({ scenes: state.scenes }) }).catch(() => {}); }, 600);
}
async function loadServerScenes() {          // a browser that has none yet takes the folder's: the stick carries its scenes to another laptop
  if (state.scenes.some(Boolean)) return;
  try { const r = await fetch(new URL('scenes', location.href), { cache: 'no-store' }); if (r.ok) { const d = await r.json(); if (!state.scenes.some(Boolean)) { state.scenes = cleanScenes(d.scenes); paintScenes(); persist(); } } } catch { /* no local server */ }
}
$('#scene-export').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ vjElatoScenes: 1, scenes: state.scenes }, null, 1)], { type: 'application/json' })); a.download = 'vj-elato-scenes.json'; a.click();
});
$('#scene-import').addEventListener('click', () => $('#scene-file').click());
$('#scene-file').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try { const d = JSON.parse(await f.text()); state.scenes = cleanScenes(d.scenes); sceneNow = -1; paintScenes(); persist(); saveScenes(); log.info('scene.import', `${state.scenes.filter(Boolean).length} scenes from ${f.name}`); }
  catch (err) { log.warn('scene.import', 'not a scenes file: ' + err.message); }
});
window.vjScenes = { store: storeScene, recall: recallScene, list: () => state.scenes, now: () => sceneNow };          // for tests

// ---------- autopilot ----------
// The tool playing by itself, started and stopped by its switch only. One round: a new source is
// loaded on the deck that is faded out; when it plays, the crossfader moves over to it; then,
// as the effects slider allows, some of that deck's effects are thrown, and the deck left behind
// is put back to rest for its next turn. Sources are what needs no network: the clips of the
// library folder (disk or stick, the cache and the kept clips among them) and the generators.
// It never touches the master effects, so never the strobe. A hand on a deck, the crossfader or
// the MIDI controller switches it off; the tempo, the sound and its own panel may be used meanwhile.
state.auto = { pace: 0.4, wild: 0.5 };
const auto = { on: false, step: 'idle', at: 0, to: null, tries: 0, recent: [], since: 0, fadeFrom: 0, fadeAt: 0, test: null };
const autoBtn = $('#auto-toggle'), autoPanel = $('#auto-panel'), autoStatus = $('#auto-status');
const lerp = (a, b, t) => a + (b - a) * t;
function autoPool() {
  const lib = state.library, clips = lib ? lib.files.map(localClip) : [];
  const own = GENERATORS.filter((g) => !g.source && g.uses !== 'milk' && g.id !== 'bars' && g.id !== 'text').map(genClip);      // not the test card, not the text with its placeholder words
  const isf = GENERATORS.filter((g) => g.source && g.id !== 'isf-color-bars').map(genClip);
  const milk = MILK_PRESETS.map((_, i) => milkClip(i));
  // a kind first, then one of that kind: or 29 presets would crowd sixteen generators out, and a big library everything
  const kinds = [[clips, clips.length ? 5 : 0], [own, 3], [milk, 2], [isf, 1]].filter(([list, w]) => list.length && w);
  let r = Math.random() * kinds.reduce((s, [, w]) => s + w, 0);
  const list = (kinds.find(([, w]) => (r -= w) < 0) || kinds[0])[0];
  for (let i = 0; i < 8; i++) { const c = list[Math.floor(Math.random() * list.length)]; if (!auto.recent.includes(c.key)) return c; }
  return list[Math.floor(Math.random() * list.length)];
}
const autoTimes = () => auto.test || { round: lerp(40, 10, state.auto.pace), fade: lerp(6, 1.5, state.auto.pace), wait: 20 };      // seconds: a whole round, the fade in it, how long a load may take
function setAuto(on, why) {
  if (auto.on === on) return;
  auto.on = on; auto.step = 'idle'; auto.at = Date.now(); auto.since = Date.now(); auto.tries = 0;
  autoBtn.classList.toggle('on', on); autoPanel.classList.toggle('hidden', !on);
  if (on) { openFit(false); $('#auto-pace').value = state.auto.pace; $('#auto-wild').value = state.auto.wild; }
  log.info('auto', on ? 'autopilot on' : `autopilot off${why ? ': ' + why : ''}`);
}
function autoLoad(name) {
  const c = autoPool();
  auto.recent.push(c.key); if (auto.recent.length > 6) auto.recent.shift();
  auto.want = c.gen === 'milkdrop' ? 'gen:milkdrop' : c.key; auto.wantAt = Date.now();
  loadClip(name, c);
  return c;
}
// Blend modes that show deck B alone unchanged when A has gone (over black they leave the picture as it is), so that the
// mode can be put on at one end of the fader and taken off at the other without a jump. Multiply or darken would go black.
const AUTO_BLENDS = ['screen', 'lighten', 'add', 'difference', 'exclusion'];
const autoCan = (name, key) => { const input = $(`[data-param=${key}]`, deckEls[name]); return !!input && !input.disabled && !input.closest('.hidden') && state.decks.A.mode !== 'css' && state.decks.B.mode !== 'css'; };
function autoPut(name, key, v) { const input = $(`[data-param=${key}]`, deckEls[name]); if (!input || input.disabled) return; setInput(input, v); setParam(name, key, v); }
// the beat, when there is one to go by: a tempo that was tapped, typed or is followed (beatAt is 0 until then)
const autoBeat = () => (state.master.beatAt > 0 && state.master.bpm > 0 ? { ms: 60000 / state.master.bpm, at: state.master.beatAt } : null);
const autoHas = (name) => { const d = state.decks[name]; return !!d.clip && !d.pendingClip; };
function autoTick() {
  if (!auto.on) return;
  const now = Date.now(), T = autoTimes(), cf = state.master.crossfade, live = cf < 0.5 ? 'A' : 'B', other = live === 'A' ? 'B' : 'A';
  if (now - state.lastStatus > 2000) { autoStatus.textContent = 'waiting for a player'; return; }
  if (auto.step === 'idle') {          // a new round: something on the live deck if it is empty, then a new source on the other
    if (!state.decks[live].clip && !state.decks[live].pendingClip) { autoLoad(live); autoStatus.textContent = 'filling deck ' + live; return; }
    if (!autoHas(live)) return;
    if (now - auto.at < Math.max(0, T.round - T.fade - 4) * 1000 && state.decks[other].clip) { autoStatus.textContent = `next change in ${Math.ceil((Math.max(0, T.round - T.fade - 4) * 1000 - (now - auto.at)) / 1000)} s`; return; }
    $('.reset', deckEls[other]).click();          // the deck coming in starts clean
    const c = autoLoad(other); auto.to = other; auto.step = 'loading'; auto.tries++;
    autoStatus.textContent = `loading ${c.title.slice(0, 26)} on ${other}`;
  } else if (auto.step === 'loading') {
    const d = state.decks[auto.to];
    if (!d.pendingClip && d.clip && d.clip.key === auto.want) { auto.step = 'ready'; auto.at = now; auto.tries = 0; }
    else if ((!d.pendingClip && (!d.clip || d.clip.key !== auto.want)) || now - auto.wantAt > T.wait * 1000) {          // it failed, or takes too long: another one (a few times, then the round starts over)
      if (auto.tries >= 4) { auto.step = 'idle'; auto.at = now; auto.tries = 0; return; }
      const c = autoLoad(auto.to); auto.tries++; autoStatus.textContent = `loading ${c.title.slice(0, 26)} on ${auto.to}`;
    }
  } else if (auto.step === 'ready') {          // let it play a moment unseen, then fade
    if (now - auto.at < 1500) return;
    // How it goes over. A plain fade most of the time; with the effects slider up also: a fade through a blend mode (both
    // pictures at full in the middle, laid over each other), a mosh (the picture going out stops being renewed and is
    // carried off by the movement of the one coming in), or a cut. With a tempo (tapped, typed or followed) the change
    // starts on a bar line and lasts a whole number of beats, and a cut falls on the beat.
    const from = auto.to === 'A' ? 'B' : 'A', wild = state.auto.wild, beat = autoBeat();
    const can = { fade: 5, blend: wild > 0.05 && autoCan('B', 'blend') ? 2 : 0, mosh: wild > 0.05 && autoCan(from, 'crossMosh') ? 1.5 : 0, cut: wild > 0.05 && beat ? 1.5 : wild > 0.05 ? 0.7 : 0 };
    let r = Math.random() * Object.values(can).reduce((a, b) => a + b, 0);
    auto.kind = (T.kind && can[T.kind] ? T.kind : 0) || Object.keys(can).find((k) => (r -= can[k]) < 0) || 'fade';
    auto.fadeMs = T.fade * 1000; auto.fadeAt = now;
    if (beat) {          // onto the bar line; the length from the pace: sixteen, eight or four beats
      const beats = state.auto.pace < 0.34 ? 16 : state.auto.pace < 0.67 ? 8 : 4;
      auto.fadeMs = auto.test ? Math.round(T.fade * 1000 / beat.ms) * beat.ms || beat.ms : beats * beat.ms;
      auto.fadeAt = beat.at + Math.ceil((now + 60 - beat.at) / (4 * beat.ms)) * 4 * beat.ms;
    }
    if (auto.kind === 'cut') auto.fadeMs = 0;
    auto.step = 'fading'; auto.fadeFrom = cf; auto.begun = false;
    autoStatus.textContent = `${auto.kind === 'fade' ? 'fading' : auto.kind === 'cut' ? 'cutting' : auto.kind + ' fade'} to ${auto.to}${beat ? ' on the beat' : ''}`;
    if (auto.fadeAt > now) setTimeout(autoTick, auto.fadeAt - now);          // exactly then, not at the next tenth of a second
  } else if (auto.step === 'fading') {
    if (now < auto.fadeAt) return;
    const from = auto.to === 'A' ? 'B' : 'A';
    if (!auto.begun) {
      auto.begun = true;
      if (auto.kind === 'blend') autoPut('B', 'blend', AUTO_BLENDS[Math.floor(Math.random() * AUTO_BLENDS.length)]);
      if (auto.kind === 'mosh') { autoPut(from, 'crossMoshBy', 'other'); autoPut(from, 'crossMoshBloom', 0); autoPut(from, 'crossMosh', 0.9); }
    }
    const t = auto.fadeMs > 0 ? Math.min(1, (now - auto.fadeAt) / auto.fadeMs) : 1, k = t * t * (3 - 2 * t), goal = auto.to === 'A' ? 0 : 1;
    const v = Math.round(lerp(auto.fadeFrom, goal, k) * 200) / 200;
    setInput($('#crossfade'), v); setMaster('crossfade', v);
    if (t < 1) return;
    if (auto.kind === 'blend') autoPut('B', 'blend', 'normal');          // at either end of the fader these modes show the same as normal: nothing jumps
    if (auto.kind === 'mosh') autoPut(from, 'crossMosh', 0);
    const wild = state.auto.wild;
    // a look for the deck that has come in: one of the user's scenes when there are any (its part for that deck only, never
    // the master), more often than a throw of the dice; with the effects slider at the bottom, neither
    const mine = state.scenes.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
    if (wild > 0.05 && mine.length && Math.random() < 0.65) recallScene(mine[Math.floor(Math.random() * mine.length)], { [auto.to]: true });
    else if (wild > 0.05) randomFx(auto.to, { count: 1 + Math.round(wild * 3), strength: 0.45 + 0.55 * wild });
    auto.step = 'idle'; auto.at = now;
  }
}
setInterval(autoTick, 100);
autoBtn.addEventListener('click', () => setAuto(!auto.on, 'switched off'));
$('#auto-pace').addEventListener('input', (e) => { state.auto.pace = parseFloat(e.target.value); persist(); });
$('#auto-wild').addEventListener('input', (e) => { state.auto.wild = parseFloat(e.target.value); persist(); });
// a hand takes over: a press anywhere on the mixer or the library, or anything from the MIDI controller
document.addEventListener('pointerdown', (e) => {
  if (!auto.on || !e.isTrusted || e.target.closest('header, #auto-panel, .tempo, .sound, #fit-panel, #mod-pop, #lightshow')) return;
  setAuto(false, 'a hand on the controls');
}, true);
setInterval(() => { if (auto.on && (midi.state.lastInput || 0) > auto.since) setAuto(false, 'the MIDI controller was touched'); }, 250);
window.vjAuto = { set: setAuto, state: auto, pool: autoPool, beat: autoBeat };          // for tests

// the lights panel (the idle show's settings and preview) is out of the way until asked for
const LIGHTS_KEY = 'vj-elato-lights';
function setLights(on) {
  document.body.classList.toggle('lights-on', on); $('#lights-toggle').classList.toggle('on', on);
  try { localStorage.setItem(LIGHTS_KEY, on ? '1' : ''); } catch { /* private mode */ }
  if (on) $('#lightshow').scrollIntoView({ block: 'nearest' });
}
$('#lights-toggle').addEventListener('click', () => setLights(!document.body.classList.contains('lights-on')));
try { if (localStorage.getItem(LIGHTS_KEY)) setLights(true); } catch { /* private mode */ }
const BAR_KEY = 'vj-elato-bar-off';
function setBar(off) {
  document.body.classList.toggle('bar-off', off);
  $('#bar-toggle').innerHTML = off ? 'info <kbd>I</kbd>' : 'hide <kbd>I</kbd>';
  $('#bar-toggle').title = off ? 'Show the top bar. Key: I' : 'Hide this bar; warnings and blackout stay visible. Key: I';
  try { localStorage.setItem(BAR_KEY, off ? '1' : ''); } catch { /* storage blocked */ }
}
$('#bar-toggle').addEventListener('click', () => setBar(!document.body.classList.contains('bar-off')));
try { setBar(localStorage.getItem(BAR_KEY) === '1'); } catch { setBar(false); }
function toggleDeck(name) { command(state.decks[name].playing ? 'pause' : 'play', name); }

// ---------- library ----------
const results = $('#results'), search = $('#search'), filter = $('#filter'), count = $('#count');
const tabs = $$('.tabs button');
for (const t of tabs) t.addEventListener('click', () => setTab(t.dataset.tab));
let browseLevel = null;         // null until the knob is first used, then 'tabs' | 'cards' (the row and the clips) | 'filter' (collections opened) | 'actions'
let actionAt = 0;               // which button of the open card the knob is on
let cursor = -1;                 // the clip the browse knob is on, -1 when it is not among the clips
// each tab keeps its own search text, collection and place in the list: a YouTube query must not filter the other tabs to nothing
const tabMemo = {};
function setTab(tab) {
  if (state.tab) tabMemo[state.tab] = { q: search.value, f: filter.value, top: results.scrollTop };
  const memo = tabMemo[tab] || { q: '', f: '', top: 0 };
  search.value = memo.q;
  state.tab = tab;
  cursor = -1;
  if (browseLevel && browseLevel !== 'tabs') { browseLevel = 'tabs'; $('#library').dataset.browse = 'tabs'; for (const el of $$('#library .kfocus, #library .kopen')) el.classList.remove('kfocus', 'kopen'); $('#filter-list').classList.add('hidden'); midi.refreshLeds(); }    // a tab picked by mouse: the knob is on the tabs again
  for (const t of tabs) { t.classList.toggle('active', t.dataset.tab === tab); if (t.dataset.tab === tab) t.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
  $('#url-panel').classList.toggle('hidden', tab !== 'url');
  for (const el of $$('.yt-only')) el.classList.toggle('hidden', tab !== 'youtube');
  $('.lib-controls').classList.toggle('hidden', tab === 'url');
  search.placeholder = tab === 'youtube' ? 'Search YouTube or paste a playlist link, Enter' : 'Search…';
  fillFilter();
  if (memo.f && [...filter.options].some((o) => o.value === memo.f)) filter.value = memo.f;
  render();
  results.scrollTop = memo.top;
  if (tab === 'cam') refreshCameras();
}
function fillFilter() {
  const was = filter.dataset.tab === state.tab ? filter.value : '';      // refilled in place (the library arrived): keep the collection
  filter.dataset.tab = state.tab;
  filter.innerHTML = '';
  const add = (v, label) => { const o = document.createElement('option'); o.value = v; o.textContent = label; filter.appendChild(o); };
  if (state.tab === 'destockd' && state.catalogs) {
    add('collections', 'All collections (658)');
    for (const c of state.catalogs.destockd.collections) add('col:' + c.slug, `${c.name} (${c.clips.length})`);
    add('all', 'Every shot (39,001)');
    if (state.library && state.library.byUrl.size) add('local', `On stick (${state.library.byUrl.size})`);
  } else if (state.tab === 'mia' && state.catalogs && state.catalogs.mia) {
    const m = state.catalogs.mia;
    add('collections', `All collections (${new Set(m.collections.flatMap((c) => c.clips)).size})`);
    for (const c of m.collections) add('col:' + c.slug, `${c.name} (${c.clips.length})`);
    add('all', `Every shot (${m.clips.length.toLocaleString()})`);
    if (state.proxy && !state.serverLost) add('describe', 'Describe a shot (their search)');
  } else if (state.tab === 'spelunkr' && state.catalogs) {
    add('all', 'All channels');
    for (const c of state.catalogs.spelunkr.channels) add('ch:' + c.id, `${c.emoji} ${c.name} (${c.items.length})`);
  } else if (state.tab === 'stick' && state.library) {
    const lib = state.library;
    add('all', `All files (${lib.files.length})`);
    for (const [name, paths] of Object.entries(lib.own)) add('own:' + name, `Mine · ${name} (${paths.length})`);
    if (!lib.own.Starred) add('own:Starred', 'Mine · Starred (0)');
    for (const [name, paths] of lib.folders) add('folder:' + name, `Folder · ${name} (${paths.length})`);
    for (const [name, paths] of lib.collections) add('tag:' + name, `Destockd · ${name} (${paths.length})`);
  } else if (state.tab === 'stick') {
    add('all', 'All files');
  } else if (state.tab === 'gen') {
    const own = GENERATORS.filter((g) => !g.source && g.uses !== 'milk').length, isf = GENERATORS.filter((g) => g.source).length;
    add('all', `All generators (${own + MILK_PRESETS.length + isf})`);
    add('own', `Built in (${own})`); add('milk', `MilkDrop (${MILK_PRESETS.length})`); add('isf', `ISF shaders (${isf})`);
  }
  filter.classList.toggle('hidden', state.tab === 'url' || state.tab === 'youtube' || state.tab === 'cam');
  if (was && [...filter.options].some((o) => o.value === was)) filter.value = was;
}
search.addEventListener('input', debounce(render, 120));
filter.addEventListener('change', render);

function currentClips() {
  const q = search.value.trim().toLowerCase();
  const terms = q ? q.split(/\s+/) : [];
  const match = (txt) => terms.every((t) => txt.includes(t));
  const out = [];
  const cat = state.catalogs;
  const f = filter.value;
  if (state.tab === 'destockd' && cat) {
    let it;
    if (f === 'all') it = destockdAll(cat.destockd);
    else if (f === 'local') it = localDestockd();
    else if (f && f.startsWith('col:')) it = destockdCollection(cat.destockd, f.slice(4));
    else it = cat.destockd.collections.flatMap((c) => destockdCollection(cat.destockd, c.slug));
    const seen = new Set();
    for (const c of it) {
      if (seen.has(c.key)) continue;
      if (!state.online && !localEntry(c)) continue;                 // offline: only what the stick has
      if (!terms.length || match((c.film + ' ' + c.shot).toLowerCase())) { seen.add(c.key); out.push(c); if (out.length >= 600) break; }
    }
  } else if (state.tab === 'mia' && cat && cat.mia) {
    if (f === 'describe') { for (const c of state.miaResults) out.push(c); }
    else {
      let it;
      if (f === 'all') it = miaAll(cat.mia);
      else if (f && f.startsWith('col:')) it = miaCollection(cat.mia, f.slice(4));
      else it = cat.mia.collections.flatMap((c) => miaCollection(cat.mia, c.slug));
      const seen = new Set();
      for (const c of it) {
        if (seen.has(c.key)) continue;
        if (!state.online && !localEntry(c)) continue;
        if (!terms.length || match(`${c.film} ${c.year || ''}`.toLowerCase())) { seen.add(c.key); out.push(c); if (out.length >= 600) break; }
      }
    }
  } else if (state.tab === 'spelunkr' && cat) {
    const chans = f && f.startsWith('ch:') ? cat.spelunkr.channels.filter((c) => c.id === f.slice(3)) : cat.spelunkr.channels;
    for (const c of spelunkrAll({ ...cat.spelunkr, channels: chans })) {
      if (!state.online && !localEntry(c)) continue;
      if (!terms.length || match(`${c.title} ${c.year || ''} ${c.channelName}`.toLowerCase())) { out.push(c); if (out.length >= 600) break; }
    }
  } else if (state.tab === 'youtube') {
    for (const e of state.ytResults) out.push({ key: 'yt:' + e.id, source: 'youtube', youtube: true, title: e.title, url: `https://www.youtube.com/watch?v=${e.id}`, thumb: e.thumb || '', duration: e.duration, sub: `${e.channel || ''}${e.duration ? ' · ' + fmtTime(e.duration) : ''}`, blocked: e.blocked || state.ytBlocked[e.id] || '' });
  } else if (state.tab === 'cam') {
    for (const c of state.cameras || []) if (!terms.length || match(c.title.toLowerCase())) out.push(c);
  } else if (state.tab === 'gen') {
    // built in, then MilkDrop's presets (a card each, though on a deck they are one generator with the preset as a setting), then the ISF ones
    for (const g of GENERATORS) {
      const kind = g.uses === 'milk' ? 'milk' : g.source ? 'isf' : 'own';
      if (f !== 'all' && f && f !== kind) continue;
      if (kind === 'milk') { MILK_PRESETS.forEach((n, i) => { if (!terms.length || match(`milkdrop ${n}`.toLowerCase())) out.push(milkClip(i)); }); continue; }
      if (!terms.length || match(`${g.title} ${g.sub}`.toLowerCase())) out.push(genClip(g));
    }
  } else if (state.tab === 'stick' && state.library) {
    const lib = state.library;
    let paths = null;
    if (f && f.startsWith('own:')) paths = lib.own[f.slice(4)] || [];
    else if (f && f.startsWith('folder:')) paths = lib.folders.get(f.slice(7)) || [];
    else if (f && f.startsWith('tag:')) paths = lib.collections.get(f.slice(4)) || [];
    const files = paths ? paths.map((p) => lib.byPath.get(p)).filter(Boolean) : lib.files;
    for (const file of files) {
      if (!terms.length || match(`${file.path} ${(file.tags || []).join(' ')}`.toLowerCase())) out.push(localClip(file));
      if (out.length >= 600) break;
    }
  }
  return out;
}
// Generators as library entries. Their card pictures are stills the preview's renderer draws,
// one per turn of the event loop so the first visit to the tab does not stall on ten shaders.
const genThumbs = {};
const genClip = (g) => ({ key: 'gen:' + g.id, source: 'gen', gen: g.id, title: g.title, sub: g.sub, thumb: '' });
// A MilkDrop preset as a library card: its picture was drawn ahead of time (tests/milk_thumbs.py), since drawing it here would take the whole library
const milkClip = (i) => ({ key: 'gen:milkdrop:' + i, source: 'gen', gen: 'milkdrop', preset: i, title: MILK_PRESETS[i], sub: 'MilkDrop preset', thumb: new URL(`vendor/butterchurn/thumbs/${i}.jpg`, location.href).href });
function setMilkPreset(name, i) {
  const input = $('[data-param=g_mPreset]', deckEls[name]);
  if (input) setInput(input, i);
  setParam(name, 'g_mPreset', i); state.decks[name].milkAt = Date.now();
}
function genThumb(id) {
  if (!(id in genThumbs)) { try { genThumbs[id] = preview.genThumb(id); } catch (e) { console.warn('generator thumbnail failed', id, e); genThumbs[id] = ''; } }
  return genThumbs[id];
}
let genThumbsQueued = false;
function queueGenThumbs() {
  if (genThumbsQueued) return;
  genThumbsQueued = true;
  const todo = GENERATORS.map((g) => g.id);
  const next = () => {
    const id = todo.shift();
    if (!id) return;
    const url = genThumb(id), img = $(`#results .card[data-key="gen:${id}"] img`);
    if (img && url) img.src = url;
    setTimeout(next, 30);
  };
  setTimeout(next, 0);
}
// Cameras as library entries: whatever the browser lists as a video input (a webcam, a capture
// stick, a phone through a webcam app). Their names and ids are only given out once camera
// access is allowed, so the first visit to the tab asks for it by opening a camera for a moment.
// drawn, not typed: a symbol character is only there if some installed font has it, and on a bare Linux it is a box
const ICON_STAR = '<svg class="ico" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 .8l1.6 3.3 3.6.5-2.6 2.5.6 3.6L6 9l-3.2 1.7.6-3.6L.8 4.600l3.600-.5z"/></svg>';
const ICON_KEEP = '<svg class="ico" viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1v6M3.300 4.800 6 7.500l2.700-2.700M2 10.500h8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CAM_THUMB = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><rect width="160" height="90" fill="#15151a"/><rect x="52" y="30" width="40" height="30" rx="5" fill="none" stroke="#ffb347" stroke-width="3"/><path d="M92 41l16-9v26l-16-9z" fill="none" stroke="#ffb347" stroke-width="3" stroke-linejoin="round"/></svg>');
async function refreshCameras() {
  const md = navigator.mediaDevices;
  const cams = async () => (await md.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  state.camNote = '';
  try {
    if (!md || !md.enumerateDevices) throw new Error('none');
    let list = await cams();
    if (list.length && list.some((d) => !d.deviceId || !d.label)) {
      state.camNote = 'Waiting for camera access: answer the question the browser asks.'; render();
      try { const s = await md.getUserMedia({ video: true, audio: false }); for (const t of s.getTracks()) t.stop(); list = await cams(); state.camNote = ''; }
      catch (e) { list = []; state.camNote = e && e.name === 'NotAllowedError' ? 'Camera access is blocked for this page. Allow it with the camera icon in the address bar, then open this tab again.' : `No camera could be opened (${(e && e.message) || e}).`; }
    }
    state.cameras = list.filter((d) => d.deviceId).map((d, i) => ({ key: 'cam:' + d.deviceId, source: 'cam', cam: d.deviceId, title: d.label || `Camera ${i + 1}`, sub: 'live camera', thumb: CAM_THUMB }));
  } catch { state.cameras = []; state.camNote = 'This browser gives no camera access here.'; }
  if (state.tab === 'cam') render();
}
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', () => { if (state.tab === 'cam') refreshCameras(); });
function* localDestockd() {
  const cat = state.catalogs.destockd;
  const byUrl = new Map();
  for (const c of destockdAll(cat)) if (state.library.byUrl.has(c.url)) byUrl.set(c.url, c);
  for (const c of byUrl.values()) yield c;
}
function localClip(file) {
  return {
    key: 'local:' + file.path, source: 'stick', title: file.film ? `${file.film} · ${file.shot}` : file.path, local: file, localPath: file.path,
    thumb: '',          // resolved from the stick by thumbFor()
    sub: file.tags && file.tags.length ? file.tags.join(', ') : (file.folder || ''),
  };
}

// The local file entry behind a clip, if the stick has it.
function localEntry(c) {
  if (c.local) return c.local;
  const lib = state.library;
  if (!lib) return null;
  return (c.url && lib.byUrl.get(c.url)) || (c.localPath && lib.byPath.get(c.localPath)) || null;
}
// Thumbnail URL for a clip: from the stick when the clip is there (works
// offline), else the catalog's hotlinked image.
async function thumbFor(c) {
  if (c.gen) return genThumb(c.gen);
  const e = localEntry(c);
  if (e) { try { const u = await localThumb(state.library, e); if (u) return u; } catch { /* fall through */ } }
  return c.thumb && !c.thumb.startsWith('blob:') ? c.thumb : '';
}
function setPaneThumb(name, c) {
  const img = $('img', paneEls[name]);
  img.src = '';
  if (c) thumbFor(c).then((u) => { if (state.decks[name].clip === c) img.src = u; });
}

// ---------- own collections on the stick (vj-elato-collections.json) ----------
function inOwn(name, path) { return !!(state.library && state.library.own[name] && state.library.own[name].includes(path)); }
async function toggleOwn(name, path) {
  const lib = state.library;
  if (!lib) return;
  const list = lib.own[name] || (lib.own[name] = []);
  const i = list.indexOf(path);
  if (i >= 0) list.splice(i, 1); else list.push(path);
  try {
    await saveCollections(lib, lib.own);
  } catch (e) {
    if (!state.warnedWrite) { state.warnedWrite = true; alert(`Could not write ${COLLECTIONS_FILE} on the stick (${e.message}). Reconnect the folder and allow editing, or the collection is kept only for this session.`); }
  }
  fillFilter();
}

function render() {
  const clips = currentClips();
  count.textContent = state.tab === 'url' || state.tab === 'youtube' ? '' : `${clips.length}${clips.length >= 600 ? '+' : ''}`;
  results.innerHTML = '';
  if (state.tab === 'stick' && !state.library) {
    results.innerHTML = `<div class="notice">${supportsFolders() ? 'Pick your clip folder with the button above. The browser remembers it.' : 'This browser cannot open folders. Use Chrome or Edge for the stick library; URL sources still work.'}</div>`;
    return;
  }
  if (state.tab === 'mia' && filter.value === 'describe' && !clips.length) { results.innerHTML = `<div class="notice">${state.miaStatus || 'Describe a shot in the search box and press Enter: "a crowd cheering", "neon sign at night", "hands on a keyboard".'}</div>`; return; }
  if (state.tab === 'url') { results.innerHTML = '<div class="notice">Paste a direct link to a video, a picture or an animated GIF, or a YouTube link when running from the stick (resolved by yt-dlp). Through the local server streams get the WebGL effects; on the web they play as a plain layer with the basic filters.</div>'; return; }
  if (state.tab === 'youtube' && !clips.length) { results.innerHTML = `<div class="notice">${!state.online ? 'Offline: YouTube is not reachable. Cached YouTube clips are in the Library tab.' : state.proxy && state.proxy.youtube ? 'Type a search above and press Enter, or take a Random IMG. Results come from yt-dlp, no account needed. A click resolves the video for the current link speed and plays it through the proxy; it is cached on the stick with fetch on play.' : 'YouTube needs the local server with yt-dlp (run from the stick).'}</div>`; return; }
  if (state.tab === 'cam' && !clips.length) { results.innerHTML = `<div class="notice">${escapeHtml(state.camNote || (state.cameras ? 'No camera found. Plug one in (a webcam, a capture stick, or a phone running a webcam app) and it shows up here.' : 'Looking for cameras…'))}</div>`; return; }
  if (!clips.length) { results.innerHTML = `<div class="notice">${!state.online && (state.tab === 'destockd' || state.tab === 'spelunkr') ? 'Offline: showing only clips that are on the stick, and none match.' : 'Nothing matches.'}</div>`; return; }
  const frag = document.createDocumentFragment();
  for (const c of clips) frag.appendChild(card(c));
  results.appendChild(frag);
  if (browseLevel === 'actions') { browseLevel = 'cards'; $('#library').dataset.browse = 'cards'; }      // the open card was drawn again, closed
  if (cursor >= 0) { cursor = Math.min(cursor, clips.length - 1); results.children[cursor].classList.add('selected'); }
  if (state.tab === 'gen') queueGenThumbs();
}
function card(c) {
  const el = document.createElement('div');
  el.className = 'card' + (c.blocked ? ' blocked' : '');
  el.dataset.key = c.key;
  const local = localEntry(c);
  const sub = c.source === 'spelunkr'
    ? `${c.channelName}${c.year ? ' · ' + c.year : ''} · ${fmtTime(c.duration)}${c.bytes ? ' · ' + fmtBytes(c.bytes) : ''}`
    : c.source === 'destockd' ? `${c.shot}${c.bytes ? ' · ' + fmtBytes(c.bytes) : ''}`
    : c.source === 'mia' ? `${fmtTime(c.duration)} · ${c.colour ? 'colour' : 'b/w'}${c.aspect ? ' · ' + c.aspect : ''}${c.score ? ' · match ' + Math.round(c.score * 100) + '%' : ''}` : (c.sub || '');
  const starred = local && inOwn('Starred', local.path);
  // keep: for a clip that only streams, or one the cache holds for now (it may be evicted there)
  const off = c.blocked ? ` disabled title="Cannot be loaded: ${c.blocked}, YouTube only plays it to a signed-in visitor"` : '';
  const canKeep = !c.blocked && !!(state.proxy && state.proxy.keep && !state.serverLost && !c.gen && /^https?:/.test(c.url || '') && (!local || local.cached));
  const keepBtn = canKeep ? `<button class="keep" title="${local ? 'In the cache for now. Keep: move it into the clips folder for good' : 'Keep: download it into the clips folder for good'}">${ICON_KEEP}</button>` : '';
  el.innerHTML = `
    <img loading="lazy" src="${local ? '' : ((c.gen && !c.thumb ? genThumbs[c.gen] : c.thumb) || '')}" alt="">
    ${local ? '<span class="local">stick</span>' : ''}${c.blocked ? `<span class="blocked-note">${escapeHtml(c.blocked)} · cannot play</span>` : ''}
    <div class="actions"><div class="decks"><button data-deck="A" ${off || 'title="Load to deck A"'}>A</button><button data-deck="B" ${off || 'title="Load to deck B"'}>B</button></div><div class="extra">${local ? `<button class="star${starred ? ' on' : ''}" title="Starred collection on the stick">${ICON_STAR}</button>` : ''}${keepBtn}</div></div>
    <div class="meta"><div class="name">${escapeHtml(c.source === 'destockd' ? c.film : c.title)}</div><div class="sub">${escapeHtml(sub)}</div></div>`;
  if (local) {
    const img = $('img', el);
    // stick thumbnails are loaded when the card scrolls into view
    thumbObserver.observe(img);
    img._load = () => thumbFor(c).then((u) => { if (u) img.src = u; });
  }
  el.addEventListener('click', async (e) => {
    const keep = e.target.closest('button.keep');
    if (keep) { keepClip(c, keep); return; }
    const star = e.target.closest('button.star');
    if (star) { await toggleOwn('Starred', local.path); star.classList.toggle('on', inOwn('Starred', local.path)); return; }
    const b = e.target.closest('button[data-deck]');
    // a click beside the buttons only opens the card (what a mouse over it shows anyway) and puts the knob's cursor on it
    if (!b || c.blocked) { cursor = cards().indexOf(el); setLevel(c.blocked ? 'cards' : 'actions'); return; }
    if (c.youtube && !c.segments) loadYoutube(b.dataset.deck, c.url, $('#yt-status')); else loadClip(b.dataset.deck, c);
    if (browseLevel === 'actions') setLevel('cards');
  });
  return el;
}
// Keep a streamed clip for good: the server moves it out of its cache, or downloads it, into the
// clips folder (see Keeper in serve.py). The button shows the progress; when it is done the
// library is read again and the card turns local.
const keeping = new Set();
async function keepClip(c, btn) {
  if (keeping.has(c.url)) return;
  keeping.add(c.url);
  const show = (text, tip) => { btn.textContent = text; if (tip) btn.title = tip; };
  const title = c.source === 'destockd' ? `${c.film} · ${c.shot}` : c.title;
  show('…', 'Keeping…');
  try {
    let j = await (await fetch(new URL('stick/keep', location.href), { method: 'POST',
      body: JSON.stringify({ url: c.url, title, source: c.source, thumb: /^https?:/.test(c.thumb || '') ? c.thumb : '' }) })).json();
    while (j.state === 'working') {
      await new Promise((r) => setTimeout(r, 1000));
      j = await (await fetch(new URL('stick/keep?url=' + encodeURIComponent(j.url), location.href), { cache: 'no-store' })).json();
      if (j.state === 'working' && j.size) show(Math.floor(j.got / j.size * 100) + '%');
    }
    if (j.state !== 'done') throw new Error(j.error || 'the server lost track of it');
    log.info('clip.keep', `kept "${title}" (${j.how})`, { file: j.file });
    await useServerLibrary();                    // draws the cards again: this one is local now
  } catch (e) {
    show('!', 'Could not keep it: ' + e.message);
    log.error('clip.keep', `could not keep "${title}": ${e.message}`, { url: c.url });
  } finally { keeping.delete(c.url); }
}
const thumbObserver = new IntersectionObserver((entries) => {
  for (const en of entries) if (en.isIntersecting && en.target._load) { thumbObserver.unobserve(en.target); en.target._load(); en.target._load = null; }
}, { root: results, rootMargin: '300px' });

function loadUrl(deck) {
  const url = $('#url-input').value.trim();
  if (!url) return;
  const yt = YT_RE.exec(url);
  // a link to a picture loads as a still, a one-frame clip; the picture is its own thumbnail
  const image = !yt && IMAGE_RE.test(url);
  if (!yt) { loadClip(deck, { key: 'url:' + url, source: 'url', title: url.split(/[?#]/)[0].split('/').pop() || url, url, thumb: image ? url : '', image }); return; }
  loadYoutube(deck, url, $('#url-status'));
}
for (const b of $$('#url-panel button[data-deck]')) b.addEventListener('click', () => loadUrl(b.dataset.deck));

// YouTube: the local proxy resolves it with yt-dlp (title, thumbnail, rendition for the link,
// SponsorBlock segments), then the clip loads through the proxy like any stream.
async function loadYoutube(deck, url, status) {
  if (!state.proxy || !state.proxy.youtube) { status.textContent = 'YouTube needs the local server with yt-dlp (run from the stick).'; return; }
  status.textContent = 'resolving with yt-dlp…';
  try {
    const r = await fetch(new URL('proxy/resolve?url=' + encodeURIComponent(url), location.href));
    const info = await r.json();
    if (info.error) {
      status.textContent = 'YouTube: ' + info.error;
      if (info.blocked) {              // it will never play here: grey its card out instead of offering it again
        const id = (url.match(/(?:[?&]v=|youtu\.be\/|\/shorts\/)([\w-]{11})/) || [])[1];
        if (id) state.ytBlocked[id] = info.blocked;
        log.warn('youtube.blocked', info.error, { url });
        if (state.tab === 'youtube') render();
      } else log.error('youtube.resolve', info.error, { url });
      return;
    }
    const segs = info.segments || [];
    status.textContent = `${info.title} · ${info.height}p${info.fps > 30 ? info.fps : ''}${info.speedMbps ? ` · link ${info.speedMbps} Mbps` : ''}${info.stall ? ' · may stall, lowest rendition' : ''}${segs.length ? ` · ${segs.length} skip${segs.length > 1 ? 's' : ''}` : ''}`;
    loadClip(deck, { key: 'yt:' + info.id, source: 'youtube', youtube: true, title: info.title, url: info.key, thumb: info.thumbnail || '', duration: info.duration, bytes: info.tbr && info.duration ? info.tbr * 125 * info.duration : null, stall: info.stall, segments: segs });
  } catch (e) { status.textContent = 'YouTube: ' + e.message; }
}

// ---------- YouTube search tab ----------
async function youtubeSearch(q) {
  const status = $('#yt-status');
  if (!state.proxy || !state.proxy.youtube) { status.textContent = 'YouTube needs the local server with yt-dlp (run from the stick).'; return; }
  if (!q) return;
  state.ytQuery = q;
  status.textContent = 'searching…';
  if (state.tab === 'youtube') results.innerHTML = '';
  try {
    const r = await fetch(new URL('proxy/search?q=' + encodeURIComponent(q), location.href));
    const d = await r.json();
    if (d.error) { status.textContent = 'YouTube: ' + d.error; return; }
    state.ytResults = d.entries || [];
    status.textContent = state.ytResults.length ? `${state.ytResults.length} results` : 'nothing found for these words: try others, or paste the video\'s address';
    render();
  } catch (e) { status.textContent = 'YouTube: ' + e.message; }
}
// Moving Image Archive: their search matches words against the picture content; through the local server
async function miaSearch(q) {
  if (!q) return;
  state.miaQuery = q;
  state.miaStatus = 'searching the archive…'; state.miaResults = []; render();
  try {
    const r = await fetch(new URL('proxy/mia-search?q=' + encodeURIComponent(q), location.href));
    const d = await r.json();
    if (d.error) { state.miaStatus = d.error; render(); return; }
    state.miaResults = (d.clips || []).map(miaFromApi);
    state.miaStatus = state.miaResults.length ? '' : 'No matches.';
    render();
  } catch (e) { state.miaStatus = 'Search failed: ' + e.message; render(); }
}
state.miaResults = []; state.miaStatus = '';
// The name an iPhone gave a video sent straight to YouTube (2009-2012): searching one at random
// brings up raw, unedited clips of everyday life. The results are shown to pick from, not played blind.
$('#yt-random').addEventListener('click', () => {
  search.value = '"IMG_' + String(1 + Math.floor(Math.random() * 9999)).padStart(4, '0') + '"';
  youtubeSearch(search.value);
});
search.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (state.tab === 'youtube') youtubeSearch(search.value.trim());
  if (state.tab === 'mia' && filter.value === 'describe') miaSearch(search.value.trim());
});
$('#skip-segments').addEventListener('change', (e) => { state.skipSegments = e.target.checked; persist(); });

// ---------- clip folder ----------
const folderStatus = $('#folder-status');
$('#pick-folder').addEventListener('click', async () => {
  if (!supportsFolders()) { alert('Folder access needs Chrome or Edge.'); return; }
  try {
    await useFolder(await pickFolder());
  } catch (e) { if (e.name !== 'AbortError') console.error(e); }
});
async function useFolder(handle) {
  folderStatus.textContent = 'scanning…';
  const lib = await scanFolder(handle);
  useLibrary(lib);
  await loadPreviews(true);     // clips waiting on the stick can now be resolved
}
function useLibrary(lib) {
  state.library = lib;
  folderStatus.textContent = `${lib.server ? 'stick ' : ''}${lib.name}: ${lib.files.length} clips${lib.byUrl.size ? `, ${lib.byUrl.size} Destockd` : ''}, ${lib.thumbs.size} thumbs${lib.writable ? '' : ', read-only'}`;
  $('#pick-folder').classList.toggle('hidden', !!lib.server);
  fillFilter(); render();
}
// Served from the stick: the server lists it, no picker needed. Call again to rescan.
async function useServerLibrary() {
  try {
    useLibrary(await scanServer());
    await loadPreviews(true);
    return true;
  } catch (e) { console.warn('server library unavailable', e); return false; }
}
$('#rescan').addEventListener('click', () => { if (state.library && state.library.server) useServerLibrary(); else if (state.library) useFolder(state.library.handle); });
async function restoreLibrary() {
  if (state.proxy && state.proxy.stickLibrary && await useServerLibrary()) return;
  if (!supportsFolders()) return;
  const r = await restoreFolder();
  if (!r) return;
  if (r.granted) { await useFolder(r.handle); return; }
  folderStatus.innerHTML = '';
  const b = document.createElement('button');
  b.textContent = `Reconnect "${r.handle.name}"`;
  b.addEventListener('click', async () => { if (await requestAccess(r.handle)) await useFolder(r.handle); });
  folderStatus.appendChild(b);
}

// ---------- local proxy (only when served by tools/serve.py) ----------
const proxyBox = $('#proxy-status');
async function probeProxy() {
  // only a local server can carry the proxy; skip the probe (and its 404) on GitHub Pages
  if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) { state.proxy = null; renderProxy(); return; }
  try {
    const r = await fetch(new URL('proxy/info', location.href), { cache: 'no-store' });
    const info = r.ok ? await r.json() : null;
    state.proxy = info && info.proxy ? info : null;
  } catch { state.proxy = null; }
  renderProxy();
  if (state.proxy) proxyTimer = setTimeout(refreshProxy, 10000);
}
let proxyTimer = null;
async function refreshProxy() {
  const wasLost = state.serverLost, wasPresent = state.proxy ? state.proxy.stickPresent !== false : true;
  try {
    const r = await fetch(new URL('proxy/info', location.href), { cache: 'no-store' });
    if (!r.ok) throw new Error(r.status);
    state.proxy = await r.json(); state.serverLost = false;
  } catch { state.serverLost = true; }
  renderProxy();
  const present = !state.serverLost && state.proxy && state.proxy.stickPresent !== false;
  if (!wasLost && state.serverLost) log.error('server.lost', 'local server stopped answering');
  if (wasLost && !state.serverLost) log.info('server.back', 'local server answering again');
  if (wasPresent && !present && !state.serverLost) log.warn('stick.removed', 'stick not reachable', { path: state.proxy && state.proxy.stickPath });
  if (!wasPresent && present) log.info('stick.back', 'stick reachable again');
  if ((wasLost && !state.serverLost) || (!wasPresent && present)) recoverStick();
  // poll quickly while the server or the stick is missing, slowly otherwise
  clearTimeout(proxyTimer);
  proxyTimer = setTimeout(refreshProxy, state.serverLost || !present ? 3000 : 10000);
}
// The stick (or the server) is back: rescan the library, resolve what was waiting, and
// restart decks whose stick clip errored or froze, at the time they stopped. Decks that
// kept playing from their buffer are left alone.
async function recoverStick() {
  if (state.library && state.library.server) await useServerLibrary(); else await loadPreviews(true);
  for (const name of ['A', 'B']) {
    const d = state.decks[name];
    if (!d.clip || !d.source || d.source.via !== 'stick') continue;
    if (!(d.lastError || d.stuck)) continue;
    const src = await resolveSource(d.clip);
    if (!src) continue;
    d.source = src; d.noSeek = false; d.seekAt = 0; d.stuck = false;
    bus.send('load', { deck: name, source: src, meta: { ...clipMeta(d.clip), time: d.lastTime || 0, paused: !d.playing } });
    if (state.live) preview.load(name, src, { ...clipMeta(d.clip), time: d.lastTime || 0, paused: !d.playing });
  }
}
function renderProxy() {
  const p = state.proxy;
  $('.tabs button[data-tab=youtube]').classList.toggle('hidden', !(p && p.youtube));
  $('#server-status').classList.toggle('hidden', !state.serverLost);
  $('#stick-status').classList.toggle('hidden', state.serverLost || !p || p.stickPresent !== false);
  if (p && p.stickPath) $('#stick-status').title = `${p.stickPath} is not reachable. Plug the stick back in: the library and any stalled stick clips recover on their own.`;
  if (!p) { proxyBox.classList.add('hidden'); return; }
  proxyBox.classList.remove('hidden');
  const c = p.cache || {};
  $('#proxy-cache', proxyBox).textContent = (c.enabled ? `cache ${fmtBytes(c.used)} / ${fmtBytes(c.cap)} · ${c.count} clips${c.fetching ? ` · fetching ${c.fetching}` : ''}` : 'cache off') + (p.youtube ? ' · youtube' : '');
  const sp = Object.entries(p.speed || {});
  $('#link-speed', proxyBox).textContent = sp.length ? 'link ' + sp.map(([h, m]) => `${h} ${m} Mbps`).join(' · ') : '';
  $('#link-speed', proxyBox).title = 'Throughput the local server measured from each host; a stream whose bitrate exceeds half of it may stall';
  $('#fetch-on-play', proxyBox).checked = !!p.fetchOnPlay;
}
$('#fetch-on-play').addEventListener('change', async (e) => {
  try { await fetch(new URL('proxy/settings', location.href), { method: 'POST', body: JSON.stringify({ fetchOnPlay: e.target.checked }) }); } catch { /* ignore */ }
  refreshProxy();
});
$('#save-log').addEventListener('click', async () => {
  if (log.isLocal && state.proxy && !state.serverLost) { await log.flush(); window.open(new URL('log/current', location.href), '_blank'); return; }
  // web version: this page's buffer plus the player's, as one text file
  let playerEntries = [];
  await new Promise((res) => { const h = (m) => { playerEntries = m.entries || []; res(); }; bus.on('log', h); bus.send('log?'); setTimeout(res, 800); });
  const all = log.entries().concat(playerEntries).sort((a, b) => a.ts - b.ts);
  const text = all.map((e) => `${new Date(e.ts).toISOString()} ${e.level.padEnd(5)} ${e.src.padEnd(10)} ${e.type.padEnd(18)} ${e.message}${e.count > 1 ? ` (x${e.count})` : ''}${e.details ? '  ' + JSON.stringify(e.details) : ''}`).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = `vj-elato-log-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`; a.click();
});
$('#clear-cache').addEventListener('click', async () => {
  if (!confirm('Delete every clip the proxy cached on the stick?')) return;
  try { await fetch(new URL('proxy/clear', location.href), { method: 'POST' }); } catch { /* ignore */ }
  refreshProxy();
  if (state.library) await useFolder(state.library.handle);
});

// ---------- MIDI ----------
// The engine gets a small API over the controller's state; every change it makes goes
// through the same setParam / setMaster / command paths as the on-screen controls, so the
// inputs, the player and the previews all follow.
// The browse knob walks the library like folders: the tabs; inside a tab one line of search box,
// collections and clips; a clip's own buttons (A, B, then star and keep where it has them); and
// the collections once they are opened with a press. Turn = move, press = go in (on a button:
// press it), BACK = one level up. The level in
// hand is outlined once the knob has been used. LOAD A / B load the clip under the cursor at once.
const cardButtons = (el) => $$('.actions button', el);
function focusAction(el) {
  const btns = cardButtons(el);
  actionAt = Math.max(0, Math.min(btns.length - 1, actionAt));
  btns.forEach((b, i) => b.classList.toggle('focus', i === actionAt));
}
function cards() { return $$('#results .card'); }
const hasFilter = () => !filter.classList.contains('hidden') && filter.options.length > 1;
// What the knob walks once it is inside a tab, in one line: the search box, the tab's own buttons,
// the collections, then the clips. `cursor` is the clip it is on, or -1 while it is on one of the
// first (`rowAt` says which).
function rowItems() {
  if (state.tab === 'url') return [$('#url-input'), $('#url-load-a'), $('#url-load-b')];
  return [search, ...$$('.lib-controls button.yt-only:not(.hidden)'), ...(hasFilter() ? [filter] : [])];
}
let rowAt = 0;
function paintBrowse() {
  const items = rowItems(), all = cards();
  rowAt = Math.max(0, Math.min(items.length - 1, rowAt));
  for (const el of $$('#library .kfocus, #library .kopen')) el.classList.remove('kfocus', 'kopen');
  const onRow = (browseLevel === 'cards' && cursor < 0) || browseLevel === 'filter';
  const el = onRow ? items[rowAt] : null;
  if (el) el.classList.add(browseLevel === 'filter' ? 'kopen' : 'kfocus');
  const active = document.activeElement;
  if (el && el.tagName === 'INPUT') { if (active !== el) { el.focus(); el.select(); } }
  else if (active && active.tagName === 'INPUT' && active.closest('#library')) active.blur();
  all.forEach((c, i) => { c.classList.toggle('selected', i === cursor); c.classList.toggle('open', browseLevel === 'actions' && i === cursor); for (const b of cardButtons(c)) b.classList.remove('focus'); });
  if (browseLevel === 'actions') focusAction(all[cursor]);
  if (cursor >= 0 && all[cursor]) all[cursor].scrollIntoView({ block: 'nearest' });
  $('#library').dataset.browse = browseLevel;
  if (browseLevel !== 'filter') filterList.classList.add('hidden');
  midi.refreshLeds();
}
// The collections opened by the knob. A page cannot open the browser's own dropdown list without a
// mouse or a key (a MIDI message does not count), so this is a list of our own under the box. The
// knob moves along it, a press takes the one in hand and goes on to the first clip; BACK leaves
// the collection as it was.
const filterList = $('#filter-list');
let pickAt = 0;
function openFilterList() {
  filterList.innerHTML = '';
  [...filter.options].forEach((o, i) => {
    const el = document.createElement('div');
    el.textContent = o.textContent;
    el.addEventListener('click', () => pickFilter(i));
    filterList.appendChild(el);
  });
  pickAt = Math.max(0, filter.selectedIndex);
  filterList.style.left = filter.offsetLeft + 'px';
  filterList.style.top = filter.offsetTop + filter.offsetHeight + 2 + 'px';
  filterList.style.width = filter.offsetWidth + 'px';
  filterList.classList.remove('hidden');
  paintFilterList();
}
function paintFilterList() {
  [...filterList.children].forEach((el, i) => { el.classList.toggle('on', i === pickAt); el.classList.toggle('current', i === filter.selectedIndex); });
  if (filterList.children[pickAt]) filterList.children[pickAt].scrollIntoView({ block: 'nearest' });
}
// The mouse and the keyboard get the same list: the browser's own dropdown is never opened.
filter.addEventListener('mousedown', (e) => { e.preventDefault(); setLevel(browseLevel === 'filter' ? 'cards' : 'filter'); });
filter.addEventListener('keydown', (e) => {
  if (browseLevel !== 'filter' && [' ', 'Enter', 'ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); e.stopPropagation(); setLevel('filter'); }
});
document.addEventListener('mousedown', (e) => {
  if (browseLevel === 'filter' && e.target !== filter && !filterList.contains(e.target)) setLevel('cards');
});
window.addEventListener('resize', () => { if (browseLevel === 'filter') setLevel('cards'); });
// While it is open the keyboard belongs to it: arrows, Home / End, Enter, Escape, and typing a name jumps to it.
let typed = '', typedAt = 0;
document.addEventListener('keydown', (e) => {
  if (browseLevel !== 'filter' || e.ctrlKey || e.metaKey || e.altKey) return;
  const last = filter.options.length - 1;
  const page = Math.max(1, Math.floor(filterList.clientHeight / ((filterList.firstChild && filterList.firstChild.offsetHeight) || 24)) - 1);
  const move = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page, Home: -last, End: last }[e.key];
  if (move) pickAt = Math.max(0, Math.min(last, pickAt + move));
  else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); pickFilter(pickAt); return; }
  else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); setLevel('cards'); return; }
  else if (e.key.length === 1) {
    const now = Date.now();
    typed = (now - typedAt < 800 ? typed : '') + e.key.toLowerCase(); typedAt = now;
    const names = [...filter.options].map((o) => o.textContent.toLowerCase());
    let i = names.findIndex((n) => n.startsWith(typed));
    if (i < 0) i = names.findIndex((n) => n.includes(typed));
    if (i >= 0) pickAt = i;
  } else return;
  e.preventDefault(); e.stopPropagation();          // not the page's own shortcuts (B, I, 1, 2, arrows) while the list is open
  paintFilterList();
}, true);
function pickFilter(i) {
  if (i !== filter.selectedIndex) { filter.selectedIndex = i; render(); }
  browseLevel = 'cards';
  cursor = cards().length ? 0 : -1;                       // straight on to the first clip of the collection
  paintBrowse();
}
function setLevel(level) {
  if (level === 'actions' && !cards()[cursor]) level = 'cards';
  if (level === 'filter' && !hasFilter()) level = 'cards';
  if (level === 'cards' && (browseLevel === 'tabs' || !browseLevel)) { cursor = cards().length ? 0 : -1; rowAt = 0; }   // into a tab: on its first clip, the row is to the left of it
  if (level === 'filter') { cursor = -1; rowAt = rowItems().indexOf(filter); openFilterList(); }
  if (level === 'tabs') cursor = -1;
  if (level === 'actions') actionAt = 0;
  browseLevel = level;
  paintBrowse();
}
function browse(delta) {
  if (!browseLevel) { setLevel('tabs'); return; }       // the first tick only shows where the knob is
  if (browseLevel === 'tabs') {
    const t = tabs.filter((b) => !b.classList.contains('hidden')), i = t.findIndex((b) => b.classList.contains('active'));
    const n = Math.max(0, Math.min(t.length - 1, i + delta));
    if (n !== i) setTab(t[n].dataset.tab);
  } else if (browseLevel === 'filter') {                 // the collections, opened: the knob moves along the list
    pickAt = Math.max(0, Math.min(filter.options.length - 1, pickAt + delta)); paintFilterList();
  } else if (browseLevel === 'actions') {
    actionAt += delta; focusAction(cards()[cursor]);
  } else {
    const items = rowItems(), all = cards();
    if (cursor >= 0) {
      if (cursor + delta < 0) { cursor = -1; rowAt = items.length - 1; }
      else cursor = Math.min(all.length - 1, cursor + delta);
    } else if (rowAt + Math.sign(delta) >= items.length) { if (all.length) cursor = 0; }
    else rowAt = Math.max(0, rowAt + Math.sign(delta));
    paintBrowse();
  }
}
// A search that has to be sent off (YouTube, the archive's "describe"): the query not sent yet, or null.
function pendingSearch() {
  const q = search.value.trim();
  if (state.tab === 'youtube') return q && q !== state.ytQuery ? q : null;
  if (state.tab === 'mia' && filter.value === 'describe') return q && q !== state.miaQuery ? q : null;
  return null;
}
function browseEnter() {
  if (!browseLevel) { setLevel('tabs'); return; }
  if (browseLevel === 'tabs') { setLevel('cards'); return; }
  if (browseLevel === 'filter') { pickFilter(pickAt); return; }
  if (browseLevel === 'actions') { const b = cardButtons(cards()[cursor])[actionAt]; if (b) b.click(); return; }
  if (cursor >= 0) { if (!cards()[cursor].classList.contains('blocked')) setLevel('actions'); return; }      // a clip that cannot play does not open
  const el = rowItems()[rowAt];
  if (el.tagName === 'BUTTON') el.click();
  else if (el === filter) setLevel('filter');
  else if (el === search && pendingSearch()) { if (state.tab === 'youtube') youtubeSearch(pendingSearch()); else miaSearch(pendingSearch()); }
}
function browseBack() {
  if (browseLevel === 'actions' || browseLevel === 'filter') setLevel('cards');
  else setLevel('tabs');
}
// for the FOLDER and FILE lights: on the tabs, the search box or the collections, or on a clip
const browseZone = () => (!browseLevel ? '' : browseLevel === 'actions' || (browseLevel === 'cards' && cursor >= 0) ? 'file' : 'folder');
function loadSelected(deck) {
  const el = cursor >= 0 ? cards()[cursor] : null; if (!el) return;
  el.querySelector('button[data-deck=' + deck + ']').click();
}
// the tab strip scrolls sideways when the tabs do not fit; the arrows show while some are out of view
const tabStrip = $('.tabs'), tabsLeft = $('#tabs-left'), tabsRight = $('#tabs-right');
function updateTabNav() {
  tabsLeft.classList.toggle('hidden', tabStrip.scrollLeft < 2);
  tabsRight.classList.toggle('hidden', tabStrip.scrollLeft + tabStrip.clientWidth > tabStrip.scrollWidth - 2);
}
tabsLeft.addEventListener('click', () => tabStrip.scrollBy({ left: -tabStrip.clientWidth * 0.6, behavior: 'smooth' }));
tabsRight.addEventListener('click', () => tabStrip.scrollBy({ left: tabStrip.clientWidth * 0.6, behavior: 'smooth' }));
tabStrip.addEventListener('scroll', updateTabNav);
new ResizeObserver(updateTabNav).observe(tabStrip);
new MutationObserver(updateTabNav).observe(tabStrip, { subtree: true, attributes: true, attributeFilter: ['class'] });
function paramRange(deck, key) {
  const input = $(`[data-param=${key}]`, deckEls[deck]);
  if (!input) return { min: 0, max: 1, step: 0.01 };
  if (input.tagName === 'SELECT') return { steps: [...input.options].map((o) => (isNaN(Number(o.value)) ? o.value : Number(o.value))) };
  if (input.type === 'checkbox') return { steps: [false, true] };
  if (input.dataset.steps) return { steps: input.dataset.steps.split(',').map(Number) };
  return { min: parseFloat(input.min), max: parseFloat(input.max), step: parseFloat(input.step) || 0, wrap: 'wrap' in input.dataset };
}
function masterRange(key) {
  const input = $(`[data-master=${key}]`);
  if (!input || input.type === 'checkbox') return { min: 0, max: 1, step: 1 };
  if (input.tagName === 'SELECT') return { steps: [...input.options].map((o) => Number(o.value)) };
  return { min: parseFloat(input.min), max: parseFloat(input.max), step: parseFloat(input.step) || 0 };
}
// ---------- effect cursor ----------
// Each side of the controller has three endless knobs. SELECT walks a cursor along that deck's
// sliders (deck B's blend mode first, a generator's own three included while one plays), CONTROL 1 turns the slider under
// the cursor and CONTROL 2 the one after it, so two neighbours are in hand at once. A press of
// SELECT opens a dropdown or puts a slider back to rest (fxPress). KEYLOCK
// sends that side's three knobs to the master effects and back; each place keeps its cursor.
const fx = { shown: false, open: null, A: { on: 'deck', at: { deck: 0, master: 0 } }, B: { on: 'deck', at: { deck: 0, master: 0 } } };
function fxList(side) {
  // deck B's list starts with how it is laid over A: the blend dropdown above its sliders
  const all = fx[side].on === 'master' ? $$('.master-params [data-master]') : [...$$('.transport [data-param=blend]', deckEls[side]), ...$$('.params [data-param]', deckEls[side])];
  return all.filter((el) => (el.type === 'range' || el.type === 'color' || el.tagName === 'SELECT') && el.dataset.master !== 'scale' && !el.disabled && el.offsetParent && !el.closest('label.off'));
}
const FX_MARKS = ['fx1-A', 'fx2-A', 'fx1-B', 'fx2-B'];
function paintFx(scroll) {
  for (const el of $$(FX_MARKS.map((c) => '.' + c).join(','))) el.classList.remove(...FX_MARKS);
  for (const side of ['A', 'B']) {
    deckEls[side].classList.toggle('fx-away', fx.shown && fx[side].on === 'master');
    if (!fx.shown) continue;
    const list = fxList(side), f = fx[side];
    f.list = list;                                  // the CONTROL knobs turn what was found here, without looking again
    f.at[f.on] = Math.max(0, Math.min(list.length - 1, f.at[f.on]));
    const one = list[f.at[f.on]], two = list[f.at[f.on] + 1];
    if (one) one.closest('label').classList.add('fx1-' + side);
    if (two) two.closest('label').classList.add('fx2-' + side);
    if (scroll === side && one) { (two || one).closest('label').scrollIntoView({ block: 'nearest' }); one.closest('label').scrollIntoView({ block: 'nearest' }); }
  }
}
// A dropdown or a slider of a few steps moves one step per FX_CLICKS ticks of a smooth knob: at one
// step per tick a small turn ran past everything but the ends. Ticks gather per control and
// lapse after a pause or a change of direction.
const FX_CLICKS = 5, fxGather = new WeakMap();
function fxSteps(el, ticks) {
  const g = fxGather.get(el) || { n: 0, at: 0 }, now = Date.now();
  if (now - g.at > 700 || Math.sign(g.n) === -Math.sign(ticks)) g.n = 0;
  g.n += ticks; g.at = now;
  const steps = Math.trunc(g.n / FX_CLICKS);
  g.n -= steps * FX_CLICKS; fxGather.set(el, g);
  return steps;
}
// A colour under the knob: the knob turns its hue, three degrees a tick (a grey is given colour first, or there is nothing to turn).
function turnHue(hex, deg) {
  const n = parseInt(hex.slice(1), 16) || 0, r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = d === 0 ? 0 : mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4, s = mx ? d / mx : 0, v = mx;
  if (s < 0.08) { s = 0.8; v = Math.max(v, 0.6); }
  h = ((h * 60 + deg) % 360 + 360) % 360 / 60;
  const f = (k) => { const t = (k + h) % 6; return Math.round(255 * (v - v * s * Math.max(0, Math.min(t, 4 - t, 1)))); };
  return '#' + [f(5), f(3), f(1)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function fxNudge(el, ticks, gain = 1, fine = false) {
  if (el.type === 'color') { el.value = turnHue(el.value, ticks * (fine ? 0.6 : 3 * gain)); el.dispatchEvent(new Event('input', { bubbles: true })); return; }
  if (el.tagName === 'SELECT') {
    const i = Math.max(0, Math.min(el.options.length - 1, el.selectedIndex + fxSteps(el, ticks)));
    if (i === el.selectedIndex) return;
    el.selectedIndex = i;
  } else {
    const min = parseFloat(el.min || 0), max = parseFloat(el.max || 100), step = parseFloat(el.step) || 1, span = max - min;
    const few = span / step <= 12;                                              // mirror, kaleido, posterize and the like
    const unit = Math.max(step, Math.round(span / 100 / step) * step);       // end to end in about a hundred clicks
    let by;
    if (few) by = fxSteps(el, ticks) * step;
    else if (fine) {                                                          // the wheel: a fifth of a knob's click a tick, what does not make a whole step yet is kept for the next
      const acc = (fxFineLeft.get(el) || 0) + ticks * unit / 5, whole = Math.trunc(acc / step + (acc < 0 ? -1e-9 : 1e-9)) * step;
      fxFineLeft.set(el, acc - whole); by = whole;
    } else by = Math.round(ticks * gain) * unit;                              // only a smooth slider speeds up with the knob
    let v = parseFloat(el.value) + by;
    v = 'wrap' in el.dataset && span > 0 ? min + ((((v - min) % span) + span) % span) : Math.max(min, Math.min(max, v));
    if (v === parseFloat(el.value)) return;
    el.value = v;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
// A dropdown opened by a press of SELECT: a list of our own under it (a page cannot open the
// browser's own), SELECT or CONTROL 1 moves along it, a second press takes the option in hand,
// that side's DELETE or a click elsewhere leaves it as it was. (Not BACK: that belongs to the
// browse knob, is far from the deck's knobs, and would read as a step back in the library.)
const fxListEl = document.createElement('div'); fxListEl.id = 'fx-list'; fxListEl.className = 'hidden'; document.body.appendChild(fxListEl);
function fxOpen(side, el) {
  fx.open = { side, el, at: el.selectedIndex };
  fxListEl.innerHTML = '';
  [...el.options].forEach((o, i) => {
    const d = document.createElement('div'); d.textContent = o.textContent;
    d.addEventListener('click', () => { fx.open.at = i; fxPick(); });
    fxListEl.appendChild(d);
  });
  fxListEl.dataset.side = side; fxListEl.classList.remove('hidden');
  const r = el.getBoundingClientRect(), h = Math.min(fxListEl.scrollHeight + 8, window.innerHeight * 0.6);
  fxListEl.style.left = Math.max(4, Math.min(window.innerWidth - 184, r.left)) + 'px'; fxListEl.style.minWidth = Math.max(120, r.width) + 'px';
  fxListEl.style.top = (r.bottom + h + 6 > window.innerHeight ? Math.max(4, r.top - h - 4) : r.bottom + 4) + 'px';
  fxPaintList();
}
function fxPaintList() {
  const o = fx.open; if (!o) return;
  [...fxListEl.children].forEach((d, i) => { d.classList.toggle('on', i === o.at); d.classList.toggle('current', i === o.el.selectedIndex); });
  if (fxListEl.children[o.at]) fxListEl.children[o.at].scrollIntoView({ block: 'nearest' });
}
function fxClose() { if (!fx.open) return false; fx.open = null; fxListEl.classList.add('hidden'); return true; }
function fxPick() {
  const o = fx.open; if (!o) return;
  fxClose();
  if (o.el.selectedIndex !== o.at) { o.el.selectedIndex = o.at; o.el.dispatchEvent(new Event('input', { bubbles: true })); }
}
document.addEventListener('mousedown', (e) => { if (fx.open && !fxListEl.contains(e.target)) fxClose(); });
const fxFineLeft = new WeakMap(), fxFineTicks = new Map();
function fxTurn(side, part, ticks) {
  const f = fx[side];
  if (fx.open) {                    // an open dropdown takes the knobs of its side; the other side's close it
    if (fx.open.side !== side) fxClose();
    else if (part !== 'two') {
      const o = fx.open, by = part === 'select' ? Math.sign(ticks) : fxSteps(fxListEl, ticks);      // the wheel moves along the list like CONTROL 1
      o.at = Math.max(0, Math.min(o.el.options.length - 1, o.at + by)); fxPaintList();
      return;
    } else return;
  }
  if (!fx.shown) { fx.shown = true; paintFx(side); if (part === 'select') return; }      // the first touch only shows where the cursor is
  if (part === 'select') { f.at[f.on] = Math.max(0, Math.min(fxList(side).length - 1, f.at[f.on] + Math.sign(ticks))); paintFx(side); return; }
  const el = (f.list || fxList(side))[f.at[f.on] + (part === 'two' ? 1 : 0)];
  if (el) fxQueue(el, ticks, part === 'fine');
}
// A smooth knob sends a message for every tick, hundreds a second when spun. Each used to be a
// full slider change of its own (state, a message to the player, the preview, the bar redrawn, the
// cursor found and painted again), and the knob sends them faster than the page can do that: they
// queued, and the value went on creeping after the hand had stopped. Now ticks only add up here,
// and every 15 ms what has gathered is applied as one change per slider.
// A knob turned fast also goes further per tick: below FX_SLOW ticks a second a tick is one step
// (a hundredth of the slider), from there the step grows evenly up to FX_GAIN times at FX_FAST and
// beyond, so a flick crosses the slider and a slow turn stays fine. The speed is read per slider,
// smoothed over the last flushes.
const FX_SLOW = 25, FX_FAST = 120, FX_GAIN = 5, fxSpeed = new WeakMap();
function fxGain(el, ticks, now) {
  const s = fxSpeed.get(el) || { at: 0, rate: 0 };
  const dt = Math.max(15, now - s.at), fresh = dt > 200;                    // after a pause the knob starts slow again
  const inst = Math.abs(ticks) / Math.min(dt, 200) * 1000;
  s.rate = fresh ? inst : s.rate * 0.5 + inst * 0.5; s.at = now; fxSpeed.set(el, s);
  return 1 + Math.max(0, Math.min(1, (s.rate - FX_SLOW) / (FX_FAST - FX_SLOW))) * (FX_GAIN - 1);
}
const fxTicks = new Map();
let fxFlush = 0;
function fxQueue(el, ticks, fine) {
  const into = fine ? fxFineTicks : fxTicks;
  into.set(el, (into.get(el) || 0) + ticks);
  if (fxFlush) return;
  fxFlush = setTimeout(() => {              // a timer, not an animation frame: those stop in a window that is not in view
    fxFlush = 0;
    const due = [...fxTicks]; fxTicks.clear();
    const now = performance.now();
    for (const [e, t] of due) if (t) fxNudge(e, t, fxGain(e, t, now));
    const fineDue = [...fxFineTicks]; fxFineTicks.clear();
    for (const [e, t] of fineDue) if (t) fxNudge(e, t, 1, true);
  }, 15);
}
// A press of SELECT: on a dropdown it opens the list (and a second press takes the option), on a
// slider it puts the slider back to where it rests.
function fxPress(side) {
  if (fx.open) { if (fx.open.side === side) fxPick(); else fxClose(); return; }
  if (!fx.shown) { fx.shown = true; paintFx(side); return; }
  const f = fx[side], el = fxList(side)[f.at[f.on]];
  if (!el) return;
  if (el.tagName === 'SELECT') { fxOpen(side, el); return; }
  if (el.dataset.steps === '0,1') { el.value = el.value === '1' ? '0' : '1'; el.dispatchEvent(new Event('input', { bubbles: true })); paintFx(side); return; }      // a switch: the press flips it
  const rest = el.defaultValue !== '' ? el.defaultValue : String((parseFloat(el.min || 0) + parseFloat(el.max || 100)) / 2);
  if (el.value !== rest) { el.value = rest; el.dispatchEvent(new Event('input', { bubbles: true })); }
  paintFx(side);
}
function fxTarget(side) { fxClose(); fx.shown = true; fx[side].on = fx[side].on === 'master' ? 'deck' : 'master'; paintFx(side); }
setInterval(() => { if (fx.shown) paintFx(); }, 700);          // sliders come and go (a generator loaded, a look greyed out)
window.vjFx = { state: fx, list: (side) => fxList(side).map((el) => el.dataset.param || el.dataset.master), nudge: (side, key, ticks) => fxNudge(fxList(side).find((el) => el.dataset.param === key), ticks), turnHue };      // for tests

const midiDevices = [];          // device files loaded at boot (midi/*.json)
const midi = createMidi({
  devices: midiDevices,
  getParam: (d, k) => state.decks[d].params[k],
  setParam: (d, k, v) => { const input = $(`[data-param=${k}]`, deckEls[d]); if (input) setInput(input, v); setParam(d, k, v); sceneTouched(); },
  paramRange, masterRange,
  fx: fxTurn, fxPress, fxTarget,
  tap: () => tapTempo(),
  fxCancel: (d) => !!fx.open && fx.open.side === d && fxClose(),          // DELETE while that side's dropdown is open only shuts it
  // a control the device file does not know: named on the MIDI pill and in the log, so its number can be added
  unmapped: (msg, ch, num) => { log.info('midi.unmapped', `${msg} ${num} on channel ${ch}`); midiPill.textContent = `unmapped ${msg} ${num}`; },
  fxOnMaster: (d) => fx[d].on === 'master',
  getMaster: (k) => state.master[k],
  setMaster: (k, v) => { const input = $(`[data-master=${k}]`); if (input) setInput(input, v); setMaster(k, v); if (k !== 'crossfade') sceneTouched(); },
  scene: (i) => recallScene(i),
  command: (cmd, d) => command(cmd === 'playpause' ? (state.decks[d].playing ? 'pause' : 'play') : cmd, d),
  // the jog adds to where the last tick left it; the player's own report of its time is a moment old, and
  // adding to that made the picture crawl or jump back while the wheel was turning
  seek: (d, dt) => {
    const k = state.decks[d], now = Date.now();
    const from = k.jogAt && now - k.jogAt < 1500 ? k.jogT : (k.lastTime || 0);
    const t = Math.max(0, Math.min(k.duration ? k.duration - 0.1 : Infinity, from + dt));
    k.jogT = t; k.jogAt = now;
    bus.send('seek', { deck: d, time: t }); preview.seek(d, t);
  },
  reset: (d) => $('.reset', deckEls[d]).click(),
  isPlaying: (d) => !!state.decks[d].playing,
  hasClip: (d) => !!state.decks[d].clip,
  browse, browseEnter, browseBack, loadSelected,
  browseZone,
  nextTab: () => { const t = tabs.filter((b) => !b.classList.contains('hidden')); const i = t.findIndex((b) => b.classList.contains('active')); setTab(t[(i + 1) % t.length].dataset.tab); },
  pickup: null,
  claim: (id, role, v, rel) => flightClaim(role, v, rel),
  onIdleEnd: (by) => stopShow(by),
});
window.vjMidi = midi;            // for tests and the LED self-test

// ---------- flight ----------
// A deck with the flight generator flies a plane (flight.js), here, and tells the player and the
// preview where it is sixty times a second. While it is loaded the deck's pitch fader, mid and bass
// knobs and jog wheel fly it instead of doing their own jobs (found by their jobs, so any device file
// will do): pitch fader = the nose, like a stick (towards you, the + end: climb; middle: level),
// mid = bank and turn, bass = throttle, jog = roll. With its "controls" slider on realistic the fader and
// the mid knob are the elevator and a roll rate on a plane flown by its forces, which can land (see flight.js). Everything else, the treble knob, the volume
// fader and the shift layer among it, is left as it was.
const flights = {};          // deck -> { plane, clip }
const flyingClip = (d) => { const c = state.decks[d].clip; return c && c.gen === 'flight' ? c : null; };
function flightClaim(role, v, rel) {
  const f = role.deck && flights[role.deck];
  if (!f || !flyingClip(role.deck)) return false;
  const inp = f.plane.input, centred = (x) => { const n = (x - 63.5) / 63.5; return Math.abs(n) < 0.04 ? 0 : Math.max(-1, Math.min(1, n)); };
  if (rel) { if (role.do !== 'seek') return false; f.plane.roll(v); return true; }
  if (role.do !== 'param') return false;
  const val = role.invert ? 127 - v : v;
  if (role.param === 'speed') inp.pitch = centred(val);
  else if (role.param === 'saturate') inp.turn = centred(val);
  else if (role.param === 'contrast') inp.throttle = val / 127;
  else return false;
  return true;
}
let flightAt = performance.now();
setInterval(() => {
  const now = performance.now(), dt = (now - flightAt) / 1000;
  flightAt = now;
  for (const d of ['A', 'B']) {
    const clip = flyingClip(d);
    if (!clip) { if (flights[d]) { delete flights[d]; midi.disengage(d); } continue; }          // the knobs go back to their jobs, picking their values up again
    if (!flights[d] || flights[d].clip !== clip) flights[d] = { plane: createFlight(), clip };
    const f = flights[d];
    f.plane.input.real = !!state.decks[d].params.flightReal;          // realistic or arcade controls
    f.plane.setHills(hillShape(state.decks[d].params));          // what the terrain sliders make of the hills, as the stages draw them
    if (state.decks[d].playing) f.plane.step(dt);
    const pose = f.plane.pose();
    bus.send('flight', { deck: d, ...pose }); preview.setFlight(d, pose);
  }
}, 1000 / 60);
window.vjFlight = flights;       // for tests
const midiPill = $('#midi-status');
midi.onChange((s) => {
  if (s.status === 'unknown' || s.status === 'connected') fromCatalog();          // a device file for what is plugged in, if there is one and it is not loaded yet
  const text = s.sim ? s.name : { connected: s.name + (s.device && s.device.untested ? ' (untested map)' : ''), none: 'no midi device', unknown: 'unknown controller: set it up', denied: 'midi denied', unsupported: 'no web midi', off: 'midi' }[s.status] || s.status;
  midiPill.textContent = text; midiPill.className = 'pill ' + (s.status === 'connected' || s.sim ? 'on' : 'off');
  midiPill.title = s.status === 'connected' && s.device.untested ? `${s.device.device}: ${Object.keys(s.device.controls).length} controls, mapped from the Mixxx project's data and never tried on the unit. If a control does nothing or the wrong thing, click for the guided setup: what it learns takes this map's place.`
    : s.sim ? `${s.name}: the on-screen controller (mixtrack.html). Click for an LED sweep.`
    : s.status === 'connected' ? `${s.name}: ${Object.keys(s.device.controls).length} controls mapped. Click for an LED sweep.`
    : s.status === 'unknown' ? `${(s.deviceNames || []).join(', ')}: the tool has no mapping for this controller. Click for the guided setup: it asks for each control in turn and takes a few minutes.`
    : 'Click to connect a MIDI controller';
  if (s.status === 'connected') log.info('midi.connected', s.name); else if (s.status === 'denied') log.warn('midi.denied', s.error || '');
});
midiPill.addEventListener('click', async () => {
  if (midi.state.sim || (midi.state.status === 'connected' && !midi.state.device.untested)) { const n = await midi.sweep(); log.info('midi.sweep', `${n} LEDs`); }
  else if (midi.state.status === 'unknown' || midi.state.status === 'connected') window.open('midi-setup.html', 'vj-elato-setup');
  else midi.connect();
});
// The on-screen Mixtrack Pro (mixtrack.html, the sim button): it announces itself over the bus and
// sends the bytes the unit would; the controller takes it as its device and sends the LEDs back.
// It says hello again on every ping until it is taken, so a reloaded controller finds it.
let simFile = null;
bus.on('midisim-hello', async (m) => {
  if (midi.state.sim && simFile === m.device) return;
  try {
    const dev = await midiFile(m.device);
    simFile = m.device;
    midi.useSim(dev, (data) => bus.send('midi-led', { data: [...data] }));
    bus.send('midisim-taken', { device: m.device });
    log.info('midi.sim', dev.device);
  } catch (e) { log.warn('midi.sim', `${m.device}: ${e.message}`); }
});
bus.on('midi', (m) => { if (midi.state.sim && Array.isArray(m.data)) midi.handle(m.data); });
bus.on('midisim-bye', () => { simFile = null; midi.dropSim(); });
$('#sim-toggle').addEventListener('click', () => window.open('mixtrack.html', 'vj-elato-mixtrack', 'width=1180,height=600'));
// Device files written by the guided setup (midi-setup.html): kept in this browser and, with the
// local server, in the library folder. They come before the built-in ones, so a unit set up by
// hand is used as its owner set it up. A setup finished in another tab is taken up at once.
const MIDI_STORE = 'vj-elato-midi-devices';
async function userDevices() {
  const found = {};
  try { const r = await fetch(new URL('midi/user', location.href), { cache: 'no-store' }); if (r.ok) for (const d of (await r.json()).devices || []) found[d.device] = d; } catch { /* no local server */ }
  try { for (const d of Object.values(JSON.parse(localStorage.getItem(MIDI_STORE) || '{}'))) found[d.device] = d; } catch { /* nothing kept */ }
  return Object.values(found).filter((d) => d && d.controls && d.roles && Array.isArray(d.match));
}
async function loadUserDevices() {
  const mine = await userDevices();
  for (let i = midiDevices.length - 1; i >= 0; i--) if (midiDevices[i].by === 'guided setup') midiDevices.splice(i, 1);
  midiDevices.unshift(...mine);
  return mine.length;
}
window.addEventListener('storage', async (e) => { if (e.key === MIDI_STORE) { const n = await loadUserDevices(); log.info('midi.setup', `device files from the guided setup: ${n}`); midi.rescan(); } });
// The device files that come with the tool are not loaded at start: only midi/index.json is, the
// list of which port names belong to which file. A file is fetched when its controller is plugged
// in. A file with `"roles": "reference"` (the ones made from Mixxx's data, midi/community) holds
// controls only and takes what they do from the Mixtrack file, so every controller behaves alike.
const MIDI_REFERENCE = 'numark-mixtrack-pro.json';
let midiCatalog = [], midiReference = null;
const midiFile = async (f) => (await fetch(new URL('midi/' + f, location.href), { cache: 'no-store' })).json();
function withRoles(dev, ref) {
  if (dev.roles !== 'reference') return dev;
  const roles = {};
  for (const [id, c] of Object.entries(dev.controls)) {
    const r = JSON.parse(JSON.stringify(ref.roles[id] || { do: 'none' }));
    for (const x of [r, r.shift]) if (x) { if (c.invert && (c.type === 'fader' || c.type === 'knob')) x.invert = true; else delete x.invert; }      // which way round is the unit's own matter, not the reference's
    roles[id] = r;
  }
  return { ...dev, roles };
}
async function fromCatalog() {
  const names = midi.state.access ? [...midi.state.access.inputs.values()].map((p) => (p.name || '').toLowerCase()) : [];
  let pick = null, best = -1;
  for (const e of midiCatalog) for (const m of e.match) if (m.length > best && names.some((n) => n.includes(m.toLowerCase()))) { best = m.length; pick = e; }
  if (!pick || pick.asked) return;
  pick.asked = true;
  try {
    let dev = await midiFile(pick.file);
    if (dev.roles === 'reference') { midiReference = midiReference || await midiFile(MIDI_REFERENCE); dev = withRoles(dev, midiReference); }
    midiDevices.push(dev);
    log.info('midi.file', `${dev.device}: device file loaded${dev.untested ? ' (untested, from Mixxx data)' : ''}`);
    midi.rescan();
  } catch (e) { log.warn('midi.file', `could not load ${pick.file}: ${e.message}`); }
}
async function initMidi() {
  try {
    midiCatalog = (await midiFile('index.json')).devices || [];
    midi.state.devicesLoaded = true;
  } catch { /* no device files */ }
  await loadUserDevices();
  if (navigator.requestMIDIAccess) midi.connect();
}

// ---------- idle light show ----------
// After `idle` seconds without a touch on the controller, its lights play animations from
// lightshow.js until any input arrives; then the state LEDs come back. The preview canvas
// shows the same frames, so the show runs on screen even without the hardware.
const showPanel = $('#lightshow'), showCanvas = $('#show-canvas');
let show = null, showTimer = null, showFrames = 0;
state.show = { enabled: true, idle: 10, preview: true };
function ensureShow() {
  if (show || !midi.state.device || !midi.state.device.layout) return;
  show = createLightShow(midi.state.device.layout);
  const sel = $('#show-anim'); sel.innerHTML = '<option value="">auto (cycle)</option>' + show.animations.map((a) => `<option value="${a.name}">${a.name}</option>`).join('');
  showPanel.classList.remove('hidden');
}
function startShow() {
  if (!show || midi.state.show) return;
  midi.state.show = true; show.reset(); showFrames = 0;
  log.info('midi.show', 'idle light show started'); showSince = Date.now();
  showTimer = setInterval(showFrame, 1000 / 15);
}
let showSince = 0;
function stopShow(by) {
  if (!midi.state.show && !showTimer) return;
  // a show that ends within seconds of starting was not ended by a hand: say what did it
  if (showSince && Date.now() - showSince < 5000) log.info('midi.show.short', `light show ended after ${((Date.now() - showSince) / 1000).toFixed(1)} s by ${by || 'the page'}`);
  showSince = 0;
  clearInterval(showTimer); showTimer = null; midi.state.show = false;
  midi.refreshLeds(); $('#show-name').textContent = '';
}
function showFrame() {
  if (!show) return;
  const forced = $('#show-anim').value ? show.pick($('#show-anim').value) : null;
  const r = showCanvas.offsetParent && state.show.preview ? show.draw(showCanvas, Date.now(), show.frame(Date.now(), forced)) : show.frame(Date.now(), forced);
  if (midi.state.show) midi.setLeds(r.on);
  $('#show-name').textContent = r.name;
  showFrames++;
}
setInterval(() => {
  ensureShow();
  if (!show) return;
  const idleFor = (Date.now() - (midi.state.lastInput || 0)) / 1000;
  const connected = midi.state.status === 'connected' || midi.state.status === 'virtual';
  if (state.show.enabled && connected && !midi.state.show && idleFor >= state.show.idle) startShow();
  else if ((!state.show.enabled || !connected) && midi.state.show) stopShow();
  // keep the preview alive when the show is off too, so the design can be watched any time
  if (!midi.state.show && state.show.preview && showCanvas.offsetParent) { const r = show.frame(Date.now(), $('#show-anim').value ? show.pick($('#show-anim').value) : null); show.draw(showCanvas, Date.now(), r); $('#show-name').textContent = r.name + ' (preview)'; }
}, 500);
$('#show-enabled').addEventListener('change', (e) => { state.show.enabled = e.target.checked; persist(); if (!e.target.checked) stopShow(); });
$('#show-idle').addEventListener('change', (e) => { state.show.idle = Math.max(2, parseInt(e.target.value, 10) || 10); persist(); });
$('#show-preview').addEventListener('change', (e) => { state.show.preview = e.target.checked; showCanvas.classList.toggle('hidden', !e.target.checked); persist(); });
$('#show-now').addEventListener('click', () => { ensureShow(); if (midi.state.show) stopShow(); else { midi.state.lastInput = 0; startShow(); } });
window.vjShow = { start: startShow, stop: stopShow, frames: () => showFrames, get: () => show };

// ---------- boot ----------
function debounce(fn, ms) { let t; return () => { clearTimeout(t); t = setTimeout(fn, ms); }; }
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

(async () => {
  try {
    state.catalogs = await loadCatalogs();
  } catch (e) {
    results.innerHTML = `<div class="notice">Could not load catalogs: ${escapeHtml(e.message)}. Serve the folder over http, not file://.</div>`;
  }
  setTab('destockd');
  await probeProxy();
  initMidi();

  // Restore: prefer what a running player holds; otherwise our last saved state.
  const saved = loadPersisted();
  if (saved) {
    for (const name of ['A', 'B']) {
      const s = saved.decks && saved.decks[name];
      if (!s) continue;
      state.decks[name].params = { ...DEFAULT_PARAMS, ...s.params };
      state.decks[name].playing = !!s.playing;
      state.decks[name].clip = s.clip || null;
    }
    state.master = { ...DEFAULT_MASTER, ...saved.master };
    state.live = saved.live !== false;
    state.skipSegments = saved.skipSegments !== false;
    if (saved.show) state.show = { ...state.show, ...saved.show };
    if (saved.mods) state.mods = saved.mods;
    if (saved.auto) state.auto = { ...state.auto, ...saved.auto };
    if (saved.scenes) state.scenes = cleanScenes(saved.scenes);
    if (saved.sceneScope) state.sceneScope = { ...state.sceneScope, ...saved.sceneScope };
    if (saved.fit) state.fit = cleanFit({ ...saved.fit, grid: false });
    if (saved.sound) state.sound = { ...state.sound, ...saved.sound, on: false };          // listening starts with a click: a page may not open the microphone unasked
  }
  $('#show-enabled').checked = state.show.enabled; $('#show-idle').value = state.show.idle; $('#show-preview').checked = state.show.preview;
  $('#skip-segments').checked = state.skipSegments;
  syncInputs();
  bus.send('state?');
  setTimeout(async () => {
    await restoreLibrary();
    if (!state.playerHasState) await loadPreviews(true);
  }, 800);
  setTimeout(loadServerScenes, 6000);          // late and once: asked for at start-up it held the previews back after a reload
})();
