// The flight generator's head-up display: lines only, as on a fighter's HUD. hudSegments() turns a
// pose of the plane into line segments [x0, y0, x1, y1, ...] in the generator shader's screen space
// (x across -aspect..aspect, y up -1..1); gl.js draws them as thin soft-edged quads into the
// generator's picture, after the hills, so the deck's looks bend the HUD with the rest.
//
// The camera is the shader's: a ray through screen point p is camRot * (p, FOCAL), so a world
// direction d is seen at FOCAL * (d·right, d·up) / (d·forward). The horizon, the pitch ladder and the
// flight path marker are projected that way and sit on the drawn hills.
//
// h: { pos, rot (right, up, forward), vel, agl (above the ground under it), alpha, stall, grounded,
//      real, input: { pitch, turn, throttle }, time }

export const FOCAL = 1.7;
const DEG = Math.PI / 180;

// A stroke font on a 4 x 6 grid (x right, y up): each glyph a list of polylines.
const O = [[1, 0], [3, 0], [4, 1], [4, 5], [3, 6], [1, 6], [0, 5], [0, 1], [1, 0]];
const P = [[0, 0], [0, 6], [3, 6], [4, 5], [4, 4], [3, 3], [0, 3]];
const FONT = {
  0: [O],
  1: [[[1, 5], [2, 6], [2, 0]], [[1, 0], [3, 0]]],
  2: [[[0, 5], [1, 6], [3, 6], [4, 5], [4, 4], [0, 0], [4, 0]]],
  3: [[[0, 5], [1, 6], [3, 6], [4, 5], [4, 4], [3, 3], [1.5, 3]], [[3, 3], [4, 2], [4, 1], [3, 0], [1, 0], [0, 1]]],
  4: [[[3, 0], [3, 6], [0, 2], [4, 2]]],
  5: [[[4, 6], [0, 6], [0, 3.4], [3, 3.4], [4, 2.4], [4, 1], [3, 0], [0, 0]]],
  6: [[[4, 5], [3, 6], [1, 6], [0, 5], [0, 1], [1, 0], [3, 0], [4, 1], [4, 2], [3, 3], [0, 3]]],
  7: [[[0, 6], [4, 6], [1.2, 0]]],
  8: [[[1, 3], [0, 4], [0, 5], [1, 6], [3, 6], [4, 5], [4, 4], [3, 3], [1, 3], [0, 2], [0, 1], [1, 0], [3, 0], [4, 1], [4, 2], [3, 3]]],
  9: [[[0, 1], [1, 0], [3, 0], [4, 1], [4, 5], [3, 6], [1, 6], [0, 5], [0, 4], [1, 3], [4, 3]]],
  '-': [[[0.5, 3], [3.5, 3]]],
  '+': [[[0.5, 3], [3.5, 3]], [[2, 1.5], [2, 4.5]]],
  A: [[[0, 0], [0, 4], [2, 6], [4, 4], [4, 0]], [[0, 2.5], [4, 2.5]]],
  L: [[[0, 6], [0, 0], [4, 0]]],
  O: [O],
  P: [P],
  R: [P, [[2, 3], [4, 0]]],
  S: [[[4, 5], [3, 6], [1, 6], [0, 5], [0, 4], [1, 3], [3, 3], [4, 2], [4, 1], [3, 0], [1, 0], [0, 1]]],
  T: [[[0, 6], [4, 6]], [[2, 6], [2, 0]]],
  ' ': [],
};

