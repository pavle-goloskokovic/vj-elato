// The plane of the flight generator. It is flown here, in the controller, where the MIDI arrives,
// and its pose is sent to the player (and handed to the controller's own preview): two pages each
// flying their own plane would soon be over different hills.
//
// Arcade flight, meant to look good with nobody at the controls as much as with someone:
//   throttle  0..1   speed
//   pitch    -1..1   the nose angle to hold (centre: level)
//   turn     -1..1   the bank to hold, and banking turns the plane (centre: straight on)
//   roll ticks       the jog wheel: rolls on top of all that, round and round if turned on
// With the pitch control in the middle, the plane climbs over hills ahead by itself. Into the ground
// all the same: a white flash and it starts again above where it fell.
//
// Realistic controls (input.real): a small plane flown by its forces. Its velocity is its own,
// apart from where the nose points; the air pushes on it by how the two differ.
//   pitch    -1..1   the elevator: the angle of attack to hold (centre: trimmed for about cruise speed);
//                    pulled hard it stalls, the lift goes and the nose drops
//   turn     -1..1   the ailerons: roll rate, the bank stays where it is left; on the ground, the nosewheel
//   throttle  0..1   thrust; at zero on the ground, the brakes
// Lift is across the velocity, grows with speed squared and the angle of attack, drag against it,
// gravity down, thrust along the nose; the nose swings round into the airflow like a weathervane.
// Nothing levels it or climbs for you. It lands on firm ground (not water) that is not too steep when
// it comes down slowly enough (sink under SINK), wings near level and the nose neither down nor too high;
// then it rolls, steers with the turn knob, brakes with the throttle shut and takes off again with speed
// and a pull. Anything harder is a crash.

// The hills' shape from the generator's four terrain sliders (genD..genG, 0..1, the middle being the
// hills as first made): { height, size, gain, water }. The one place the sliders become numbers: the
// stage hands the same to the shader, so the plane and the picture never disagree.
//   height  the highest hill, 92..735 (260)          size  the width of a hill, 735..92 (260): frequency
//   gain    each finer layer of bumps against the one before, 0.3..0.7 (0.5): roughness
//   water   its level; none at the bottom of its slider (18)
export function hillShape(p = {}) {
  const v = (k) => Math.min(1, Math.max(0, p[k] ?? 0.5));
  const height = 260 * Math.pow(2, (v('genD') - 0.5) * 3), size = 260 * Math.pow(2, -(v('genE') - 0.5) * 3), gain = 0.3 + 0.4 * v('genF');
  const w = v('genG'), mid = 18 / 260;
  const water = w < 0.02 ? -1 : height * (w < 0.5 ? mid * w * 2 : mid + (w - 0.5) * 2 * (0.45 - mid));
  return { height, size, gain, water };
}
export const DEFAULT_HILLS = hillShape();

