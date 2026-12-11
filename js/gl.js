// WebGL2 compositor shared by the player and the controller previews.
//
// Each deck's video is sampled as a texture and run through a per-deck effect
// shader into its own framebuffer. The two decks are then mixed (crossfade +
// blend mode) with a feedback trail from the previous frame into a ping-pong
// framebuffer. The master's tape (a drawn VHS look) and TV set (tv.js, a simulated
// television) then play that picture, and the result is blitted to one or more
// panes of the canvas through the picture tube (scanlines, mask, curvature) with
// strobe applied. The player uses one full-window pane; the controller shows
// deck A, the output and deck B side by side at a small size.
//
// Only decks whose video can be read by WebGL are drawn here: local files
// (blob: URLs) and same-origin files. Neither Destockd's CDN nor archive.org's
// storage nodes send CORS headers on video, so streams taint WebGL and the
// stage keeps such a deck as a plain <video> layer with CSS filters instead.

import { createTv, TIMING } from './tv.js';
import { GEN_BY_ID, genShader } from './generators.js';
import { DEFAULT_HILLS } from './flight.js';
import { hudSegments } from './hud.js';

const VERT = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);   // one triangle covering the viewport
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const DECK_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D tex;
uniform sampler2D otherTex;   // the other deck as it was last drawn, its own effects on it: what the cross effects read
uniform vec2 texSize, outSize;
uniform float fitCover, zoom, saturate, contrast, brightness, time;
uniform vec2 crop;          // fraction trimmed from each side (x) and top/bottom (y): 0.125 removes 4:3 pillarbox bars
// The looks (DECK_LOOKS below) are declared by deckFrag(): as uniforms where a look is in use, as
// constants at rest where it is not, so the compiler drops its code. What they mean:
//   blur        radius in output pixels; a 12-tap disc, cheap and good enough for a VJ blur
//   halftone, dither, ledWall, ascii   screen grids: each sets its cell size; they layer, the picture read at the coarsest
//   palette     brightness mapped onto colours: 1 duotone, 2 thermal, 3 cyanotype, 4 phosphor; hue turns them
//   edges       1 white outlines on black, 2 outlines over the picture, 3 neon
//   riso        three spot inks on paper, this far out of register
//   radialBlur  above zero streaks out from the middle, below zero spins around it
//   stretch     above zero the column at this distance from the right edge is pulled out to the edge, below zero a row to the bottom
//   lumalines   rows of lines pushed up by brightness
//   scanMod     scan lines that swell with brightness
//   photocopy   a photocopied print: sharpened, grain under a steep curve, warm ink on cream paper
//   glow, rays  light bleeding around bright areas; streaks of it from the middle of the picture
//   glass, rim  the picture's brightness taken as relief: refracted through it; lit from the side
//   relief      embossed like pressed metal: each scanline loses its slow brightness, the rest is overdriven over grey
//   colorCast   a coloured gel, the slider picks the colour
//   drift       the three colours come apart and wander, each its own way
//   bump        a lens wandering over the picture: above zero it magnifies, below zero it pinches
//   hatch       drawn in pen: the darker a place, the more directions of hatching cross it
//   tiles       cut into tiles that swap places, dealt anew every second
//   lens        a smeared lens: light blooms through the smudges, the rest hazes over
//   displace    pushed about by its own brightness: above zero sideways, below zero up and down
//   crossPush, crossKey, crossTint   the other deck acting on this one: its brightness and colour push this picture
//               about; this picture shows only where the other is bright (below zero: where it is dark); this
//               picture takes the other's colour and keeps its own brightness
/*LOOKS*/

// 5x5 glyphs, sparse to dense: space . : - + = o % @ #  (bit = row * 5 + column, row 0 on top)
const int GLYPHS[10] = int[](0, 4194304, 131200, 14336, 145536, 459200, 15255086, 27070835, 15398446, 11512810);