export function hudSegments(h, aspect) {
  const out = [];
  const seg = (x0, y0, x1, y1) => out.push(x0, y0, x1, y1);
  const line = (pts) => { for (let i = 1; i < pts.length; i++) seg(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]); };
  // text of glyph height `size`, its middle at y; align 'l' (x is its left), 'r' (its right) or 'c'
  const text = (str, x, y, size, align = 'l') => {
    const k = size / 6, adv = 5.5 * k, w = str.length * adv - 1.5 * k;
    const x0 = align === 'r' ? x - w : align === 'c' ? x - w / 2 : x, y0 = y - size / 2;
    [...str].forEach((ch, i) => { for (const pl of FONT[ch] || []) line(pl.map(([gx, gy]) => [x0 + i * adv + gx * k, y0 + gy * k])); });
  };
  // a triangle by its tip, pointing along (dx, dy)
  const tri = (x, y, dx, dy, s = 0.03) => { const bx = x - dx * s * 1.2, by = y - dy * s * 1.2; line([[x, y], [bx - dy * s * 0.6, by + dx * s * 0.6], [bx + dy * s * 0.6, by - dx * s * 0.6], [x, y]]); };
  const box = (x0, y0, x1, y1) => line([[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]);

  const rot = h.rot, r = rot.slice(0, 3), u = rot.slice(3, 6), f = rot.slice(6, 9);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const project = (d) => { const z = dot(d, f); return z > 0.05 ? [FOCAL * dot(d, r) / z, FOCAL * dot(d, u) / z] : null; };
  const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

  // the nose's heading on the ground (looking straight up or down: the plane's up instead)
  let hd = Math.hypot(f[0], f[2]) > 0.02 ? norm([f[0], 0, f[2]]) : norm([-u[0] * Math.sign(f[1]), 0, -u[2] * Math.sign(f[1])]);
  const rh = [hd[2], 0, -hd[0]];                     // level, to the right of it
  const pitch = Math.asin(Math.max(-1, Math.min(1, f[1])));
  const bank = Math.atan2(-r[1], u[1]);
  const heading = ((Math.atan2(hd[0], hd[2]) / DEG) % 360 + 360) % 360;
  const speed = Math.hypot(...h.vel);

  // boresight: where the nose points, the "W"
  line([[-0.1, 0], [-0.05, 0], [-0.025, -0.035], [0, 0], [0.025, -0.035], [0.05, 0], [0.1, 0]]);

  // flight path marker: where the plane is going
  if (speed > 1) {
    const p = project(norm(h.vel));
    if (p) {
      const x = Math.max(-aspect * 0.8, Math.min(aspect * 0.8, p[0])), y = Math.max(-0.75, Math.min(0.75, p[1])), c = 0.022;
      const ring = []; for (let i = 0; i <= 8; i++) ring.push([x + c * Math.cos(i * Math.PI / 4), y + c * Math.sin(i * Math.PI / 4)]);
      line(ring); seg(x - c, y, x - c * 3, y); seg(x + c, y, x + c * 3, y); seg(x, y + c, x, y + c * 2);
    }
  }

  // pitch ladder: a rung every 5°, numbered every 10°, dashed below the horizon, tips towards it
  for (let a = -90; a <= 90; a += 5) {
    if (Math.abs(a - pitch / DEG) > 32) continue;
    const t = a * DEG, c = [hd[0] * Math.cos(t), Math.sin(t), hd[2] * Math.cos(t)];
    const up = [-hd[0] * Math.sin(t), Math.cos(t), -hd[2] * Math.sin(t)];
    const at = (s, lift = 0) => project(norm([c[0] + rh[0] * s + up[0] * lift, c[1] + up[1] * lift, c[2] + rh[2] * s + up[2] * lift]));
    if (a === 0) {                                   // the horizon: long, with a gap in the middle
      for (const sg of [-1, 1]) { const p0 = at(sg * 0.07), p1 = at(sg * 0.5); if (p0 && p1) seg(p0[0], p0[1], p1[0], p1[1]); }
      continue;
    }
    const major = a % 10 === 0, inner = 0.07, outer = major ? 0.2 : 0.14;
    for (const sg of [-1, 1]) {
      const pts = [];
      if (a > 0) pts.push([inner, outer]);
      else for (let k = 0; k < 3; k++) pts.push([inner + (outer - inner) * k / 3, inner + (outer - inner) * (k + 0.6) / 3]);
      for (const [s0, s1] of pts) { const p0 = at(sg * s0), p1 = at(sg * s1); if (p0 && p1) seg(p0[0], p0[1], p1[0], p1[1]); }
      const tip0 = at(sg * outer), tip1 = at(sg * outer, a > 0 ? -0.02 : 0.02);
      if (tip0 && tip1) seg(tip0[0], tip0[1], tip1[0], tip1[1]);
      if (major) { const q = at(sg * (outer + 0.025)); if (q) text(String(a), q[0], q[1], 0.04, sg > 0 ? 'l' : 'r'); }
    }
  }

  // heading tape across the top (yaw): the tape slides under a fixed centre mark, the heading in a
  // box below it, and a triangle on it where the plane is really going (off the nose in a skid or a drift)
  const TY = 0.84, TW = 0.45, perDeg = TW / 30;
  seg(-TW, TY, TW, TY);
  for (let d = Math.ceil((heading - 30) / 5) * 5; d <= heading + 30; d += 5) {
    const x = (d - heading) * perDeg, major = d % 10 === 0;
    if (Math.abs(x) > TW) continue;
    seg(x, TY, x, TY + (major ? 0.04 : 0.02));
    if (major && Math.abs(x) < TW - 0.04) text(String(((d % 360) + 360) % 360).padStart(3, '0'), x, TY + 0.075, 0.03, 'c');
  }
  seg(0, TY, 0, TY - 0.03);
  box(-0.06, TY - 0.1, 0.06, TY - 0.035); text(String(Math.round(heading) % 360).padStart(3, '0'), 0, TY - 0.0675, 0.035, 'c');
  if (Math.hypot(h.vel[0], h.vel[2]) > 1) {
    const track = Math.atan2(h.vel[0], h.vel[2]) / DEG, off = ((track - heading + 540) % 360) - 180;
    tri(Math.max(-TW, Math.min(TW, off * perDeg)), TY + 0.004, 0, -1, 0.02);
  }

  // bank scale (roll): an arc below the middle, ticks at 0, 10, 20, 30, 45 and 60°, and a triangle
  // at the bank, on the side of the ground
  const BR = 0.62, arc = [];
  for (let d = -60; d <= 60; d += 5) arc.push([BR * Math.sin(d * DEG), -BR * Math.cos(d * DEG)]);
  line(arc);
  for (const d of [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60]) {
    const L = d % 30 === 0 ? 0.05 : 0.03, s = Math.sin(d * DEG), c = Math.cos(d * DEG);
    seg(BR * s, -BR * c, (BR + L) * s, -(BR + L) * c);
  }
  {
    const b = Math.max(-62, Math.min(62, bank / DEG)) * DEG, s = Math.sin(b), c = Math.cos(b);
    tri(BR * s, -BR * c, s, -c, 0.03);
  }

  // pitch scale: a line right of the ladder, ±30°, with a triangle at the nose
  const PX = Math.min(aspect * 0.4, 0.56), PH = 0.45;
  seg(PX, -PH, PX, PH);
  for (let d = -30; d <= 30; d += 5) seg(PX, d / 30 * PH, PX + (d % 10 === 0 ? 0.035 : 0.018), d / 30 * PH);
  text('0', PX + 0.05, 0, 0.03, 'l');
  tri(PX - 0.004, Math.max(-PH, Math.min(PH, pitch / DEG / 30 * PH)), 1, 0, 0.025);

  // speed (left) and altitude (right): the number in a box, a tape of ticks sliding behind it
  const tape = (x, value, step, labelEvery, perUnit, side) => {
    const span = 0.42;
    seg(x, -span, x, span);
    for (let v = Math.ceil((value - span / perUnit) / step) * step; v <= value + span / perUnit; v += step) {
      const y = (v - value) * perUnit;
      if (Math.abs(y) < 0.05 || Math.abs(y) > span) continue;
      const major = v % labelEvery === 0;
      seg(x, y, x + side * (major ? 0.04 : 0.02), y);
      if (major && Math.abs(y) > 0.08) text(String(v), x + side * 0.055, y, 0.03, side > 0 ? 'l' : 'r');
    }
  };
  const SX = -Math.min(aspect * 0.62, 1.05), AX = Math.min(aspect * 0.62, 1.05);
  tape(SX + 0.13, Math.round(speed), 10, 50, 0.005, 1);
  box(SX - 0.13, -0.045, SX + 0.13, 0.045); text(String(Math.round(speed)), SX + 0.11, 0, 0.05, 'r');
  const alt = h.pos[1];
  tape(AX - 0.15, Math.round(alt), 20, 100, 0.0025, -1);
  box(AX - 0.15, -0.045, AX + 0.15, 0.045); text(String(Math.round(alt)), AX + 0.13, 0, 0.05, 'r');
  const vs = Math.round(h.vel[1]);
  text((vs > 0 ? '+' : '') + vs, AX + 0.13, -0.1, 0.035, 'r');
  if (h.agl != null && h.agl < 500) text('R ' + Math.max(0, Math.round(h.agl)), AX + 0.13, -0.16, 0.035, 'r');
  if (h.real) text('AOA ' + Math.round((h.alpha || 0) / DEG), SX + 0.13, -0.1, 0.035, 'r');

  // control inputs, lower left: the pitch fader (P), the mid knob (R) and the throttle (T)
  const inp = h.input || {}, CX = -aspect + 0.16, CY = -0.66, CL = 0.12;
  seg(CX, CY - CL, CX, CY + CL); tri(CX + 0.004, CY + (inp.pitch || 0) * CL, -1, 0, 0.022); text('P', CX, CY - CL - 0.06, 0.035, 'c');
  seg(CX + 0.12, CY, CX + 0.12 + 2 * CL, CY); tri(CX + 0.12 + CL + (inp.turn || 0) * CL, CY - 0.004, 0, 1, 0.022); text('R', CX + 0.12 + CL, CY - CL - 0.06, 0.035, 'c');
  const TX = CX + 0.24 + 2 * CL;
  seg(TX, CY - CL, TX, CY + CL); tri(TX + 0.004, CY - CL + (inp.throttle ?? 0) * 2 * CL, -1, 0, 0.022); text('T', TX, CY - CL - 0.06, 0.035, 'c');

  // warnings
  if (h.stall && (h.time * 3) % 1 < 0.6) text('STALL', 0, -0.3, 0.08, 'c');
  return out;
}