// terrain() of the flight shader in generators.js, with its integer hash: the same bits on both sides
const K1 = 1597334673, K2 = 3812015801 | 0, K3 = 2246822519 | 0;
function hash(x, y) {
  let n = Math.imul(Math.imul(x, K1) ^ Math.imul(y, K2), K1);
  n ^= n >>> 16; n = Math.imul(n, K3) >>> 0;
  return (n >>> 8) / 16777216;
}
function noise(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y);
  let fx = x - ix, fy = y - iy;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
  const a = hash(ix, iy), b = hash(ix + 1, iy), c = hash(ix, iy + 1), d = hash(ix + 1, iy + 1);
  return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
}
// four layers of noise, each finer by `gain`, kept to the range they have at 0.5 so the shaping below holds
function fbm(x, y, gain) {
  let v = 0, w = 0.5;
  for (let i = 0; i < 4; i++) { v += w * noise(x, y); x = x * 2.03 + 17.1; y = y * 2.03 + 17.1; w *= gain; }
  return v * 0.9375 / (0.5 * (1 - Math.pow(gain, 4)) / (1 - gain));
}
const hillsAt = (x, z, h) => h.height * Math.pow(Math.min(1, Math.max(0, (fbm(x / h.size, z / h.size, h.gain) - 0.3) * 2)), 1.6);
// An airfield in the middle of every FIELD square (the first under the start): ground levelled for a
// runway along z, at the height of the hills there or just above the water, blended back into the hills
// around it; and along the runway's line at both ends a corridor where the hills are cut down below a
// shallow slope (CLEAR_SLOPE) rising from it, so there is always a way in. The shader draws the runway on
// the flat (RUNWAY_W, RUNWAY_L: its half width and half length).
export const FIELD = 3000, RUNWAY_W = 15, RUNWAY_L = 450;
const PAD_W = 45, PAD_L = 480, PAD_BLEND = 120;
const CLEAR_W = 60, CLEAR_BLEND = 160, CLEAR_LEN = 700, CLEAR_FADE = 300, CLEAR_SLOPE = 0.04;      // the corridor ends inside its square (PAD_L + CLEAR_LEN + CLEAR_FADE < FIELD / 2): the next field's own height would make a cliff at the edge
export const fieldOf = (x, z) => [Math.floor(x / FIELD + 0.5) * FIELD, Math.floor(z / FIELD + 0.5) * FIELD];
export const fieldHeight = (cx, cz, h = DEFAULT_HILLS) => Math.max(hillsAt(cx, cz, h), h.water + 4);
const smooth = (a, b, x) => { const k = Math.min(1, Math.max(0, (x - a) / (b - a))); return k * k * (3 - 2 * k); };
export function terrain(x, z, h = DEFAULT_HILLS) {
  const raw = hillsAt(x, z, h), [cx, cz] = fieldOf(x, z), lx = Math.abs(x - cx), lz = Math.abs(z - cz);
  const d = Math.hypot(Math.max(lx - PAD_W, 0), Math.max(lz - PAD_L, 0));
  const pad = d < PAD_BLEND, lane = lx < CLEAR_W + CLEAR_BLEND && lz < PAD_L + CLEAR_LEN + CLEAR_FADE;
  if (!pad && !lane) return raw;
  const e = fieldHeight(cx, cz, h);
  let y = raw;
  if (lane) {
    const cap = e + Math.max(lz - PAD_L, 0) * CLEAR_SLOPE, k = Math.max(smooth(CLEAR_W, CLEAR_W + CLEAR_BLEND, lx), smooth(PAD_L + CLEAR_LEN, PAD_L + CLEAR_LEN + CLEAR_FADE, lz));
    y = Math.min(raw, cap) + (raw - Math.min(raw, cap)) * k;
  }
  if (pad) y = e + (y - e) * smooth(0, PAD_BLEND, d);
  return y;
}
export const ground = (x, z, h = DEFAULT_HILLS) => Math.max(terrain(x, z, h), h.water);

// small vector helpers on [x, y, z]
const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => scale(a, 1 / (Math.hypot(a[0], a[1], a[2]) || 1));
// v turned by `ang` about the unit axis k (Rodrigues)
const turn = (v, k, ang) => { const c = Math.cos(ang), s = Math.sin(ang); return add(add(scale(v, c), cross(k, v), s), k, dot(k, v) * (1 - c)); };
const UP = [0, 1, 0];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

// Realistic flight, in units of the hills (about metres) and seconds
const GR = 9.8, CRUISE = 50;                // gravity; the speed it starts at
const KQ = 0.009;                           // lift and drag per speed squared: lift = KQ V² CL
const CL0 = 0.25, CLA = 4.5, STALL = 0.24;  // lift at no angle, per radian, and the stall angle (about 14°): stalls below ~29
const CD0 = 0.05, KI = 0.05;                // drag: of the plane, and induced by lift
const THRUST = 5;                           // full throttle; level top speed about 105
const TRIM = 0.05;                          // the angle of attack with the stick centred: level near CRUISE
const GEAR = 3.5;                           // the eye above the ground, standing on its wheels
const APPROACH = 900;                       // a realistic restart: this far short of the runway, inside its cleared corridor
const SINK = 4.5, SLOPE = 0.94;             // the hardest landing it survives (units a second down), the steepest ground (cos ~20°)