const float BAYER[16] = float[](0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
float hash(vec2 p) {        // Dave Hoskins' hash without sine: no banding on pixel coordinates
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
vec2 noise2(vec2 p) {       // smooth value noise, two channels
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  vec2 a = vec2(hash(i), hash(i + 31.7)), b = vec2(hash(i + vec2(1.0, 0.0)), hash(i + vec2(1.0, 0.0) + 31.7));
  vec2 c = vec2(hash(i + vec2(0.0, 1.0)), hash(i + vec2(0.0, 1.0) + 31.7)), e = vec2(hash(i + 1.0), hash(i + 1.0 + 31.7));
  return mix(mix(a, b, f.x), mix(c, e, f.x), f.y);
}
// where grid line k of n sits on screen: evenly spaced, pushed about by amt, gliding to a new place every second
float cutAt(float k, float n, float row, float amt) {
  if (k <= 0.0) return 0.0;
  if (k >= n) return 1.0;
  float tick = floor(time), f = smoothstep(0.0, 0.35, fract(time));
  float j = mix(hash(vec2(k + row * 17.0, tick)), hash(vec2(k + row * 17.0, tick + 1.0)), f);
  return (k + (j - 0.5) * 0.9 * amt) / n;
}
// screen position -> picture position along one axis of the stretchy grid
float unstretch(float x, float row, float amt) {
  const float N = 5.0;
  for (float k = 0.0; k < N; k++) {
    float a = cutAt(k, N, row, amt), b = cutAt(k + 1.0, N, row, amt);
    if (x < b || k == N - 1.0) return (k + clamp((x - a) / max(b - a, 1e-4), 0.0, 1.0)) / N;
  }
  return x;
}
vec3 paletteMap(float l) {
  l = clamp(l, 0.0, 1.0);
  if (palette == 1) return mix(vec3(0.12, 0.0, 0.38), vec3(1.0, 0.86, 0.25), l);
  if (palette == 2) {
    if (l < 0.25) return mix(vec3(0.02, 0.0, 0.15), vec3(0.45, 0.0, 0.6), l * 4.0);
    if (l < 0.5) return mix(vec3(0.45, 0.0, 0.6), vec3(0.95, 0.15, 0.1), (l - 0.25) * 4.0);
    if (l < 0.75) return mix(vec3(0.95, 0.15, 0.1), vec3(1.0, 0.8, 0.1), (l - 0.5) * 4.0);
    return mix(vec3(1.0, 0.8, 0.1), vec3(1.0), (l - 0.75) * 4.0);
  }
  if (palette == 3) return mix(vec3(0.04, 0.17, 0.42), vec3(0.93, 0.96, 1.0), l);
  return l * vec3(0.15, 1.0, 0.35) + pow(l, 4.0) * 0.4;
}

const vec2 TAPS[12] = vec2[](
  vec2(-0.326, -0.406), vec2(-0.840, -0.074), vec2(-0.696, 0.457), vec2(-0.203, 0.621),
  vec2(0.962, -0.195), vec2(0.473, -0.480), vec2(0.519, 0.767), vec2(0.185, -0.893),
  vec2(0.507, 0.064), vec2(0.896, 0.412), vec2(-0.322, -0.933), vec2(-0.792, -0.598));

const float PI = 3.14159265;

// t is in picture space (0..1 over the cropped picture)
vec4 sampleTex(vec2 t) {
  if (t.x < 0.0 || t.x > 1.0 || t.y < 0.0 || t.y > 1.0) return vec4(0.0);
  // textureLod, not texture: a plain texture() needs screen-space gradients, and Direct3D cannot take
  // those inside a branch, so it runs every effect's samples on every pixel whether the effect is on
  // or not. With an explicit level the branches stay real branches. (The video has no mip levels.)
  return textureLod(tex, crop + t * (1.0 - 2.0 * crop), 0.0);
}
vec3 hueRotate(vec3 c, float a) {
  const mat3 toYIQ = mat3(0.299, 0.596, 0.211, 0.587, -0.274, -0.523, 0.114, -0.322, 0.312);
  const mat3 toRGB = mat3(1.0, 1.0, 1.0, 0.956, -0.272, -1.106, 0.621, -0.647, 1.703);
  vec3 yiq = toYIQ * c;
  float s = sin(a), co = cos(a);
  yiq.yz = mat2(co, -s, s, co) * yiq.yz;
  return toRGB * yiq;
}
// The light a glow or a ray is made of: the picture from a small mip level (the renderer builds
// the mip chain only while one of the two is on), so a handful of taps is already soft, and only
// what is brighter than the knee, after the deck's brightness and contrast.
vec3 lightAt(vec2 t, float lod, float knee) {
  if (t.x < 0.0 || t.x > 1.0 || t.y < 0.0 || t.y > 1.0) return vec3(0.0);
  vec4 sm = textureLod(tex, crop + t * (1.0 - 2.0 * crop), lod);
  vec3 v = (sm.rgb * brightness - 0.5) * contrast + 0.5;
  return max(v, 0.0) * sm.a * smoothstep(knee, knee + 0.35, luma(v));
}
// The picture's brightness as a landscape, for glass and rim light: its slope at t, read from a
// soft mip level so film grain does not count as terrain. r is the reach of the probe, in picture uv.
vec2 slopeAt(vec2 t, vec2 r, float lod) {
  vec2 a = crop + clamp(t, 0.0, 1.0) * (1.0 - 2.0 * crop), k = r * (1.0 - 2.0 * crop);
  return vec2(luma(textureLod(tex, a + vec2(k.x, 0.0), lod).rgb) - luma(textureLod(tex, a - vec2(k.x, 0.0), lod).rgb),
              luma(textureLod(tex, a + vec2(0.0, k.y), lod).rgb) - luma(textureLod(tex, a - vec2(0.0, k.y), lod).rgb));
}

void main() {
  float ca = outSize.x / outSize.y;
  float ta = (texSize.x * (1.0 - 2.0 * crop.x)) / (texSize.y * (1.0 - 2.0 * crop.y));
  vec2 uv = vUv;

  // screen grids: the picture is read once, at the middle of the coarsest active cell; every active grid
  // then shapes its own cell after the colour chain, so they layer (LED blocks made of dots, dithered dots)
  vec2 scr = vUv * outSize;
  float k720 = outSize.y / 720.0, coarse = 0.0;
  vec2 ditI = vec2(0.0), ledF = vec2(0.0), dotF = vec2(0.0);
  float dotPx = 1.0;
  if (dither > 0.0) {
    float px = floor(mix(2.0, 9.0, dither) * k720 + 0.5);
    ditI = floor(scr / px);
    coarse = px; uv = (ditI + 0.5) * px / outSize;
  }
  if (ledWall > 0.0) {
    float px = mix(8.0, 70.0, ledWall) * k720;
    vec2 sz = vec2(px * 1.5, px), q = scr / sz, i = floor(q);
    ledF = q - i - 0.5;
    if (px > coarse) { coarse = px; uv = (i + 0.5) * sz / outSize; }
  }
  if (halftone > 0.0) {
    dotPx = mix(5.0, 40.0, halftone) * k720;
    const mat2 R = mat2(0.7071, 0.7071, -0.7071, 0.7071);       // the screen is turned 45 degrees, as in print
    vec2 q = R * scr / dotPx, i = floor(q);
    dotF = q - i - 0.5;
    if (dotPx > coarse) { coarse = dotPx; uv = transpose(R) * ((i + 0.5) * dotPx) / outSize; }
  }
  vec2 chrF = vec2(0.0);
  if (ascii > 0.0) {
    float px = mix(8.0, 48.0, ascii) * k720;
    vec2 sz = vec2(px * 0.7, px), q = scr / sz, i = floor(q);
    chrF = q - i;
    if (px > coarse) { coarse = px; uv = (i + 0.5) * sz / outSize; }
  }

  if (stretch > 0.0) uv.x = min(uv.x, 1.0 - stretch);
  else if (stretch < 0.0) uv.y = max(uv.y, -stretch);
  if (stretchGrid > 0.0) {          // rows first, then each row cuts its own columns
    float y = unstretch(uv.y, 0.0, stretchGrid);
    uv = vec2(unstretch(uv.x, 1.0 + floor(y * 5.0), stretchGrid), y);
  }
  if (interference > 0.0) uv.x += sin(vUv.y * 40.0 + time * 6.0) * 0.006 * interference;

  // band glitch: the picture is cut into bands, re-rolled eight times a second; a hit band jumps sideways,
  // repeats a crop of itself or splits its colours
  float split = rgbShift * 0.04;
  if (glitch > 0.0) {
    float tick = floor(time * 8.0);
    float bh = 0.03 + 0.13 * hash(vec2(tick, 1.0));
    float band = floor(uv.y / bh + hash(vec2(tick, 2.0)));
    if (hash(vec2(band, tick)) < glitch * 0.8) {
      float r2 = hash(vec2(band + 7.0, tick)), r3 = hash(vec2(band + 13.0, tick));
      uv.x += (r2 - 0.5) * 0.6 * glitch;
      if (r3 < 0.4) { float w = 0.04 + 0.2 * r2; uv.x = r2 * (1.0 - w) + mod(uv.x, w); }
      else if (r3 > 0.65) split += 0.05 * glitch;
      uv.x = fract(uv.x);
    }
  }

  vec2 d = (uv - 0.5) * vec2(ca, 1.0);
  if (fisheye != 0.0) {             // lens bulge: the middle swells, the rim crowds in; below zero the reverse. Top and bottom edges stay put
    float k = fisheye > 0.0 ? fisheye * 4.0 : fisheye * 0.8;
    d *= (1.0 + k * dot(d, d)) / (1.0 + k * 0.25);
  }
  if (bump != 0.0) {                // a lens a third of the picture wide, drifting round it on a slow loop
    vec2 at = vec2(0.3 * ca * sin(time * 0.31), 0.25 * sin(time * 0.47 + 1.3)), q = d - at;
    float r = length(q) / 0.34;
    if (r < 1.0) { float k = 1.0 - r * r; d = at + q * (1.0 - bump * 0.75 * k * k); }
  }
  if (spiral != 0.0) {              // wrung around the middle, the rim held still
    float k = max(0.0, 1.0 - length(d) / 0.9);
    float a = spiral * 6.0 * k * k, sn = sin(a), cs = cos(a);
    d = mat2(cs, -sn, sn, cs) * d;
  }
  if (ripple > 0.0) {               // rings spreading from the middle
    float r = length(d);
    d += (r > 0.0 ? d / r : vec2(0.0)) * sin(r * 36.0 - time * 5.0) * 0.035 * ripple;
  }
  if (warp > 0.0) d += (noise2(d * 2.5 + vec2(time * 0.25, -time * 0.18)) - 0.5) * 0.45 * warp;
  if (kaleido >= 2) {
    float seg = 2.0 * PI / float(max(kaleido, 1));
    float a = atan(d.y, d.x), r = length(d);
    a = mod(a, seg); a = abs(a - seg * 0.5);
    d = r * vec2(cos(a), sin(a));
  }
  if (rotate != 0.0) { float s = sin(rotate), c = cos(rotate); d = mat2(c, -s, s, c) * d; }
  d /= zoom;
  uv = d / vec2(ca, 1.0) + 0.5;
  if (mirror == 1 || mirror == 3) uv.x = 0.5 - abs(uv.x - 0.5);
  if (mirror == 2 || mirror == 3) uv.y = 0.5 - abs(uv.y - 0.5);
  if (tiles > 0.0) {                // a grid of tiles; some of them, more as the slider rises, show another tile's piece, a few of those flipped
    float n = floor(mix(3.0, 9.0, tiles)), tick = floor(time);
    vec2 cells = vec2(n, max(2.0, floor(n / ca + 0.5))), id = floor(uv * cells), f = fract(uv * cells);
    if (hash(id + tick * 13.7) < 0.25 + 0.6 * tiles) {
      vec2 to = floor(vec2(hash(id + tick + 3.1), hash(id + tick + 9.4)) * cells);
      if (hash(id + tick + 5.0) < 0.3) f.x = 1.0 - f.x;
      uv = (to + f) / cells;
    }
  }
  if (pixelate > 0.0) {
    float n = mix(400.0, 8.0, pixelate);
    vec2 cells = vec2(n, n / ca);
    uv = (floor(uv * cells) + 0.5) / cells;
  }

  vec2 s = vec2(1.0);
  if ((ca > ta) != (fitCover > 0.5)) s.x = ca / ta; else s.y = ta / ca;
  vec2 t = (uv - 0.5) * s + 0.5;

  vec4 oth = vec4(0.0);
  if (crossPush != 0.0 || crossKey != 0.0 || crossTint > 0.0) oth = textureLod(otherTex, vUv, 0.0);   // the other deck at this place on the screen
  if (crossPush != 0.0) {           // sideways by how bright the other deck is here, up and down by how warm or cold; nothing where it is empty
    t += vec2((luma(oth.rgb) - 0.5) / ta, (oth.r - oth.b) * 0.6) * oth.a * crossPush * 0.3;
  }
  if (displace != 0.0) {            // every point is read from a little way off, further the brighter or darker it is than mid-grey
    float lum = luma(sampleTex(t).rgb) - 0.5;
    t += (displace > 0.0 ? vec2(1.0 / ta, 0.0) : vec2(0.0, 1.0)) * lum * displace * 0.25;
  }
  vec2 glassG = vec2(0.0);
  if (glass > 0.0) {                // the picture seen through glass shaped like itself: each point is read a little down its own slope
    glassG = slopeAt(t, 0.012 * vec2(1.0 / ta, 1.0), 3.0);
    t -= glassG * vec2(1.0 / ta, 1.0) * 0.22 * glass;
  }
  vec4 c = sampleTex(t);
  float lineMask = 1.0;
  if (lumalines > 0.0) {            // ridge lines, front to back: the first line this pixel sits on is drawn, anything under a ridge is hidden
    float n = mix(90.0, 24.0, lumalines), h = 1.0 / n, amp = 3.5 * h;
    float j0 = floor(t.y * n);
    vec4 hit = vec4(0.0); lineMask = 0.0;
    for (float j = 4.0; j >= 0.0; j--) {
      float base = (j0 - j + 0.5) * h;
      vec4 sm = sampleTex(vec2(t.x, base));
      float top = base + amp * luma(sm.rgb) * sm.a;
      if (abs(t.y - top) < h * 0.16) { hit = sm; lineMask = 1.0; break; }
      if (t.y < top) break;
    }
    c = vec4(hit.rgb, c.a);
  }
  if (radialBlur != 0.0) {
    vec4 acc = vec4(0.0);
    vec2 p = (t - 0.5) * vec2(ta, 1.0);
    for (float i = 0.0; i < 14.0; i++) {
      float f = (i + hash(scr + i)) / 14.0 * abs(radialBlur);
      vec2 q = p * (1.0 - 0.35 * f);
      if (radialBlur < 0.0) { float a = 0.5 * f, sn = sin(a), cs = cos(a); q = mat2(cs, -sn, sn, cs) * p; }
      acc += sampleTex(q / vec2(ta, 1.0) + 0.5);
    }
    c = vec4(acc.rgb / 14.0, max(c.a, acc.a / 14.0));
  }
  if (riso > 0.0) {                 // each ink is one channel's shadow, printed a little off, in four strengths
    vec2 off = vec2(0.004 + 0.02 * riso, 0.002 + 0.008 * riso);
    vec3 dens = 1.0 - vec3(sampleTex(t - off).r, c.g, sampleTex(t + off).b);
    dens = floor(dens * 3.0 + 0.5 + (hash(scr) - 0.5) * 0.5) / 3.0;
    vec3 paper = vec3(0.96, 0.94, 0.88);
    c.rgb = paper * mix(vec3(1.0), vec3(0.0, 0.47, 0.75), dens.r) * mix(vec3(1.0), vec3(1.0, 0.28, 0.5), dens.g) * mix(vec3(1.0), vec3(1.0, 0.9, 0.1), dens.b);
  }
  if (split > 0.0) {
    vec2 sh = vec2(split, 0.0);
    c.r = sampleTex(t + sh).r;
    c.b = sampleTex(t - sh).b;
  }
  if (drift > 0.0) {                // red and blue leave green behind and wander, with a lurch now and then
    float tk = time * 0.9, kick = 1.0 + 2.5 * step(0.82, hash(vec2(floor(time * 6.0), 5.0)));
    vec2 k = vec2(0.09 / ta, 0.05) * drift * kick;
    c.r = sampleTex(t + (noise2(vec2(tk, 3.0)) - 0.5) * k).r;
    c.b = sampleTex(t + (noise2(vec2(tk + 40.0, 9.0)) - 0.5) * k).b;
  }
  if (blur > 0.0) {
    vec2 r = blur * 2.0 / outSize * s;          // output pixels -> picture uv, through the fit scale
    vec4 acc = vec4(0.0);
    for (int i = 0; i < 12; i++) acc += sampleTex(t + TAPS[i] * r);
    acc /= 12.0;
    c = vec4(mix(acc.rgb, c.rgb, 0.0), max(c.a, acc.a));
  }
  if (c.a <= 0.0) { o = vec4(0.0); return; }

  vec3 col = c.rgb * brightness;
  col = (col - 0.5) * contrast + 0.5;
  float l = luma(col);
  col = mix(vec3(l), col, saturate);
  if (glow > 0.0 || rays > 0.0 || lens > 0.0) {
    vec3 light = vec3(0.0);
    if (lens > 0.0) {                 // smudges fixed to the screen, large and small: only through them does the light bloom, wide and soft
      vec2 q = vUv * vec2(ca, 1.0), rad = 0.1 * vec2(1.0 / ta, 1.0);
      float dirt = 0.0;               // seven round smears, each with its own place, size and thickness
      for (float i = 0.0; i < 7.0; i++) {
        float rr = 0.12 + 0.2 * hash(vec2(i, 4.1));
        dirt += smoothstep(rr, rr * 0.35, length(q - vec2(hash(vec2(i, 1.3)) * ca, hash(vec2(i, 7.9))))) * (0.5 + 0.5 * hash(vec2(i, 2.2)));
      }
      vec3 acc = vec3(0.0);
      float turn = hash(scr) * 6.2832, sn = sin(turn), cs = cos(turn);          // the ring of taps turned differently at every pixel: grain instead of blocks
      for (int i = 0; i < 12; i++) acc += lightAt(t + mat2(cs, -sn, sn, cs) * TAPS[i] * rad * (0.6 + 0.8 * hash(scr + float(i))), 3.0, 0.35);
      light += acc / 12.0 * dirt * 2.2 * lens;
      col = mix(col, col * 0.85 + 0.12, 0.5 * lens);          // and a haze over everything
    }
    if (glow > 0.0) {                 // bright areas bleed: a ring of soft taps near, a second one further out
      vec2 rad = (0.012 + 0.05 * glow) * vec2(1.0 / ta, 1.0);
      vec3 acc = vec3(0.0);
      for (int i = 0; i < 12; i++) acc += lightAt(t + TAPS[i] * rad, 3.0, 0.45) + 0.6 * lightAt(t - TAPS[i].yx * rad * 2.6, 4.5, 0.45);
      light += acc / 12.0 * (0.5 + 1.6 * glow);
    }
    if (rays > 0.0) {                 // streaks from the middle of the picture through whatever is bright, fading with distance
      vec2 dir = vec2(0.5) - t;
      float len = mix(0.35, 0.97, rays), jit = hash(scr + 3.7);
      vec3 acc = vec3(0.0);
      for (float i = 0.0; i < 20.0; i++) {
        float f = (i + jit) / 20.0;
        acc += lightAt(t + dir * f * len, 2.0, 0.55) * (1.0 - f);
      }
      light += acc / 20.0 * (1.0 + 4.0 * rays);
    }
    col += mix(vec3(luma(light)), light, saturate);
  }
  if (glass > 0.0) {                // a highlight where the glass faces the lamp
    vec3 n = normalize(vec3(-glassG * 9.0, 1.0));
    col += pow(max(dot(n, normalize(vec3(-0.45, 0.55, 0.7))), 0.0), 28.0) * 0.9 * smoothstep(0.0, 0.25, glass);
  }
  if (rim > 0.0) {                  // brightness as relief, lit from a lamp that circles slowly: slopes facing it catch light, the far sides fall into shade
    vec2 g = slopeAt(t, 0.005 * vec2(1.0 / ta, 1.0), 1.5);
    float ang = time * 0.5, lit = dot(g, vec2(cos(ang), sin(ang))) * 7.0 * contrast * brightness;
    col += vec3(1.0, 0.95, 0.85) * clamp(lit, 0.0, 1.0) * 1.6 * rim;
    col *= 1.0 - clamp(-lit, 0.0, 1.0) * 0.7 * rim;
  }
  if (relief > 0.0) {
    // Pressed metal, the way a video signal embosses when its slow part is taken away: along each
    // scanline the brightness loses its running average to the left (so every edge throws light
    // one way and a drooping shadow the other), a smaller share against the line above lights top
    // edges, and what is left is driven over mid-grey until it clips.
    vec2 e = k720 / outSize * s;
    float here = luma(sampleTex(t).rgb), avg = 0.0, wsum = 0.0;
    for (float i = 1.0; i <= 8.0; i++) {
      float w = exp(-0.32 * i);
      avg += w * luma(sampleTex(t - vec2(e.x * 2.5 * i, 0.0)).rgb); wsum += w;
    }
    float hp = (here - avg / wsum) + 0.4 * (here - luma(sampleTex(t - vec2(0.0, e.y * 2.0)).rgb));
    float v = clamp(0.5 + hp * mix(1.5, 16.0, relief * relief) * contrast, 0.0, 1.0);
    vec3 emb = vec3(v) * brightness + (col - vec3(l)) * 0.2 * (1.0 - relief);   // a trace of the colour while the look is light
    col = mix(col, emb, smoothstep(0.0, 0.25, relief));
  }
  if (photocopy > 0.0) {
    // Sharpen first (an unsharp mask over a small cross), then add grain and only then run the
    // steep curve: the grain decides which side of the curve a mid-tone pixel lands on, so
    // mid-tones break into speckle as on a copier, while blacks and whites stay solid.
    vec2 e = 1.5 * k720 / outSize * s;
    float nb = 0.25 * (luma(sampleTex(t + vec2(e.x, 0.0)).rgb) + luma(sampleTex(t - vec2(e.x, 0.0)).rgb)
                     + luma(sampleTex(t + vec2(0.0, e.y)).rgb) + luma(sampleTex(t - vec2(0.0, e.y)).rgb));
    nb = (nb * brightness - 0.5) * contrast + 0.5;
    // the copy is made of the picture as the looks before this one left it: light from glow, the
    // rays and the rim lamp burns out to paper white (they were lost when the copy read only the source)
    float y = luma(col) + (l - nb) * 1.5;
    float tick = floor(time * 12.0) * 5.17;               // the grain is redrawn 12 times a second
    float fine = hash(scr + tick) - 0.5, clump = hash(floor(scr / max(2.0, floor(2.0 * k720 + 0.5))) + tick + 41.0) - 0.5;
    y += (fine * 0.7 + clump * 0.3) * mix(0.03, 0.5, photocopy * photocopy);   // little grain in the lower half, then it takes over
    float w = mix(0.32, 0.06, photocopy);                  // half-width of the curve: narrower is harder
    float paper = smoothstep(0.45 - w, 0.45 + w, y);
    vec3 print = mix(vec3(0.02, 0.016, 0.014), vec3(0.95, 0.92, 0.89), paper);
    print += fine * 0.12 * (1.0 - 0.6 * paper);            // toner dust, stronger in the blacks
    col = mix(col, print, smoothstep(0.0, 0.12, photocopy));
  }
  if (hatch > 0.0) {
    // Pen on paper: four sets of diagonal lines, two each way, the second of each pair between the
    // lines of the first. Light places get none, then one set after the other comes in as it darkens.
    float sp = mix(5.0, 14.0, hatch) * k720, y = luma(col), aa = 1.2 / sp;
    float u1 = (scr.x + scr.y) / sp, u2 = (scr.x - scr.y) / sp;
    vec4 a = abs(fract(vec4(u1, u2, u1 + 0.5, u2 + 0.5)) - 0.5);
    vec4 on = 1.0 - smoothstep(vec4(0.13), vec4(0.13 + aa), a);
    vec4 need = smoothstep(vec4(0.82, 0.6, 0.4, 0.22) + 0.05, vec4(0.82, 0.6, 0.4, 0.22) - 0.05, vec4(y));
    float ink = max(max(on.x * need.x, on.y * need.y), max(on.z * need.z, on.w * need.w));
    col = mix(col, mix(vec3(0.95, 0.93, 0.88), vec3(0.08, 0.07, 0.1), ink), smoothstep(0.0, 0.15, hatch));
  }
  if (edges > 0) {                  // brightness gradient over a 3-pixel cross
    vec2 e = 1.5 / outSize * s;
    vec2 g = vec2(luma(sampleTex(t + vec2(e.x, 0.0)).rgb) - luma(sampleTex(t - vec2(e.x, 0.0)).rgb),
                  luma(sampleTex(t + vec2(0.0, e.y)).rgb) - luma(sampleTex(t - vec2(0.0, e.y)).rgb));
    float line = clamp(length(g) * 5.0 * contrast * brightness, 0.0, 1.0);
    if (edges == 1) col = vec3(line);
    else if (edges == 2) col = mix(col, vec3(1.0), line);
    else col = line * 1.6 * mix(vec3(0.62, 0.2, 1.0), vec3(0.1, 0.95, 1.0), 0.5 + 0.5 * sin(atan(g.y, g.x) * 2.0));
  }
  if (palette > 0) col = paletteMap(luma(col));
  if (hue != 0.0) col = hueRotate(col, hue);
  if (posterize >= 2.0) col = floor(col * posterize + 0.5) / max(posterize, 1.0);
  if (threshold > 0.0) col = vec3(step(threshold, luma(col)));
  if (colorCast > 0.0) {                 // a coloured gel over the picture; the slider walks the colour round the wheel
    vec3 gel = clamp(abs(fract(colorCast + vec3(0.0, 2.0, 1.0) / 3.0) * 6.0 - 3.0) - 1.0, 0.0, 1.0) * 0.85 + 0.15;
    col = mix(col, gel * (0.04 + 1.25 * luma(col)), 0.7 * smoothstep(0.0, 0.04, colorCast));
  }
  col = clamp(col, 0.0, 1.0);
  if (lumalines > 0.0) col = lineMask * mix(col, col / max(max(col.r, max(col.g, col.b)), 0.02), 0.6);
  if (scanMod > 0.0) {              // one line per row, as thick as the picture is bright
    float n = mix(160.0, 30.0, scanMod), w = pow(luma(col), 0.7) * 0.5;
    float e = abs(fract(vUv.y * n) - 0.5), aa = n / outSize.y;
    col = col / max(luma(col), 0.05) * 0.8 * smoothstep(w + aa, w - aa, e);
    col = min(col, vec3(1.0));
  }
  if (interference > 0.0) {         // lines and rainbow fringes whose phase rides on the brightness
    float ph = vUv.y * 180.0 + luma(col) * 14.0 + sin(vUv.y * 23.0 + time * 3.0) * 3.0 + time * 7.0;
    float ln = 0.5 + 0.5 * sin(ph);
    vec3 rb = 0.5 + 0.5 * cos(ph * 0.21 + vec3(0.0, 2.1, 4.2));
    col = mix(col, col * (0.35 + 0.9 * ln) + rb * ln * 0.45 * (0.3 + luma(col)), interference);
  }
  float v = max(col.r, max(col.g, col.b));          // dot size comes from the brightness before the dither
  if (dither > 0.0) {               // ordered dither down to eight colours
    ivec2 ci = ivec2(ditI) & 3;
    col = step(vec3((BAYER[ci.y * 4 + ci.x] + 0.5) / 16.0), col);
  }
  if (halftone > 0.0) {             // dots that grow with brightness, in the picture's own hue (or the dither's colours)
    float aa = 1.0 / dotPx;
    if (dither <= 0.0) col = mix(col, col / max(v, 0.02), smoothstep(0.05, 0.3, v));
    col *= smoothstep(aa, -aa, length(dotF) - sqrt(v) * 0.72);
  }
  if (ledWall > 0.0) {              // glowing blocks with dark seams
    float m = smoothstep(0.5, 0.36, max(abs(ledF.x), abs(ledF.y)));
    col *= mix(0.06, 1.25, m);
  }
  if (ascii > 0.0) {                // the glyph is picked by brightness and drawn in the picture's hue
    ivec2 g = ivec2(floor(chrF * vec2(6.0, 6.5) - vec2(0.5, 0.75)));
    int on = (g.x >= 0 && g.x < 5 && g.y >= 0 && g.y < 5) ? (GLYPHS[int(clamp(v * 10.0, 0.0, 9.0))] >> ((4 - g.y) * 5 + g.x)) & 1 : 0;
    col = mix(col, col / max(v, 0.02), smoothstep(0.05, 0.3, v)) * float(on);
  }
  if (grain > 0.0) col += (hash(scr + floor(time * 24.0) * 7.31) - 0.5) * 0.6 * grain;
  col = mix(col, 1.0 - col, invert);
  if (crossTint > 0.0) {            // the other deck's colour at this deck's brightness
    float lo = luma(oth.rgb);
    col = mix(col, clamp(oth.rgb / max(lo, 0.04) * luma(col), 0.0, 1.0), crossTint * oth.a);
  }
  float keep = 1.0;
  if (crossKey != 0.0) {            // cut to the other deck's shape: the further the slider, the brighter (or darker) the other has to be for this one to show
    float lo = luma(oth.rgb) * oth.a, level = abs(crossKey) * 0.9;
    keep = smoothstep(level - 0.1, level + 0.1, crossKey > 0.0 ? lo : 1.0 - lo);
  }
  o = vec4(clamp(col, 0.0, 1.0), keep);
}`;

// Transition mosh: a deck's picture stops being renewed and is carried along by the OTHER deck's
// movement, the way a video file with its clean frames cut out shows the old picture performing
// the new footage's motion. A browser gives no way into the decoder for the real motion vectors,
// so the movement is estimated from the other deck's last two pictures, coarsely, a cell at a
// time: where brightness changed on a slope, the picture slid along that slope by change over
// steepness. That is crude (it knows only movement across an edge, and only small steps), and
// its mistakes, piling up frame after frame in square blocks, are what the effect looks like.
// Two more of the same family: melt, where the movement is the deck's own (crossMoshBy 'self'), and
// bloom, where the map of movement is no longer measured anew, so the last movement is applied
// over and over and the picture pours one way (crossMoshBloom).
const MOSH_REACH = '0.05';          // the furthest a block is moved in one frame, as a share of the picture
const FLOW_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D now, before;      // the other deck's finished picture, the latest and the one before it
uniform vec2 cells;                 // the size of the map being drawn: one texel is one cell
float lum(sampler2D s, vec2 t) { vec4 c = textureLod(s, t, 0.0); return dot(c.rgb, vec3(0.299, 0.587, 0.114)) * c.a; }
void main() {
  vec2 d = 1.0 / cells;
  // brightness at the middle of the cell and at four places round it, now and before
  float n0 = lum(now, vUv), nR = lum(now, vUv + vec2(d.x, 0.0)), nL = lum(now, vUv - vec2(d.x, 0.0)), nU = lum(now, vUv + vec2(0.0, d.y)), nD = lum(now, vUv - vec2(0.0, d.y));
  float b0 = lum(before, vUv), bR = lum(before, vUv + vec2(d.x, 0.0)), bL = lum(before, vUv - vec2(d.x, 0.0)), bU = lum(before, vUv + vec2(0.0, d.y)), bD = lum(before, vUv - vec2(0.0, d.y));
  float change = ((n0 + nR + nL + nU + nD) - (b0 + bR + bL + bU + bD)) / 5.0;
  vec2 slope = 0.25 * vec2((nR - nL) + (bR - bL), (nU - nD) + (bU - bD)) / d;          // brightness per picture width / height
  vec2 v = clamp(-change * slope / (dot(slope, slope) + 4.0), -${MOSH_REACH}, ${MOSH_REACH});   // the 4 keeps flat areas, where nothing can be told, still
  o = vec4((v / ${MOSH_REACH} * 127.0 + 128.0) / 255.0, 0.0, 1.0);          // as bytes round 128: no movement is then stored exactly, and a still picture stays still
}`;
const MOSH_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D held, fresh, flow;   // the picture being carried; this deck as it would be drawn now; FLOW_FRAG's map
uniform vec2 blocks;                   // how many blocks the picture is moved in
uniform float leak;                    // the share of the fresh picture let through each frame: 1 starts anew, 0 never renews
uniform float push;
void main() {
  vec2 cell = (floor(vUv * blocks) + 0.5) / blocks;                                  // every pixel of a block moves alike
  vec2 v = (textureLod(flow, cell, 0.0).rg * 255.0 - 128.0) / 127.0 * ${MOSH_REACH} * push;
  o = mix(textureLod(held, clamp(vUv - v, 0.0, 1.0), 0.0), textureLod(fresh, vUv, 0.0), leak);
}`;

// The deck shader is compiled in variants. Direct3D evaluates much of a look's code even while its
// slider rests at zero, so a deck with nothing on paid for all of them. A variant declares the looks
// that are in use as uniforms and the others as constants at rest, which lets the compiler drop
// their code. The renderer keeps one variant per set of looks in use and compiles a new set in the
// background, drawing with the shader that has every look until it is ready.
const DECK_LOOKS = {
  float: ['rotate', 'hue', 'invert', 'pixelate', 'rgbShift', 'posterize', 'threshold', 'blur', 'halftone', 'dither', 'ledWall', 'ripple',
    'spiral', 'glitch', 'ascii', 'riso', 'warp', 'stretchGrid', 'interference', 'grain', 'fisheye', 'radialBlur', 'stretch', 'lumalines',
    'scanMod', 'photocopy', 'glow', 'rays', 'glass', 'rim', 'colorCast', 'relief', 'drift', 'bump', 'hatch', 'tiles', 'lens', 'displace', 'crossPush', 'crossKey', 'crossTint'],
  int: ['mirror', 'kaleido', 'palette', 'edges'],
};
const LOOK_NAMES = [...DECK_LOOKS.float, ...DECK_LOOKS.int];
// inUse: a Set of look names, or null for the full shader
function deckFrag(inUse) {
  const decl = (type, zero) => DECK_LOOKS[type].map((n) => (!inUse || inUse.has(n) ? `uniform ${type} ${n};` : `const ${type} ${n} = ${zero};`)).join('\n');
  return DECK_FRAG.replace('/*LOOKS*/', decl('float', '0.0') + '\n' + decl('int', '0'));
}
// The looks a deck's params have off rest, as a key: "blur,hue,kaleido"
function lookKey(params) {
  let key = '';
  for (const n of LOOK_NAMES) {
    const v = params[n] || 0;
    if (n === 'posterize' || n === 'kaleido' ? v >= 2 : v !== 0) key += (key ? ',' : '') + n;
  }
  return key;
}

const MIX_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D texA, texB, prev;
uniform float wA, wB, feedback, fbZoom, fbRotate, fbHue;
uniform float fbKey;        // luma key level: the mix stays in front where it is brighter, the trail covers it where darker
uniform float fbTilt;       // the loop's camera turned sideways: one side of the trail recedes
uniform float fbBlur;       // softening inside the loop, in output pixels (x3); it compounds every pass
uniform vec2 fbCentre;      // the vanishing point, as an offset from the middle of the picture
uniform int blend;
uniform vec2 outSize;

vec4 prevAt(vec2 t) {
  return (t.x < 0.0 || t.x > 1.0 || t.y < 0.0 || t.y > 1.0) ? vec4(0.0) : texture(prev, t);
}

vec3 blendFn(vec3 a, vec3 b) {
  if (blend == 1) return 1.0 - (1.0 - a) * (1.0 - b);
  if (blend == 2) return a * b;
  if (blend == 3) return abs(a - b);
  if (blend == 4) return max(a, b);
  if (blend == 5) return min(a, b);
  if (blend == 6) return mix(2.0 * a * b, 1.0 - 2.0 * (1.0 - a) * (1.0 - b), step(0.5, a));
  if (blend == 7) return mix(2.0 * a * b, 1.0 - 2.0 * (1.0 - a) * (1.0 - b), step(0.5, b));
  if (blend == 8) return a + b - 2.0 * a * b;
  if (blend == 9) return min(a + b, 1.0);
  return b;
}
vec3 hueRotate(vec3 c, float a) {
  const mat3 toYIQ = mat3(0.299, 0.596, 0.211, 0.587, -0.274, -0.523, 0.114, -0.322, 0.312);
  const mat3 toRGB = mat3(1.0, 1.0, 1.0, 0.956, -0.272, -1.106, 0.621, -0.647, 1.703);
  vec3 yiq = toYIQ * c; float s = sin(a), co = cos(a);
  yiq.yz = mat2(co, -s, s, co) * yiq.yz; return toRGB * yiq;
}

void main() {
  vec4 a = texture(texA, vUv); a.a *= wA;
  vec4 b = texture(texB, vUv); b.a *= wB;
  vec3 col = a.rgb * a.a * (1.0 - b.a) + mix(b.rgb, blendFn(a.rgb, b.rgb), a.a) * b.a;   // premultiplied
  float al = a.a + b.a * (1.0 - a.a);

  if (feedback > 0.0) {
    float ca = outSize.x / outSize.y;
    vec2 centre = vec2(0.5) + fbCentre;
    vec2 d = (vUv - centre) * vec2(ca, 1.0);
    d /= max(0.05, 1.0 + fbTilt * d.x);
    float s = sin(fbRotate), c = cos(fbRotate);
    d = mat2(c, -s, s, c) * d / fbZoom;
    vec2 fuv = d / vec2(ca, 1.0) + centre;
    vec4 p = prevAt(fuv);
    if (fbBlur > 0.0) {
      vec2 r = fbBlur * 3.0 / outSize;
      p = (p * 2.0 + prevAt(fuv + r) + prevAt(fuv - r) + prevAt(fuv + vec2(r.x, -r.y)) + prevAt(fuv + vec2(-r.x, r.y))) / 6.0;
    }
    p *= feedback;
    if (fbHue != 0.0 && p.a > 0.0) p.rgb = clamp(hueRotate(p.rgb / p.a, fbHue), 0.0, 1.0) * p.a;
    vec3 lit = max(col, p.rgb); float litA = max(al, p.a);        // the trail shows where it is brighter
    if (fbKey > 0.0) {
      // keyed: below the key level the trail lies over the mix instead, so a bright
      // subject stays solid in front of a tunnel of its own copies
      float k = smoothstep(fbKey - 0.06, fbKey + 0.06, dot(col, vec3(0.299, 0.587, 0.114)));
      col = mix(p.rgb + col * (1.0 - p.a), lit, k);
      al = mix(p.a + al * (1.0 - p.a), litA, k);
    } else { col = lit; al = litA; }
  }
  o = vec4(col, al);
}`;

// The TV set's screen: every pixel is scanned from wherever in the signal the set's
// beam was when it drew that spot (tv.js simulates where), then ghost, weak-signal
// gain, hum and snow are added and the colour is decoded against the row's colour
// reference. Ported from NTSCRT's glitch.wgsl (MIT, (c) 2026 Finn McKenty; notice in
// tv.js). Times are µs along a 63.556 µs scan line.
const TV_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 vUv; out vec4 o;
uniform sampler2D tex;      // the mixed picture, premultiplied
uniform sampler2D rows;     // per picture row: (u0, signal line, hum IRE, -) and (ref cos, ref sin, colour gain, -)
uniform int activeLines, vbiLines, totalLines, preEqEnd, vsyncEnd, postEqEnd;
uniform uint ccBits, fieldIndex;
uniform float ghostLevel, ghostDelay, ghostCos, ghostSin, tvBright, pictureGain, noiseIRE;

const float LINE = ${TIMING.LINE};
const float SYNC_END = ${TIMING.SYNC};
const float ACT_S = ${TIMING.ACTIVE_START};
const float ACT_L = ${TIMING.ACTIVE_LENGTH};
const float EQ_PULSE = ${TIMING.EQUALIZING_PULSE};
const float BROAD = ${TIMING.BROAD_PULSE};
const uint SEED = 0x9E3779B9u;

vec3 rgb2yiq(vec3 c) {
  return vec3(dot(c, vec3(0.299, 0.587, 0.114)), dot(c, vec3(0.596, -0.274, -0.322)), dot(c, vec3(0.211, -0.523, 0.312)));
}
vec3 yiq2rgb(vec3 y) {
  return vec3(y.x + 0.9561706854 * y.y + 0.6214325663 * y.z,
              y.x - 0.2726886023 * y.y - 0.6468132370 * y.z,
              y.x - 1.1037440822 * y.y + 1.7006230947 * y.z);
}
float ire2y(float ire) { return (ire - 7.5) / 92.5; }

uint hash4(uint a, uint b, uint c, uint d) {
  uint h = a * 0x8DA6B343u ^ b * 0xD8163841u ^ c * 0xCB1AB31Fu ^ d * 0x165667B1u;
  h ^= h >> 15u; h *= 0x2C1B3C6Du; h ^= h >> 12u; h *= 0x297A2D39u; h ^= h >> 15u;
  return h;
}
float uni(uint a, uint b, uint c, uint d) { return (float(hash4(a, b, c, d) >> 8u) + 0.5) * (1.0 / 16777216.0); }
float gauss(uint a, uint b, uint c, uint d) {
  return sqrt(-2.0 * log(uni(a, b, c, d))) * cos(6.2831853 * uni(a ^ 0x5bd1e995u, b, c, d + 7u));
}

// where in the signal a moment of a TV line falls
void locate(inout int line, inout float u) {
  if (u < 0.0) { u += LINE; line -= 1; }
  else if (u >= LINE) { u -= LINE; line += 1; if (u >= LINE) { u -= LINE; line += 1; } }
  line -= totalLines * int(floor(float(line) / float(totalLines)));
}

// line 21: 7 cycles of clock run-in at 503.5 kHz, then 19 bits of caption data
float captionIRE(float u) {
  float t = u - 10.5, period = 1.986;
  if (t < 0.0) return 0.0;
  if (t < 7.0 * period) return 25.0 - 25.0 * cos(6.2831853 * t / period);
  float b = (t - 7.0 * period) / period;
  int k = int(floor(b));
  if (k < 0 || k >= 19) return 0.0;
  float on = float((ccBits >> uint(k)) & 1u);
  float prev = k > 0 ? float((ccBits >> uint(k - 1)) & 1u) : 0.0;
  return 50.0 * mix(prev, on, smoothstep(0.0, 0.25, b - float(k)));
}

// What the signal carries at (line, u): Y'IQ on the decoder's scale, and the picture's
// alpha (blanking and sync are opaque). fy is how far down its row the pixel sits, so
// the picture keeps its own vertical resolution inside each of the set's lines.
vec4 signalAt(int line, float u, float fy) {
  float halfLine = LINE * 0.5, ire = 0.0;
  if (line < vbiLines) {
    if (line < preEqEnd || (line >= vsyncEnd && line < postEqEnd)) {
      if (u < EQ_PULSE || (u >= halfLine && u < halfLine + EQ_PULSE)) ire = -40.0;
    } else if (line < vsyncEnd) {
      if (u < BROAD || (u >= halfLine && u < halfLine + BROAD)) ire = -40.0;
    } else {
      if (u < SYNC_END) ire = -40.0;
      else if (line == vbiLines - 1 && u >= ACT_S && u < ACT_S + ACT_L) ire = captionIRE(u);
    }
    return vec4(ire2y(ire), 0.0, 0.0, 1.0);
  }
  if (u < SYNC_END) return vec4(ire2y(-40.0), 0.0, 0.0, 1.0);
  if (u < ACT_S || u >= ACT_S + ACT_L) return vec4(ire2y(0.0), 0.0, 0.0, 1.0);
  vec4 c = texture(tex, vec2((u - ACT_S) / ACT_L, 1.0 - (float(line - vbiLines) + fy) / float(activeLines)));
  return vec4(rgb2yiq(c.rgb), c.a);
}

void main() {
  float yTop = (1.0 - vUv.y) * float(activeLines);
  int ry = clamp(int(floor(yTop)), 0, activeLines - 1);
  float fy = yTop - float(ry);
  vec4 rw = texelFetch(rows, ivec2(0, ry), 0);
  vec3 rc = texelFetch(rows, ivec2(1, ry), 0).xyz;

  int line = int(rw.y);
  float u = rw.x + ACT_S + vUv.x * ACT_L;
  locate(line, u);
  vec4 s = signalAt(line, u, fy);
  vec3 yiq = s.xyz;

  // multipath: the same signal again, later, possibly inverted
  if (ghostLevel != 0.0) {
    float ug = u - ghostDelay; int gl = line;
    if (ug < 0.0) { ug += LINE; gl = gl > 0 ? gl - 1 : totalLines - 1; }
    vec3 g = signalAt(gl, ug, fy).xyz;
    yiq.x += ghostLevel * (g.x - ire2y(0.0));
    yiq.yz += ghostLevel * vec2(g.y * ghostCos - g.z * ghostSin, g.y * ghostSin + g.z * ghostCos);
  }

  // AGC running out of gain: everything shrinks toward blanking
  if (pictureGain != 1.0) {
    yiq.x = ire2y((7.5 + 92.5 * yiq.x) * pictureGain);
    yiq.yz *= pictureGain;
  }

  yiq.x += rw.z / 92.5;      // hum

  // Snow with the decoder's spectrum, on a 640x480 grid whatever the render size. The
  // chroma noise is band-limited: a run of uniform draws stands in for NTSCRT's run of
  // Gaussian ones (same variance, a third of the work).
  if (noiseIRE > 0.0) {
    float n = noiseIRE / 92.5;
    uint nx = uint(vUv.x * 640.0), ny = uint((1.0 - vUv.y) * 480.0) * 3u;
    yiq.x += gauss(SEED, fieldIndex, nx, ny) * n;
    float ni = 0.0, nq = 0.0;
    for (uint k = 0u; k < 5u; k++) ni += uni(SEED ^ 0x1234u, fieldIndex, nx + k, ny + 1u);
    for (uint k = 0u; k < 10u; k++) nq += uni(SEED ^ 0x4321u, fieldIndex, nx + k, ny + 2u);
    yiq.y += (ni - 2.5) * 1.5492 * n * 0.35;
    yiq.z += (nq - 5.0) * 1.0954 * n * 0.25;
  }

  // decode chroma against the row's reference
  yiq.yz = vec2(yiq.y * rc.x - yiq.z * rc.y, yiq.y * rc.y + yiq.z * rc.x) * rc.z;

  // brightness lowers the tube's cutoff: blanking and sync become visible
  if (tvBright > 0.0) {
    float cutoff = 7.5 - 47.5 * tvBright;
    yiq.x = (7.5 + 92.5 * yiq.x - cutoff) / (100.0 - cutoff);
    yiq.yz *= 92.5 / (100.0 - cutoff);
  }

  vec3 rgb = clamp(yiq2rgb(yiq), 0.0, 1.0);
  o = vec4(rgb, max(s.a, max(rgb.r, max(rgb.g, rgb.b))));     // stays premultiplied over a transparent picture
}`;

const OUT_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D tex;
uniform float gain, premultiply;
uniform float crt, crtCurve;     // the picture tube: scanlines, phosphor stripes and vignette; bulge of the glass
uniform float crtConv;           // convergence error: red and blue land apart, more towards the edges
uniform int crtType;             // 0 stripes (aperture grille), 1 slot mask, 2 dot mask, 3 green, 4 amber, 5 white one-colour tube
uniform vec2 paneSize;           // canvas pixels
void main() {
  vec2 uv = vUv;
  float inside = 1.0;
  if (crtCurve > 0.0) {
    // bulging glass: the edges' middles stay put, the corners pull in; black outside
    vec2 d = uv * 2.0 - 1.0;
    d *= 1.0 + crtCurve * 0.18 * d.yx * d.yx;
    uv = d * 0.5 + 0.5;
    vec2 px = (1.0 - abs(d)) * paneSize * 0.5;
    inside = clamp(min(px.x, px.y), 0.0, 1.0);
  }
  vec4 c = texture(tex, uv);
  if (crtConv > 0.0) {
    // the three beams miss each other: red slides one way and blue the other, nothing in the middle of the screen
    vec2 dc = uv * 2.0 - 1.0;
    vec2 off = dc * (0.2 + dot(dc, dc)) * crtConv * 0.006 + vec2(crtConv * 1.5 / paneSize.x, 0.0);
    c.r = texture(tex, uv + off).r; c.b = texture(tex, uv - off).b;
  }
  if (premultiply > 0.5) c.rgb *= c.a;
  if (crt > 0.0 && crtType >= 3) {
    // a one-colour tube, as on a terminal or a portable set: brightness only, in the phosphor's colour
    vec3 tint = crtType == 3 ? vec3(0.22, 1.0, 0.32) : crtType == 4 ? vec3(1.0, 0.68, 0.16) : vec3(0.86, 0.93, 1.0);
    float y = dot(c.rgb, vec3(0.299, 0.587, 0.114));
    c.rgb = mix(c.rgb, tint * y * (crtType == 5 ? 1.05 : 1.25), smoothstep(0.0, 0.3, crt));
  }
  if (crt > 0.0) {
    // 240 scanlines, drawn at the canvas's own pixels; they fade out where a line
    // would get fewer than about 3 pixels (the small preview) instead of turning to moire
    float a = crt * 0.7 * smoothstep(1.5, 3.0, paneSize.y / 240.0);
    float w = 0.5 - 0.5 * cos(6.2831853 * uv.y * 240.0);
    c.rgb *= (1.0 - a * (1.0 - w)) * (1.0 + 0.5 * a);
    // aperture grille: one phosphor stripe per canvas pixel
    float b = crt * 0.3;
    vec3 mask = vec3(1.0 - b);
    if (crtType == 0) {
      int m = int(gl_FragCoord.x) % 3;
      if (m == 0) mask.r = 1.0; else if (m == 1) mask.g = 1.0; else mask.b = 1.0;
    } else if (crtType == 1) {
      // slot mask: the same stripes cut into short slots, every other triad half a slot lower, a dark bar between them
      int px = int(gl_FragCoord.x), m = px % 3, row = (int(gl_FragCoord.y) + ((px / 3) % 2) * 2) % 4;
      if (m == 0) mask.r = 1.0; else if (m == 1) mask.g = 1.0; else mask.b = 1.0;
      if (row == 0) mask *= 1.0 - 1.6 * b;
    } else if (crtType == 2) {
      // dot mask: round phosphor dots two pixels wide, rows staggered by half a triad; softer and darker between the dots
      vec2 q = gl_FragCoord.xy;
      q.x += mod(floor(q.y / 3.0), 2.0) * 3.0;
      int m = int(mod(floor(q.x / 2.0), 3.0));
      float spot = 1.0 - smoothstep(0.25, 0.62, length(vec2(fract(q.x / 2.0), fract(q.y / 3.0)) - 0.5));
      vec3 lit = m == 0 ? vec3(1.0, 0.0, 0.0) : m == 1 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0);
      mask = vec3(1.0 - 1.5 * b) + lit * spot * 1.9 * b + spot * 0.4 * b;
    } else mask = vec3(1.0);                  // one-colour tubes have no mask
    c.rgb *= mask * (1.0 + (crtType >= 3 ? 0.0 : 0.6) * b);
    vec2 v = uv * 2.0 - 1.0;
    c.rgb *= 1.0 - crt * 0.1 * dot(v, v);
    c.rgb = min(c.rgb, vec3(c.a));
  }
  if (crtCurve > 0.0) c = mix(vec4(0.0, 0.0, 0.0, 1.0), c, inside);
  o = c * gain;
}`;

// The camera: an early CCD video camera's column smear, written from measurements of 1990s
// night footage. A sensor of that time leaks
// charge down the whole column a strong light sits in, so every light draws a faint line from
// the top of the picture to the bottom. Three passes: what is bright enough to leak, in an eighth of the
// size (each tap thresholded before it is averaged, or small lights would vanish); that added
// up down each column into one row; and the picture with the row laid over it, each colour then
// clipping on its own, so a blue light goes blue, cyan, white.
const CAM_BRIGHT_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D tex;      // the mixed picture, premultiplied
uniform vec2 texel;         // one pixel of it
uniform float smear;        // the slider: the further up, the less bright a thing has to be to leak (film clips seldom reach white)
void main() {
  float level = 0.85 - 0.35 * smear;
  vec3 sum = vec3(0.0);
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    vec3 c = texture(tex, vUv + (vec2(float(i), float(j)) - 1.5) * 2.0 * texel).rgb;
    float over = clamp((max(c.r, max(c.g, c.b)) - level) / 0.2, 0.0, 1.0);
    sum += c * over * over;
  }
  o = vec4(sum / 16.0, 1.0);
}`;
const CAM_COLUMN_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D tex;      // CAM_BRIGHT_FRAG's picture
void main() {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < 64; i++) sum += texture(tex, vec2(vUv.x, (float(i) + 0.5) / 64.0)).rgb;
  o = vec4(sqrt(sum / 64.0), 1.0);      // root: a small light is a small number, and the target has 8 bits
}`;
const CAM_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D tex, cols;      // the mixed picture; CAM_COLUMN_FRAG's row
uniform float smear;
void main() {
  vec4 c = texture(tex, vUv);
  vec3 leak = texture(cols, vec2(vUv.x, 0.5)).rgb;
  leak *= leak;
  float y = dot(leak, vec3(0.299, 0.587, 0.114));
  // strong for a single light, levelling off where much of the column is bright: a bright picture keeps its shape
  vec3 rgb = c.rgb + mix(leak, vec3(y), 0.5) * (2.0 * smear / (1.0 + 8.0 * y));
  vec3 e = max(rgb - 0.8, 0.0);
  rgb = min(rgb, 0.8) + 0.2 * (1.0 - exp(-e * 12.0));
  o = vec4(rgb, max(c.a, max(rgb.r, max(rgb.g, rgb.b))));
}`;

// A worn VHS tape, drawn rather than simulated (NTSCRT's VCR stage records and plays
// a real FM signal, which is far too heavy for live use): soft luma, colour smeared,
// late and a line low, tape noise, line jitter, dropouts, the head-switching lines
// hooked sideways at the bottom, and with "track" a band of mistracking noise that
// drifts up the picture. Works on a 640x240 tape raster whatever the render size.
const VHS_FRAG = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv; out vec4 o;
uniform sampler2D tex;      // the mixed picture, premultiplied
uniform float vhs, track, time;
uniform float detail;       // the camera's detail circuit: a bright rim beside dark edges; works without the tape too
uniform uint field;

const float LINES = 240.0;
const vec3 TO_Y = vec3(0.299, 0.587, 0.114), TO_I = vec3(0.596, -0.274, -0.322), TO_Q = vec3(0.211, -0.523, 0.312);

uint hash3(uint a, uint b, uint c) {
  uint h = a * 0x8DA6B343u ^ b * 0xD8163841u ^ c * 0xCB1AB31Fu;
  h ^= h >> 15u; h *= 0x2C1B3C6Du; h ^= h >> 12u; h *= 0x297A2D39u; h ^= h >> 15u;
  return h;
}
float rnd(uint a, uint b, uint c) { return float(hash3(a, b, c) >> 8u) * (1.0 / 16777216.0); }
vec4 pic(vec2 t) { return (t.x < 0.0 || t.x > 1.0) ? vec4(0.0) : texture(tex, t); }

void main() {
  float yTop = 1.0 - vUv.y;
  uint line = uint(yTop * LINES);
  vec2 px = vec2(1.0 / 640.0, 1.0 / LINES);

  // mistracking: a band that drifts up the picture, wider the further off the heads are
  float band = 0.0;
  if (track > 0.0) {
    float dist = abs(yTop - fract(0.9 - time * 0.04));
    dist = min(dist, 1.0 - dist);
    band = track * (1.0 - smoothstep(0.0, 0.03 + 0.10 * track, dist));
  }

  // time base: every line a little off, the band's lines a lot, and the last six
  // lines, read after the heads switch, hooked sideways
  float jit = rnd(line, field, 1u) - 0.5;
  float sw = float(line) >= LINES - 6.0 ? vhs : 0.0;
  float shift = vhs * (0.0012 * jit + 0.0008 * sin(yTop * 9.0 + time * 2.3))
              + band * 0.06 * (rnd(line, field, 2u) - 0.3)
              + sw * (0.035 + 0.02 * jit);
  vec2 uv = vec2(vUv.x - shift, vUv.y);

  // luma a little soft; chroma far softer, late and a line low
  vec4 c0 = pic(uv);
  vec2 lw = vec2(vhs * 1.5 * px.x, 0.0);
  float Y = dot((c0.rgb * 2.0 + pic(uv - lw).rgb + pic(uv + lw).rgb) * 0.25, TO_Y);
  // Detail: measured on 1990s camera footage, the rim is a third of the step and about 1.2 % of
  // the width wide, with a faint echo further in; its dark side is weaker.
  if (detail > 0.0) {
    vec2 dw = vec2(0.006, 0.0);
    float n1 = (dot(pic(uv - dw).rgb, TO_Y) + dot(pic(uv + dw).rgb, TO_Y)) * 0.5;
    float n2 = (dot(pic(uv - dw * 2.0).rgb, TO_Y) + dot(pic(uv + dw * 2.0).rgb, TO_Y)) * 0.5;
    float edge = detail * (0.9 * (Y - n1) + 0.3 * (n2 - n1));
    Y = max(Y + (edge < 0.0 ? edge * 0.6 : edge), 0.0);
  }
  vec2 iq = vec2(0.0);
  for (int i = 0; i < 5; i++) {
    vec3 s = pic(uv + vec2((float(i) - 3.0) * vhs * 5.0 * px.x, vhs * px.y)).rgb;
    iq += vec2(dot(s, TO_I), dot(s, TO_Q));
  }
  iq *= 0.2;

  // tape noise: fine in the luma, in coarse streaks in the colour
  uint nx = uint(vUv.x * 640.0), row = line * 7u;
  Y += (rnd(nx, row + 3u, field) + rnd(nx + 1u, row + 3u, field) - 1.0) * (0.05 * vhs + 0.5 * band);
  uint cx = uint(vUv.x * 40.0);
  iq += (vec2(rnd(cx, row + 4u, field), rnd(cx, row + 5u, field)) - 0.5) * 0.06 * vhs;
  iq *= (1.0 - 0.15 * vhs) * (1.0 - band);

  // dropouts: white dashes, rare on the tape, thick in the band and on the switching lines
  if (rnd(line, field, 9u) < 0.004 * vhs + 0.5 * band + 0.3 * sw) {
    float t = (vUv.x - rnd(line, field, 10u)) / (0.03 + 0.25 * rnd(line, field, 11u));
    if (t > 0.0 && t < 1.0) Y = mix(Y, 1.0, (1.0 - t) * 0.8);
  }

  Y = Y * (1.0 - 0.06 * vhs) + 0.03 * vhs;          // milky blacks
  vec3 rgb = clamp(vec3(Y + 0.9561706854 * iq.x + 0.6214325663 * iq.y,
                        Y - 0.2726886023 * iq.x - 0.6468132370 * iq.y,
                        Y - 1.1037440822 * iq.x + 1.7006230947 * iq.y), 0.0, 1.0);
  o = vec4(rgb, max(c0.a, max(rgb.r, max(rgb.g, rgb.b))));
}`;

// Crossfader curve. With the normal blend, B simply sits on top of A, so a
// linear fade is what you expect: 50 % shows half of each. With the other
// blends both decks contribute all the way through, so both are at full
// strength in the middle and only the outer halves fade.
// Is the strobe letting the picture through right now? By the beat when a tempo is set and the
// strobe is tied to it: lit for the first half of every blink, and a blink starts on a beat.
// Otherwise at the strobe slider's own rate (time: seconds on the page's clock).
export function strobeLit(master, time) {
  const per = master.strobeBeat || 0;
  if (per > 0 && master.bpm > 0) return (beatsNow(master) / per % 1 + 1) % 1 < 0.5;
  const s = master.strobe || 0;
  return s > 0 ? (time * s) % 1 < 0.5 : true;
}
// beats since the tapped one, whole and fraction
export const beatsNow = (master, at = Date.now()) => (at - (master.beatAt || 0)) / 60000 * (master.bpm || 120);
export function crossfadeWeights(x, blend) {
  x = Math.min(1, Math.max(0, x || 0));
  if (!blend || blend === 'normal') return [1 - x, x];
  return [Math.min(1, 2 * (1 - x)), Math.min(1, 2 * x)];
}

// How much a picture turned by `deg` has to grow so the screen never sees past its edge.
// ca: screen aspect, ta: picture aspect (after cropping), cover: the deck's fit.
// A picture fitted "contain" keeps its bars upright and loses them over the first 15 degrees of turn.
export function rotateFill(deg, ca, ta, cover) {
  if (!deg || !(ca > 0) || !(ta > 0)) return 1;
  const a = deg * Math.PI / 180, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
  const wide = ta > ca;
  const w = wide === cover ? ta : ca, h = wide === cover ? 1 : ca / ta;      // the picture's size, the screen being ca x 1
  const k = Math.max((ca * c + s) / w, (ca * s + c) / h);
  const k0 = Math.max(ca / w, 1 / h);                                        // above 1 only when fitted "contain"
  const e = Math.min(1, s / 0.26), ease = e * e * (3 - 2 * e);
  return k * (1 / k0 + (1 - 1 / k0) * ease);
}

export const BLEND_INDEX = {
  normal: 0, screen: 1, multiply: 2, difference: 3, lighten: 4, darken: 5,
  overlay: 6, 'hard-light': 7, exclusion: 8, add: 9,
};

export function createRenderer(canvas) {
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: true });
  if (!gl) return null;

  function compile(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    return sh;
  }
  function program(frag) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, frag));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return { p, u: uniformsOf(p) };
  }
  function uniformsOf(p) {
    const uniforms = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const u = gl.getActiveUniform(p, i); uniforms[u.name] = gl.getUniformLocation(p, u.name); }
    return uniforms;
  }
  // The same without waiting: poll() answers undefined while the driver is still compiling, then
  // the program, or null if it failed. Without the extension the first poll blocks until it is done.
  const parallel = gl.getExtension('KHR_parallel_shader_compile');
  function programLater(frag) {
    const p = gl.createProgram(), shaders = [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, frag]].map(([type, src]) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src); gl.compileShader(sh); gl.attachShader(p, sh);
      return sh;
    });
    gl.linkProgram(p);
    return {
      poll() {
        if (parallel && !gl.getProgramParameter(p, parallel.COMPLETION_STATUS_KHR)) return undefined;
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
          console.error('deck shader variant failed', gl.getProgramInfoLog(p), shaders.map((s) => gl.getShaderInfoLog(s)).join('\n'));
          return null;
        }
        return { p, u: uniformsOf(p) };
      },
    };
  }
  // Only what the first frame needs is compiled before the page goes on: the mix, the output and
  // the deck shader with no looks. Direct3D takes many seconds over a big shader the first time
  // it sees it, and a page that waited for the tape, the TV set and the deck shader with every
  // look in it stood blank for half a minute. Those three compile in the background instead, one
  // at a time: `later` is the queue, items are { frag, prog, job, failed, warm }, and want() puts
  // one on it, at the front when the picture is waiting for it.
  // Compiling is not all of it: the driver finishes a shader only when it is first drawn with,
  // and for the big ones that draw freezes the page for seconds. So the three are drawn once into
  // a scrap target as soon as they are compiled ("warm"): the freezes then fall in the first
  // seconds after the page opens, not at the moment a look or the TV set is first reached for.
  const mixProg = program(MIX_FRAG), outProg = program(OUT_FRAG), baseDeck = program(deckFrag(new Set()));
  const item = (frag, warm) => ({ frag, warm: !!warm, prog: null, job: null, failed: false });
  const fullDeck = item(() => deckFrag(null), true), vhsItem = item(() => VHS_FRAG, true), tvItem = item(() => TV_FRAG, true);
  const camItems = [item(() => CAM_BRIGHT_FRAG, true), item(() => CAM_COLUMN_FRAG, true), item(() => CAM_FRAG, true)];
  const moshItems = [item(() => FLOW_FRAG, true), item(() => MOSH_FRAG, true)];
  const later = [fullDeck, vhsItem, tvItem, ...camItems, ...moshItems];
  let compiling = null, scrap = null;
  function want(it, urgent) {
    if (it.prog || it.failed || it === compiling || later.includes(it)) return;
    if (urgent) later.unshift(it); else later.push(it);
  }
  function warmUp(prog) {
    scrap = scrap || [target(2, 2), target(2, 2)];
    gl.bindVertexArray(vao);
    gl.disable(gl.BLEND); gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, scrap[0].fb);
    gl.viewport(0, 0, 2, 2);
    gl.useProgram(prog.p);
    for (let i = 0; i < 3; i++) { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, scrap[1].t); }
    gl.activeTexture(gl.TEXTURE0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  function pump() {
    if (compiling) {
      const r = compiling.job.poll();
      if (r === undefined) return;
      compiling.job = null;
      if (r) { if (compiling.warm) warmUp(r); compiling.prog = r; } else compiling.failed = true;
      compiling = null;
    }
    const next = later.shift();
    if (next) { next.job = programLater(next.frag()); compiling = next; }
  }
  pump();
  const vao = gl.createVertexArray();

  function texture() {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }
  function target(w, h) {
    const t = texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    return { t, fb, w, h };
  }

  const videoTex = { A: texture(), B: texture() };
  const videoSize = { A: [16, 9], B: [16, 9] };

  // the TV set and its per-row table (float texels, fetched, never filtered)
  const tv = createTv();
  const rowsTex = texture();
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

  // Generators (generators.js): a deck's picture drawn by a shader into genFbo, which the deck
  // pass then reads in place of the video texture. Programs are compiled on first use.
  const genProgs = {};
  // the flight generator's camera before a pose has come (and on its library card): over the hills, looking a little down
  const DEFAULT_CAM = { pos: [0, 170, 0], rot: [1, 0, 0, 0, 0.981, 0.196, 0, -0.196, 0.981], fade: 0 };
  const genImg = { A: { t: texture(), stamp: null }, B: { t: texture(), stamp: null }, thumb: { t: texture(), stamp: null } };
  let genFbo = null, thumbFbo = null;
  function genProgram(id) {
    if (!(id in genProgs)) {
      try { genProgs[id] = program(genShader(GEN_BY_ID[id])); }
      catch (e) { console.error('generator ' + id + ' failed to compile', e); genProgs[id] = null; }
    }
    return genProgs[id];
  }
  // The flight generator's HUD (hud.js): its line segments as thin quads, each vertex its point and
  // where it lies across the line (-1..1) for a soft edge, drawn over the hills into fbo.
  const HUD_VERT = `#version 300 es
in vec2 pos; in float across;
uniform float aspect;
out float vAcross;
void main() { vAcross = across; gl_Position = vec4(pos.x / aspect, pos.y, 0.0, 1.0); }`;
  const HUD_FRAG = `#version 300 es
precision mediump float;
in float vAcross; out vec4 o;
uniform vec3 col; uniform float soft, alpha;
void main() { float a = (1.0 - smoothstep(1.0 - soft, 1.0, abs(vAcross))) * alpha; o = vec4(col * a, a); }`;
  let hudProg = null, hudVao = null, hudBuf = null, hudData = new Float32Array(0);
  function drawHud(fbo, h) {
    if (hudProg === null) {
      try {
        const p = gl.createProgram();
        gl.attachShader(p, compile(gl.VERTEX_SHADER, HUD_VERT)); gl.attachShader(p, compile(gl.FRAGMENT_SHADER, HUD_FRAG));
        gl.bindAttribLocation(p, 0, 'pos'); gl.bindAttribLocation(p, 1, 'across');
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
        hudProg = { p, u: uniformsOf(p) };
        hudVao = gl.createVertexArray(); hudBuf = gl.createBuffer();
        gl.bindVertexArray(hudVao); gl.bindBuffer(gl.ARRAY_BUFFER, hudBuf);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 12, 0);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 12, 8);
      } catch (e) { console.error('HUD shader failed', e); hudProg = false; }
    }
    if (!hudProg) return;
    const aspect = fbo.w / fbo.h, segs = hudSegments(h, aspect), n = segs.length / 4;
    // a line about a 320th of the height wide (at least a pixel and a bit), half a pixel more each side for the soft edge
    const px = 2 / fbo.h, widthPx = Math.max(1.2, fbo.h / 320), hw = (widthPx / 2 + 0.5) * px;
    if (hudData.length < n * 18) hudData = new Float32Array(n * 18 * 1.5 | 0);
    let k = 0;
    for (let i = 0; i < segs.length; i += 4) {
      let x0 = segs[i], y0 = segs[i + 1], x1 = segs[i + 2], y1 = segs[i + 3];
      const len = Math.hypot(x1 - x0, y1 - y0) || 1e-6, dx = (x1 - x0) / len * hw, dy = (y1 - y0) / len * hw;
      x0 -= dx; y0 -= dy; x1 += dx; y1 += dy;                // capped ends: the corners of a polyline meet
      const nx = -dy, ny = dx;
      for (const [x, y, a] of [[x0 + nx, y0 + ny, 1], [x0 - nx, y0 - ny, -1], [x1 + nx, y1 + ny, 1], [x1 + nx, y1 + ny, 1], [x0 - nx, y0 - ny, -1], [x1 - nx, y1 - ny, -1]]) {
        hudData[k++] = x; hudData[k++] = y; hudData[k++] = a;
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fb);
    gl.viewport(0, 0, fbo.w, fbo.h);
    gl.bindVertexArray(hudVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, hudBuf);
    gl.bufferData(gl.ARRAY_BUFFER, hudData.subarray(0, k), gl.STREAM_DRAW);
    gl.useProgram(hudProg.p);
    gl.uniform1f(hudProg.u.aspect, aspect);
    // its light: up to 0.5 the colour, more and more opaque; past it, the colour washing out to white
    const light = h.light ?? 0.5, hue = (((h.hue ?? 0.37) % 1) + 1) % 1, white = Math.max(0, light * 2 - 1);
    const col = [0, 2 / 3, 1 / 3].map((o) => { const k = Math.min(1, Math.max(0, Math.abs(((hue + o) % 1) * 6 - 3) - 1)); return 1 - 0.65 * (1 - k); });      // hsv(hue, 0.65, 1)
    gl.uniform3f(hudProg.u.col, ...col.map((c) => c + (1 - c) * white));
    gl.uniform1f(hudProg.u.alpha, Math.min(1, light * 2));
    gl.uniform1f(hudProg.u.soft, Math.min(1, 1 / (hw / px)));
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.TRIANGLES, 0, k / 3);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(vao);
  }
  // g: { id, time, a, b, c, image?: { el, w, h, stamp } }; slot: whose picture texture to use
  function drawGen(fbo, slot, g) {
    const prog = GEN_BY_ID[g.id] ? genProgram(g.id) : null;
    if (!prog) return false;
    const im = genImg[slot];
    let has = false;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, im.t);
    if (g.image) {
      if (im.stamp !== g.image.stamp) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, g.image.el); im.stamp = g.image.stamp; }
        catch (e) { im.stamp = null; }
        finally { gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); }
      }
      has = im.stamp === g.image.stamp;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fb);
    gl.viewport(0, 0, fbo.w, fbo.h);
    gl.useProgram(prog.p);
    const u = prog.u;
    gl.uniform1i(u.img, 0);
    gl.uniform1f(u.hasImg, has ? 1 : 0);
    gl.uniform2f(u.imgSize, has ? g.image.w : 1, has ? g.image.h : 1);
    gl.uniform2f(u.size, fbo.w, fbo.h);
    gl.uniform1f(u.time, g.time);
    gl.uniform1f(u.a, g.a ?? 0.5); gl.uniform1f(u.b, g.b ?? 0.5); gl.uniform1f(u.c, g.c ?? 0.5);
    if (u.hills) { const h = g.hills || DEFAULT_HILLS; gl.uniform4f(u.hills, h.height, h.size, h.gain, h.water); }
    if (u.camPos) { const cam = g.cam || DEFAULT_CAM; gl.uniform3fv(u.camPos, cam.pos); gl.uniformMatrix3fv(u.camRot, false, cam.rot); gl.uniform1f(u.camFade, cam.fade || 0); }
    // the same under the names an ISF generator's wrapper uses (a shader from elsewhere may well have a "size" or an "a" of its own)
    gl.uniform2f(u.vjSize, fbo.w, fbo.h); gl.uniform1f(u.vjTime, g.time);
    gl.uniform1f(u.vjA, g.a ?? 0.5); gl.uniform1f(u.vjB, g.b ?? 0.5); gl.uniform1f(u.vjC, g.c ?? 0.5);
    // the generator's further settings (generators.js `extra`), each a uniform of its own name: g.x holds the values, its rest otherwise
    for (const e of GEN_BY_ID[g.id].extra || []) {
      const v = g.x && g.x[e.key] !== undefined ? g.x[e.key] : e.default, at = u[e.key];
      if (at == null) continue;
      if (e.type === 'float') gl.uniform1f(at, Number(v) || 0);
      else if (e.type === 'bool') gl.uniform1i(at, v ? 1 : 0);
      else if (e.type === 'long') gl.uniform1i(at, Number(v) | 0);
      else if (e.type === 'point') gl.uniform2f(at, Number(v[0]) || 0, Number(v[1]) || 0);
      else if (e.type === 'color') { const n = parseInt(String(v).slice(1), 16) || 0; gl.uniform4f(at, (n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255, 1); }
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return true;
  }
  // One still of a generator for its library card: RGBA bytes, top row first.
  function genThumb(g, w, h) {
    if (!thumbFbo || thumbFbo.w !== w || thumbFbo.h !== h) thumbFbo = target(w, h);
    gl.bindVertexArray(vao);
    gl.disable(gl.BLEND); gl.disable(gl.SCISSOR_TEST);
    if (!drawGen(thumbFbo, 'thumb', g)) return null;
    const px = new Uint8Array(w * h * 4), out = new Uint8ClampedArray(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    for (let y = 0; y < h; y++) out.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    return out;
  }

  let W = 0, H = 0, deckFbo = null, ping = null, pingIndex = 0, tvFbo = null, vhsFbo = null, camFbo = null, camBright = null, camCols = null;
  // Internal render size (the framebuffers). The canvas itself may be larger
  // or smaller; panes are scaled on blit.
  function resize(w, h) {
    w = Math.max(2, Math.round(w)); h = Math.max(2, Math.round(h));
    if (w === W && h === H) return;
    W = w; H = h;
    deckFbo = { A: target(w, h), B: target(w, h) };
    genFbo = { A: target(w, h), B: target(w, h) };
    ping = [target(w, h), target(w, h)];
    tvFbo = target(w, h);
    vhsFbo = target(w, h);
    camFbo = target(w, h);
    camBright = target(Math.max(2, Math.ceil(w / 8)), Math.max(2, Math.ceil(h / 8)));
    camCols = target(Math.max(2, Math.ceil(w / 8)), 1);
  }
  function setCanvasSize(w, h) {
    w = Math.max(2, Math.round(w)); h = Math.max(2, Math.round(h));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
  }

  // Returns false when the video cannot be read (CORS taint).
  function upload(name, video) {
    gl.bindTexture(gl.TEXTURE_2D, videoTex[name]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    } catch (e) {
      return false;
    } finally {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    }
    videoSize[name] = [video.videoWidth || video.naturalWidth || video.displayWidth || 16, video.videoHeight || video.naturalHeight || video.displayHeight || 9];      // a clip's frame, a still picture, or a decoded frame of an animated one
    return true;
  }

  // Deck shader variants (see DECK_LOOKS): key -> { frag, prog, job, failed, used }, compiled
  // through the queue above; the least recently used are dropped past 48. Until the variant for
  // a deck's looks is ready the deck is drawn with the shader that has every look (fullDeck: slow,
  // but right at once), and in the first seconds, before that one is ready, with the last variant
  // that was: any variant draws the looks it has correctly and merely leaves out the others.
  const variants = new Map([['', { ...item(null), prog: baseDeck, used: 0 }]]);
  let useTick = 0, lastDeck = baseDeck;
  function deckProgram(params) {
    const key = lookKey(params);
    let v = variants.get(key);
    if (!v) {
      v = { ...item(() => deckFrag(new Set(key.split(',')))), used: 0 };
      variants.set(key, v);
      if (variants.size > 48) {
        let oldest = null;
        for (const [k, o] of variants) if (k && o !== compiling && o !== v && !later.includes(o) && (!oldest || o.used < variants.get(oldest).used)) oldest = k;
        if (oldest !== null) { const o = variants.get(oldest); if (o.prog) { if (o.prog === lastDeck) lastDeck = baseDeck; gl.deleteProgram(o.prog.p); } variants.delete(oldest); }
      }
    }
    v.used = ++useTick;
    if (v.prog) return (lastDeck = v.prog);
    want(v, true);
    return fullDeck.prog || lastDeck;
  }

  // A generator may be drawn smaller than the render size (gen.res, a share of it) and scaled up by
  // the deck pass: the deck's looks and the master still work at full size.
  function genTarget(name, res) {
    const w = Math.max(16, Math.round(W * (res || 1))), h = Math.max(9, Math.round(H * (res || 1)));
    const old = genFbo[name];
    if (old.w !== w || old.h !== h) { gl.deleteTexture(old.t); gl.deleteFramebuffer(old.fb); genFbo[name] = target(w, h); }
    return genFbo[name];
  }
  // The HUD is part of the generator's picture, so the deck's looks bend it with the hills, but drawn
  // at the render size: a picture drawn smaller is first scaled up into hudFbo (one blit), and the
  // lines go on that, sharp and readable however low the generator's resolution.
  const hudFbo = { A: null, B: null };
  function withHud(name, fbo, hud) {
    if (fbo.w === W && fbo.h === H) { drawHud(fbo, hud); return fbo.t; }
    let t = hudFbo[name];
    if (!t || t.w !== W || t.h !== H) { if (t) { gl.deleteTexture(t.t); gl.deleteFramebuffer(t.fb); } t = hudFbo[name] = target(W, H); }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo.fb); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, t.fb);
    gl.blitFramebuffer(0, 0, fbo.w, fbo.h, 0, 0, W, H, gl.COLOR_BUFFER_BIT, gl.LINEAR);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    drawHud(t, hud);
    return t.t;
  }
  function drawDeck(name, params, has, time, gen) {
    let genTex = null;
    if (has && gen) {
      const g = genTarget(name, gen.res);
      has = drawGen(g, name, gen);
      genTex = has && gen.hud ? withHud(name, g, gen.hud) : g.t;
    }
    const fbo = deckFbo[name];
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fb);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    if (!has) return;
    const prog = deckProgram(params);
    gl.useProgram(prog.p);
    const u = prog.u;
    const src = gen ? genTex : videoTex[name];
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src); gl.uniform1i(u.tex, 0);
    // glow, light rays, glass and rim light read small mip levels of the picture: build them, this frame's, while one is on
    const mips = (params.glow || 0) > 0 || (params.rays || 0) > 0 || (params.glass || 0) > 0 || (params.rim || 0) > 0 || (params.lens || 0) > 0;
    if (mips !== !!src._mips) { gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR); src._mips = mips; }
    if (mips) gl.generateMipmap(gl.TEXTURE_2D);
    if (gen) gl.uniform2f(u.texSize, W, H); else gl.uniform2f(u.texSize, videoSize[name][0], videoSize[name][1]);
    gl.uniform2f(u.outSize, W, H);
    gl.uniform1f(u.fitCover, params.fit === 'cover' ? 1 : 0);
    const cx = Math.min(0.45, params.cropX || 0), cy = Math.min(0.45, params.cropY || 0);
    const ta = gen ? W / H : (videoSize[name][0] * (1 - 2 * cx)) / (videoSize[name][1] * (1 - 2 * cy));
    gl.uniform1f(u.zoom, (params.zoom || 1) * rotateFill(params.rotate || 0, W / H, ta, params.fit === 'cover'));
    gl.uniform1f(u.rotate, (params.rotate || 0) * Math.PI / 180);
    gl.uniform1f(u.hue, (params.hue || 0) * Math.PI / 180);
    gl.uniform1f(u.saturate, params.saturate ?? 1);
    gl.uniform1f(u.contrast, params.contrast ?? 1);
    gl.uniform1f(u.brightness, params.brightness ?? 1);
    gl.uniform1f(u.invert, params.invert || 0);
    gl.uniform1f(u.pixelate, params.pixelate || 0);
    gl.uniform1f(u.rgbShift, params.rgbShift || 0);
    gl.uniform1f(u.posterize, params.posterize || 0);
    gl.uniform1f(u.threshold, params.threshold || 0);
    gl.uniform2f(u.crop, Math.min(0.45, params.cropX || 0), Math.min(0.45, params.cropY || 0));
    gl.uniform1f(u.blur, params.blur || 0);
    gl.uniform1i(u.mirror, params.mirror || 0);
    gl.uniform1i(u.kaleido, params.kaleido || 0);
    gl.uniform1f(u.halftone, params.halftone || 0);
    gl.uniform1f(u.dither, params.dither || 0);
    gl.uniform1f(u.ledWall, params.ledWall || 0);
    gl.uniform1f(u.ripple, params.ripple || 0);
    gl.uniform1f(u.spiral, params.spiral || 0);
    gl.uniform1f(u.glitch, params.glitch || 0);
    gl.uniform1i(u.palette, params.palette || 0);
    gl.uniform1i(u.edges, params.edges || 0);
    for (const k of ['ascii', 'riso', 'warp', 'stretchGrid', 'interference', 'grain', 'radialBlur', 'stretch', 'lumalines', 'scanMod', 'fisheye', 'photocopy', 'glow', 'rays', 'glass', 'rim', 'colorCast', 'relief', 'drift', 'bump', 'hatch', 'tiles', 'lens', 'displace', 'crossPush', 'crossKey', 'crossTint']) gl.uniform1f(u[k], params[k] || 0);
    // the other deck's finished picture, for the cross effects: this frame's when that deck was drawn first (A before B), else the last one's
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, deckOut[name === 'A' ? 'B' : 'A'] || deckFbo[name === 'A' ? 'B' : 'A'].t); gl.uniform1i(u.otherTex, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1f(u.time, time % 3600);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // What a deck hands on to the mix, the panes and the other deck's cross effects: its framebuffer's
  // picture, or, while it is being moshed, the picture that is carried along instead.
  const deckOut = { A: null, B: null };
  // The mosh's own pictures, made when first needed and anew when the size changes: per deck the
  // other deck's picture of a frame ago (`before`), the map of its movement (`flow`), and two
  // pictures to carry one into the other (`held`).
  let mosh = null;
  const FLOW_W = 96, FLOW_H = 54;
  function moshState() {
    if (!mosh || mosh.w !== W || mosh.h !== H) {
      mosh = { w: W, h: H, before: { A: target(W, H), B: target(W, H) }, flow: { A: target(FLOW_W, FLOW_H), B: target(FLOW_W, FLOW_H) },
        held: { A: [target(W, H), target(W, H)], B: [target(W, H), target(W, H)] }, at: { A: 0, B: 0 }, live: { A: false, B: false }, mapped: { A: false, B: false } };
    }
    return mosh;
  }
  function keepBefore(name) {          // a deck's picture as it stands, before it is drawn anew
    const m = moshState();
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, deckFbo[name].fb); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, m.before[name].fb);
    gl.blitFramebuffer(0, 0, W, H, 0, 0, W, H, gl.COLOR_BUFFER_BIT, gl.NEAREST);
  }
  // Carry deck `name`'s picture along with a deck's movement (the other deck's, or its own); returns the picture to show for it.
  function drawMosh(name, params) {
    const m = moshState(), mover = params.crossMoshBy === 'self' ? name : (name === 'A' ? 'B' : 'A'), [flowP, moshP] = moshItems.map((it) => it.prog);
    const amt = Math.min(1, Math.max(0, params.crossMosh || 0)), size = Math.min(1, Math.max(0, params.crossMoshBlock ?? 0.35));
    if (!params.crossMoshBloom || !m.mapped[name]) {          // bloom: the map is left as it is, and the last movement goes on being applied
      gl.bindFramebuffer(gl.FRAMEBUFFER, m.flow[name].fb); gl.viewport(0, 0, FLOW_W, FLOW_H);
      gl.useProgram(flowP.p);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, deckFbo[mover].t); gl.uniform1i(flowP.u.now, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, m.before[mover].t); gl.uniform1i(flowP.u.before, 1);
      gl.uniform2f(flowP.u.cells, FLOW_W, FLOW_H);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      m.mapped[name] = m.live[name];          // the first frame's map compares with a picture that may be stale: not one to keep
    }
    const from = m.held[name][m.at[name]], to = m.held[name][1 - m.at[name]];
    gl.bindFramebuffer(gl.FRAMEBUFFER, to.fb); gl.viewport(0, 0, W, H);
    gl.useProgram(moshP.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, from.t); gl.uniform1i(moshP.u.held, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, deckFbo[name].t); gl.uniform1i(moshP.u.fresh, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, m.flow[name].t); gl.uniform1i(moshP.u.flow, 2);
    const across = Math.round(FLOW_W + (10 - FLOW_W) * size);          // from the map's own 96 blocks across down to 10
    gl.uniform2f(moshP.u.blocks, across, Math.max(2, Math.round(across * H / W)));
    gl.uniform1f(moshP.u.leak, m.live[name] ? Math.pow(1 - amt, 2) * 0.35 : 1);      // the first frame takes the fresh picture whole; at full the picture is never renewed
    gl.uniform1f(moshP.u.push, 1 + amt);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE0);
    m.at[name] = 1 - m.at[name]; m.live[name] = true;
    return to.t;
  }

  // tube: the master, for the pane that shows the output through the CRT; deck panes pass none
  function blit(tex, pane, gain, premultiply, tube) {
    const [x, y, w, h] = pane;
    gl.uniform1f(outProg.u.crt, tube ? Math.min(1, Math.max(0, tube.crt || 0)) : 0);
    gl.uniform1f(outProg.u.crtCurve, tube ? Math.min(1, Math.max(0, tube.crtCurve || 0)) : 0);
    gl.uniform1f(outProg.u.crtConv, tube ? Math.min(1, Math.max(0, tube.crtConv || 0)) : 0);
    gl.uniform1i(outProg.u.crtType, tube ? (tube.crtType | 0) : 0);
    gl.uniform2f(outProg.u.paneSize, w, h);
    gl.viewport(x, canvas.height - y - h, w, h);
    gl.scissor(x, canvas.height - y - h, w, h);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(outProg.u.tex, 0);
    gl.uniform1f(outProg.u.gain, gain);
    gl.uniform1f(outProg.u.premultiply, premultiply ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // The mixed picture as an early CCD camera sees it, into camFbo.
  function drawCam(src, master) {
    const [bright, column, main] = camItems.map((it) => it.prog);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src);
    gl.bindFramebuffer(gl.FRAMEBUFFER, camBright.fb);
    gl.viewport(0, 0, camBright.w, camBright.h);
    gl.useProgram(bright.p);
    gl.uniform1i(bright.u.tex, 0); gl.uniform2f(bright.u.texel, 1 / W, 1 / H);
    const smear = Math.min(1, Math.max(0, master.camSmear || 0));
    gl.uniform1f(bright.u.smear, smear);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindTexture(gl.TEXTURE_2D, camBright.t);
    gl.bindFramebuffer(gl.FRAMEBUFFER, camCols.fb);
    gl.viewport(0, 0, camCols.w, 1);
    gl.useProgram(column.p);
    gl.uniform1i(column.u.tex, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindTexture(gl.TEXTURE_2D, src);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, camCols.t);
    gl.bindFramebuffer(gl.FRAMEBUFFER, camFbo.fb);
    gl.viewport(0, 0, W, H);
    gl.useProgram(main.p);
    gl.uniform1i(main.u.tex, 0); gl.uniform1i(main.u.cols, 1);
    gl.uniform1f(main.u.smear, smear);
    gl.activeTexture(gl.TEXTURE0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // The mixed picture as a worn tape plays it, into vhsFbo.
  function drawVhs(src, master, time) {
    const u = vhsItem.prog.u;
    gl.bindFramebuffer(gl.FRAMEBUFFER, vhsFbo.fb);
    gl.viewport(0, 0, W, H);
    gl.useProgram(vhsItem.prog.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src); gl.uniform1i(u.tex, 0);
    gl.uniform1f(u.vhs, Math.min(1, Math.max(0, master.vhs || 0)));
    gl.uniform1f(u.track, Math.min(1, Math.max(0, master.vhsTrack || 0)));
    gl.uniform1f(u.detail, Math.min(2, Math.max(0, master.vhsDetail || 0)));
    gl.uniform1f(u.time, time % 3600);
    gl.uniform1ui(u.field, Math.floor(time * 59.94) >>> 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // The picture as the TV set shows it, into tvFbo.
  function drawTv(src, plan, master) {
    const r = plan.raster, u = tvItem.prog.u;
    gl.bindFramebuffer(gl.FRAMEBUFFER, tvFbo.fb);
    gl.viewport(0, 0, W, H);
    gl.useProgram(tvItem.prog.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src); gl.uniform1i(u.tex, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, rowsTex); gl.uniform1i(u.rows, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 2, r.activeLines, 0, gl.RGBA, gl.FLOAT, plan.rows);
    gl.uniform1i(u.activeLines, r.activeLines); gl.uniform1i(u.vbiLines, r.vbiLines); gl.uniform1i(u.totalLines, r.totalLines);
    gl.uniform1i(u.preEqEnd, r.preEqEnd); gl.uniform1i(u.vsyncEnd, r.vsyncEnd); gl.uniform1i(u.postEqEnd, r.postEqEnd);
    gl.uniform1ui(u.ccBits, plan.ccBits); gl.uniform1ui(u.fieldIndex, plan.fieldIndex);
    const delay = Math.min(12, Math.max(0.2, master.tvDelay ?? 2));
    const angle = -2 * Math.PI * TIMING.SUBCARRIER_MHZ * delay;      // the delayed colour carrier arrives at another phase
    gl.uniform1f(u.ghostLevel, Math.min(1, Math.max(-1, master.tvGhost || 0)));
    gl.uniform1f(u.ghostDelay, delay);
    gl.uniform1f(u.ghostCos, Math.cos(angle)); gl.uniform1f(u.ghostSin, Math.sin(angle));
    gl.uniform1f(u.tvBright, Math.min(1, Math.max(0, master.tvBright || 0)));
    gl.uniform1f(u.pictureGain, plan.pictureGain);
    gl.uniform1f(u.noiseIRE, plan.noiseIre);
    gl.activeTexture(gl.TEXTURE0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // decks: { A: { params, active, gen? }, B }   (gen: a generator's frame, see drawGen)   master: { crossfade, feedback, fbZoom, fbRotate, fbHue, strobe, tv... }
  // panes: { out: [x, y, w, h], A?: [...], B?: [...] } in canvas pixels, y from the top
  function render(decks, master, time, panes) {
    if (!deckFbo) return;
    pump();
    gl.bindVertexArray(vao);
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    // Transition mosh (drawMosh): a deck with it on is drawn as ever, and then its picture is carried
    // along by the other deck's movement instead of shown. Each deck's picture is kept just before
    // it is drawn anew, so that the other deck's mosh has two pictures of it to tell movement from:
    // A's mosh, run before B is drawn, compares B's last two frames; B's compares A's last with this one.
    const moshOn = { A: decks.A.active && (decks.A.params.crossMosh || 0) > 0, B: decks.B.active && (decks.B.params.crossMosh || 0) > 0 };
    const moshReady = moshItems.every((it) => it.prog);
    if ((moshOn.A || moshOn.B) && !moshReady) for (const it of [...moshItems].reverse()) want(it, true);
    if (mosh) for (const n of ['A', 'B']) if (!(moshOn[n] && moshReady)) mosh.live[n] = mosh.mapped[n] = false;
    // whose movement each mosh goes by: the other deck's, or (melt) the deck's own
    const selfA = decks.A.params.crossMoshBy === 'self', selfB = decks.B.params.crossMoshBy === 'self';
    const useA = moshReady && ((moshOn.A && selfA) || (moshOn.B && !selfB)), useB = moshReady && ((moshOn.B && selfB) || (moshOn.A && !selfA));
    if (useA) keepBefore('A');
    drawDeck('A', decks.A.params, decks.A.active, time, decks.A.gen);
    deckOut.A = moshOn.A && moshReady ? drawMosh('A', decks.A.params) : deckFbo.A.t;
    if (useB) keepBefore('B');
    drawDeck('B', decks.B.params, decks.B.active, time, decks.B.gen);
    deckOut.B = moshOn.B && moshReady ? drawMosh('B', decks.B.params) : deckFbo.B.t;

    const [mA, mB] = crossfadeWeights(master.crossfade, decks.B.params.blend);
    const wA = (decks.A.params.opacity ?? 1) * mA;
    const wB = (decks.B.params.opacity ?? 1) * mB;
    const prev = ping[pingIndex], next = ping[1 - pingIndex];
    gl.bindFramebuffer(gl.FRAMEBUFFER, next.fb);
    gl.viewport(0, 0, W, H);
    gl.useProgram(mixProg.p);
    const u = mixProg.u;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, deckOut.A); gl.uniform1i(u.texA, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, deckOut.B); gl.uniform1i(u.texB, 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, prev.t); gl.uniform1i(u.prev, 2);
    gl.uniform1f(u.wA, decks.A.active ? wA : 0);
    gl.uniform1f(u.wB, decks.B.active ? wB : 0);
    gl.uniform1i(u.blend, BLEND_INDEX[decks.B.params.blend] ?? 0);
    gl.uniform1f(u.feedback, master.feedback || 0);
    gl.uniform1f(u.fbZoom, master.fbZoom || 1);
    gl.uniform1f(u.fbRotate, (master.fbRotate || 0) * Math.PI / 180);
    gl.uniform1f(u.fbHue, (master.fbHue || 0) * Math.PI / 180);
    gl.uniform1f(u.fbKey, Math.min(1, Math.max(0, master.fbKey || 0)));
    gl.uniform1f(u.fbTilt, Math.min(0.5, Math.max(-0.5, master.fbTilt || 0)));
    gl.uniform1f(u.fbBlur, Math.min(1, Math.max(0, master.fbBlur || 0)));
    gl.uniform2f(u.fbCentre, Math.min(0.5, Math.max(-0.5, master.fbX || 0)), Math.min(0.5, Math.max(-0.5, master.fbY || 0)));
    gl.uniform2f(u.outSize, W, H);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    pingIndex = 1 - pingIndex;

    // Tape, then the set that plays it, both after the feedback loop so their faults
    // do not trail. Each pass is skipped while its sliders are at rest (the TV: while
    // every knob is healthy and the picture has settled, so there is no plan).
    let shown = next.t;
    // (a pass whose shader is still compiling is left out for those frames, and moved up the queue)
    if ((master.camSmear || 0) > 0) {
      if (camItems.every((it) => it.prog)) { drawCam(shown, master); shown = camFbo.t; } else for (const it of [...camItems].reverse()) want(it, true);
    }
    if ((master.vhs || 0) > 0 || (master.vhsTrack || 0) > 0 || (master.vhsDetail || 0) > 0) {
      if (vhsItem.prog) { drawVhs(shown, master, time); shown = vhsFbo.t; } else want(vhsItem, true);
    }
    const plan = tv.update(master, time);
    if (plan) {
      if (tvItem.prog) { drawTv(shown, plan, master); shown = tvFbo.t; } else want(tvItem, true);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.SCISSOR_TEST);
    gl.useProgram(outProg.p);
    const gain = strobeLit(master, time) ? 1 : 0;
    if (panes.out) blit(shown, panes.out, gain, false, master);
    if (panes.A) blit(deckOut.A, panes.A, 1, true);
    if (panes.B) blit(deckOut.B, panes.B, 1, true);
    gl.disable(gl.SCISSOR_TEST);
  }

  function clear() {
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    if (ping) for (const t of ping) { gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb); gl.clear(gl.COLOR_BUFFER_BIT); }
  }

  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    gl, resize, setCanvasSize, upload, render, clear, genThumb,
    variants: () => ({ total: variants.size, ready: [...variants.values()].filter((v) => v.prog).length, failed: [...variants.values()].filter((v) => v.failed).length,
      full: !!fullDeck.prog, vhs: !!vhsItem.prog, tv: !!tvItem.prog, cam: camItems.every((it) => it.prog), queued: later.length + (compiling ? 1 : 0) }),
    info: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'webgl2',
  };
}