// Axes: x right, y up, z forward at the start. right = cross(up, forward), the shader's screen x.
export function createFlight() {
  const input = { throttle: 0.4, pitch: 0, turn: 0, real: false };
  const s = { pos: [0, 0, 0], r: [1, 0, 0], u: [0, 1, 0], f: [0, 0, 1], speed: 30, vel: [0, 0, 30], spin: 0, fade: 0, grace: 0,
    grounded: false, alpha: 0, stall: false, wasReal: false };
  let hills = DEFAULT_HILLS;
  const below = (x, z) => ground(x, z, hills);

  function restart(x = 0, z = 0) {
    s.pos = [x, below(x, z) + Math.max(110, hills.height * 0.4), z]; s.r = [1, 0, 0]; s.u = [0, 1, 0];
    s.f = norm([s.f[0], 0, s.f[2]]); if (!s.f[0] && !s.f[2]) s.f = [0, 0, 1];    // keeps its heading
    if (input.real) {          // realistic: on the approach to the nearest runway, above the hills on the way
      const [cx, cz] = fieldOf(x, z), e = fieldHeight(cx, cz, hills);
      let best = null;
      for (const dir of [1, -1]) {           // from whichever end has the lower hills on the way in
        const z0 = cz - dir * (RUNWAY_L + APPROACH);
        let top = e + 110;
        for (let k = 0; k < APPROACH; k += 25) top = Math.max(top, below(cx, z0 + dir * k) + 60);
        if (!best || top < best.top) best = { top, z0, dir };
      }
      s.pos = [cx, best.top, best.z0]; s.f = [0, 0, best.dir];
    }
    s.r = cross(s.u, s.f); s.spin = 0;
    s.speed = input.real ? CRUISE : 15 + 75 * input.throttle;
    s.vel = scale(s.f, s.speed); s.grounded = false; s.stall = false; s.nose = 0;
  }
  restart();

  // the jog wheel: each tick adds to the roll, which dies away when it stops turning
  // new hills from the sliders: ones grown up around the plane lift it out, no crash for that
  function setHills(h) {
    if (h.height === hills.height && h.size === hills.size && h.gain === hills.gain && h.water === hills.water) return;
    hills = h;
    const fl = norm([s.f[0], 0, s.f[2]]);
    if (s.grounded && terrain(s.pos[0], s.pos[2], hills) > hills.water) { s.pos[1] = below(s.pos[0], s.pos[2]) + GEAR; return; }      // standing on it: it stands on the new ground
    s.grounded = false;
    let g = below(s.pos[0], s.pos[2]);
    for (const k of [1, 2, 3, 4]) g = Math.max(g, below(s.pos[0] + fl[0] * s.speed * k, s.pos[2] + fl[2] * s.speed * k));      // what it flies into in the next seconds too
    if (s.pos[1] < g + 40) s.pos[1] = g + 40;
    s.grace = 2;          // and for a moment the ground pushes it up instead of wrecking it, while the autopilot climbs
  }
  function roll(ticks) { s.spin = clamp(s.spin + ticks * 0.0175, -7, 7); }

  // rotate the plane's axes about the unit axis k by ang
  const spinAbout = (k, ang) => { s.r = turn(s.r, k, ang); s.u = turn(s.u, k, ang); s.f = turn(s.f, k, ang); };

  function steerArcade(dt) {
    const bank = Math.atan2(-s.r[1], s.u[1]);                      // right wing down: positive
    const nose = Math.asin(clamp(s.f[1], -1, 1));
    // the nose angle to hold: the knob's, or with the knob left in the middle, high enough to clear what is ahead
    let want = input.pitch * 0.8;
    if (Math.abs(input.pitch) < 0.04) {
      const fl = norm([s.f[0], 0, s.f[2]]);
      let ahead = 0;
      for (const k of [0.8, 1.6, 2.6, 4]) ahead = Math.max(ahead, below(s.pos[0] + fl[0] * s.speed * k, s.pos[2] + fl[2] * s.speed * k));
      const clear = s.pos[1] - ahead;
      want = clear < 60 ? clamp((60 - clear) / 70, 0, 0.7) : s.pos[1] > Math.max(500, hills.height * 1.9) ? -0.15 : 0;
    }
    // roll: the jog's spin, or back towards the bank the turn knob asks for
    s.spin *= Math.exp(-dt * 2.2);
    const rollRate = Math.abs(s.spin) > 0.02 ? s.spin : s.spin + 2.2 * wrap(input.turn * 1.0 - bank);
    let a = rollRate * dt;
    [s.r, s.u] = [add(scale(s.r, Math.cos(a)), s.u, -Math.sin(a)), add(scale(s.u, Math.cos(a)), s.r, Math.sin(a))];
    // pitch about the level axis across the nose: the same whichever way up the plane is
    if (Math.abs(s.f[1]) < 0.97) {
      const h = norm(cross(s.f, UP));
      a = clamp(1.6 * (want - nose), -1.1, 1.1) * dt;
      s.r = turn(s.r, h, a); s.u = turn(s.u, h, a); s.f = turn(s.f, h, a);
    }
    // a bank turns the plane, like a wing that lifts sideways
    a = 0.9 * Math.sin(bank) * (s.u[1] > 0 ? 1 : 0.3) * dt;         // less of it upside down
    spinAbout(UP, a);
  }

  // Realistic: forces on a velocity of its own, ground contact with landing gear.
  const groundNormal = (x, z) => { const e = 2; return norm([below(x - e, z) - below(x + e, z), 2 * e, below(x, z - e) - below(x, z + e)]); };
  const onWater = (x, z) => terrain(x, z, hills) <= hills.water;
  function lift(alpha) {                    // lift coefficient: linear up to the stall, falling away past it
    const a = Math.abs(alpha), sg = Math.sign(alpha) || 1, lin = (x) => CL0 * Math.cos(x) + CLA * x;
    if (alpha >= -STALL && alpha <= STALL) return lin(alpha);
    return sg * Math.max(0.35, Math.abs(lin(sg * STALL)) - (a - STALL) * 3.5);
  }
  function stepReal(dt) {
    let v = s.vel, V = Math.hypot(...v);
    const vh = V > 0.5 ? scale(v, 1 / V) : s.f;
    // the airflow against the plane: angle of attack (positive: coming from below the nose) and sideslip
    const alpha = V > 0.5 ? Math.atan2(-dot(v, s.u), dot(v, s.f)) : 0, beta = V > 0.5 ? Math.atan2(dot(v, s.r), dot(v, s.f)) : 0;
    s.alpha = alpha; s.stall = !s.grounded && Math.abs(alpha) > STALL;
    // forces, as accelerations
    const q = KQ * V * V, cl = lift(alpha);
    let acc = [0, -GR, 0];
    const liftDir = norm(cross(vh, s.r));                          // across the airflow, on the plane's up side
    acc = add(acc, liftDir, Math.min(q * cl, 6 * GR));
    acc = add(acc, vh, -q * (CD0 + KI * cl * cl + (s.stall ? 0.25 : 0) + 0.5 * beta * beta));
    acc = add(acc, s.r, -q * 1.2 * beta);                          // the fuselage side on: pushed back into line
    acc = add(acc, s.f, THRUST * input.throttle);
    v = add(v, acc, dt);
    // turning the plane: the elevator sets the angle of attack, the stall drops the nose, the fin points it into the wind
    s.spin *= Math.exp(-dt * 2.2);
    const auth = Math.min(1, V * V / (CRUISE * CRUISE * 0.4));      // controls need air over them
    const want = TRIM + input.pitch * (input.pitch > 0 ? 0.28 : 0.2);
    if (!s.grounded) {
      let a = (input.turn * 2.0 + s.spin) * Math.max(0.3, auth) * dt;          // roll about the nose
      [s.r, s.u] = [add(scale(s.r, Math.cos(a)), s.u, -Math.sin(a)), add(scale(s.u, Math.cos(a)), s.r, Math.sin(a))];
      if (V > 2) {
        a = clamp(4 * auth * (want - alpha) - (s.stall ? 0.8 : 0) - (1 - auth) * 0.6, -1.5, 1.5) * dt;          // pitch about the wings, towards up; slow and it noses over
        s.f = norm(add(scale(s.f, Math.cos(a)), s.u, Math.sin(a))); s.u = cross(s.f, s.r);
        a = clamp(3 * beta, -1.5, 1.5) * dt;                                 // yaw about up, towards the airflow
        s.f = norm(add(scale(s.f, Math.cos(a)), s.r, Math.sin(a))); s.r = cross(s.u, s.f);
      }
    }
    s.vel = v; s.speed = Math.hypot(...v);
    s.pos = add(s.pos, v, dt);
    const g = below(s.pos[0], s.pos[2]), n = groundNormal(s.pos[0], s.pos[2]);
    if (!s.grounded) {
      if (s.pos[1] >= g + GEAR) return;
      // touching down: gently, level and on land, or a crash
      const sink = -dot(v, n), bank = Math.asin(clamp(dot(s.r, n), -1, 1)), nose = Math.asin(clamp(dot(s.f, n), -1, 1));
      const ok = !onWater(s.pos[0], s.pos[2]) && n[1] > SLOPE && sink < SINK && Math.abs(bank) < 0.3 && nose > -0.12 && nose < 0.4 && dot(s.u, n) > 0;
      if (!ok && s.grace <= 0) { s.fade = 1; restart(s.pos[0], s.pos[2]); return; }
      s.grounded = true; s.nose = clamp(nose, 0, 0.22);
    }
    // on the ground: the wheels hold it to the surface and to its heading
    if (onWater(s.pos[0], s.pos[2]) || n[1] < SLOPE - 0.08) { if (s.grace > 0) { s.grounded = false; s.pos[1] = g + GEAR + 1; return; } s.fade = 1; restart(s.pos[0], s.pos[2]); return; }      // rolled into the water or up a wall
    const vn = dot(v, n);
    if (s.pos[1] > g + GEAR + 0.3 && vn > 0) { s.grounded = false; return; }          // off the ground: lifted, or over a crest
    if (vn <= 0) s.pos[1] = g + GEAR;          // held to it, unless the wings are lifting it off
    let fl = norm(add(s.f, n, -dot(s.f, n)));
    fl = turn(fl, n, input.turn * 0.9 * Math.min(1, V / 8, 15 / Math.max(V, 1)) * (dot(v, fl) < 0 ? -1 : 1) * dt);          // the nosewheel: gentler the faster it rolls
    const rr = norm(cross(n, fl));
    let along = dot(v, fl), side = dot(v, rr);
    side *= Math.exp(-dt * 10);
    const brake = (input.throttle < 0.05 ? 6 : 0) + 0.3;
    along = Math.sign(along) * Math.max(0, Math.abs(along) - brake * dt);
    s.vel = add(add(scale(fl, along), rr, side), n, Math.max(0, vn));
    s.speed = Math.hypot(...s.vel);
    // the nose: on its wheel, raised by the elevator once there is air enough over it, no further than the tail allows
    const raise = clamp(auth * auth * Math.max(0, want - TRIM) / 0.28 * 0.22, 0, 0.22);
    s.nose = (s.nose || 0) + clamp(raise - (s.nose || 0), -0.6 * dt, 0.6 * dt);
    s.f = norm(add(scale(fl, Math.cos(s.nose)), n, Math.sin(s.nose))); s.r = rr; s.u = cross(s.f, s.r);
  }

  function step(dt) {
    dt = Math.min(dt, 0.1);
    if (input.real !== s.wasReal) {          // between modes: the speed carries over, along the nose
      s.wasReal = input.real;
      if (input.real) s.vel = scale(s.f, s.speed);
      else if (s.grounded) { s.grounded = false; s.pos[1] += 4; s.grace = 2; }
    }
    s.grace = Math.max(0, s.grace - dt);
    s.fade = Math.max(0, s.fade - dt * 1.5);
    if (input.real) { stepReal(dt); return; }
    steerArcade(dt);
    // keep the axes square
    s.f = norm(s.f); s.r = norm(cross(s.u, s.f)); s.u = cross(s.f, s.r);
    // speed: towards the throttle's, lost climbing and won diving
    s.speed += (15 + 75 * input.throttle - s.speed) * (1 - Math.exp(-dt * 0.7)) - s.f[1] * 9.8 * 0.6 * dt;
    s.speed = clamp(s.speed, 8, 160);
    s.vel = scale(s.f, s.speed);
    s.pos = add(s.pos, s.f, s.speed * dt);
    const floor = below(s.pos[0], s.pos[2]) + 3;
    if (s.pos[1] < floor) { if (s.grace > 0) s.pos[1] = floor; else { s.fade = 1; restart(s.pos[0], s.pos[2]); } }
  }

  // The camera: the plane's axes. rot is the shader's mat3, columns right, up, forward.
  // With it what the HUD (hud.js) shows that only the plane knows: angle of attack, stall, wheels on
  // the ground, which controls, and where the pitch fader, the mid knob and the throttle sit.
  function pose() {
    return { pos: s.pos, rot: [...s.r, ...s.u, ...s.f], vel: s.vel, fade: s.fade,
      alpha: input.real ? s.alpha : 0, stall: !!(input.real && s.stall), grounded: !!(input.real && s.grounded), real: !!input.real,
      input: { pitch: input.pitch, turn: input.turn, throttle: input.throttle } };
  }

  return { input, roll, step, pose, restart, setHills, state: s };
}
