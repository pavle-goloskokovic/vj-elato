"""End-to-end checks of player and controller in a real browser.

    python tests/e2e.py [--clip PATH] [--scenario smoke|reload|crop|all] [--keep]

What it does: stages the site into tests/_site (via tools/make_portable.py),
adds a test clip, serves it with tools/serve.py (byte ranges matter: without
them seeks snap to 0), opens player.html and controller.html as two tabs of
one Chrome and drives the controller.

Needs: Python 3.11+, `pip install playwright pillow`, and Google Chrome
installed. Playwright's bundled Chromium has no H.264 decoder, so the tests
use channel="chrome". The GPU flags keep Chrome off software rendering.

The clip: by default one from a stick whose vj-elato/clips folder carries
destockd-index.json (drives D: to H: on Windows); pass --clip to use any
H.264 mp4 of at least a few seconds.
"""
import argparse, asyncio, io, json, os, shutil, subprocess, sys, time, urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = os.path.join(ROOT, "tests", "_site")
OUT = os.path.join(ROOT, "tests", "_out")
PORT = 8799
BASE = f"http://127.0.0.1:{PORT}/"
DESTOCKD_STREAM = "https://clips.destockd.com/clips/Universal%20Newsreel%20Volume%2021%2C%20Release%20160/shot_026.mp4"
CHROME_ARGS = ["--use-angle=d3d11", "--enable-gpu", "--ignore-gpu-blocklist", "--autoplay-policy=no-user-gesture-required",
               "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]      # a camera that is a test pattern, and no question asked

# ---------- helpers ----------
def find_clip():
    for d in "DEFGH":
        lib = f"{d}:/vj-elato/clips/"
        if os.path.exists(lib + "destockd-index.json"):
            clips = json.load(open(lib + "destockd-index.json", encoding="utf-8"))["clips"].values()
            best = min(clips, key=lambda r: abs((r["bytes"] or 0) - 12_000_000))
            return lib + best["path"]
    return None

def gray(png):
    from PIL import Image
    return list(Image.open(io.BytesIO(png)).convert("L").resize((96, 54)).getdata())
def diff(a, b): return round(sum(abs(x - y) for x, y in zip(a, b)) / len(a), 1)
def mean(a): return round(sum(a) / len(a), 1)

SET_PARAM = "([d,k,v]) => { const i=document.querySelector('.deck[data-deck=' + d + '] [data-param=' + k + ']'); i.value=v; i.dispatchEvent(new Event('input')); }"
SET_MASTER = "([k,v]) => { const i=document.querySelector('[data-master=' + k + ']'); i.value=v; i.dispatchEvent(new Event('input')); }"
CLICK_CMD = "([d,c]) => document.querySelector('.deck[data-deck=' + d + '] [data-cmd=' + c + ']').click()"
DECK_READY = "(d) => /\\d/.test(document.querySelector('.deck[data-deck=' + d + '] .d').textContent) || document.querySelector('.pane[data-pane=' + d + '] .badge').classList.contains('error')"
PLAYER_STATUS = """() => new Promise(res => { const bc=new BroadcastChannel('vj-elato'); bc.onmessage=e=>{ if(e.data.type==='status'){ res(e.data); bc.close(); } }; })"""
CARDS = """() => { const cards=[...document.querySelectorAll('#results .card')]; if (cards.length < 2) return {n: cards.length};
  const r0=cards[0].getBoundingClientRect(); let cols=1; while (cols<cards.length && Math.abs(cards[cols].getBoundingClientRect().top-r0.top)<2) cols++;
  return {n: cards.length, cols, cardH: Math.round(r0.height), gap: Math.round(cards[Math.min(cols, cards.length-1)].getBoundingClientRect().top - r0.bottom)}; }"""

class Check:
    def __init__(self): self.failed = []
    def __call__(self, name, ok, info=""):
        print(f"  {'ok  ' if ok else 'FAIL'} {name}{(' — ' + str(info)) if info else ''}")
        if not ok: self.failed.append(name)

async def open_pages(ctx, logs):
    player = await ctx.new_page(); ctrl = await ctx.new_page()
    for pg, tag in ((player, "player"), (ctrl, "controller")):
        pg.on("console", lambda m, t=tag: logs.append((t, m.type, m.text[:200])) if m.type in ("error", "warning") else None)
        pg.on("pageerror", lambda e, t=tag: logs.append((t, "pageerror", str(e)[:300])))
    await player.goto(BASE + "player.html")
    await ctrl.goto(BASE + "controller.html")
    await ctrl.wait_for_function("document.querySelectorAll('#results .card').length > 20")
    await ctrl.wait_for_function("document.querySelector('#player-status').textContent.includes('connected')")
    return player, ctrl

async def load_url(ctrl, deck, url):
    await ctrl.click(".tabs button[data-tab=url]")
    await ctrl.fill("#url-input", url); await ctrl.click(f"#url-load-{deck.lower()}")
    await ctrl.wait_for_function(DECK_READY, arg=deck, timeout=90000)

# ---------- scenarios ----------
async def smoke(ctx, check, logs):
    player, ctrl = await open_pages(ctx, logs)
    cards = await ctrl.evaluate(CARDS)
    check("library cards render without overlapping", cards.get("gap", -1) > 0 and cards.get("cardH", 0) > 80, cards)
    await player.wait_for_function("document.querySelector('#overlay').classList.contains('hidden')")
    check("player overlay hides once the controller talks", True)
    await load_url(ctrl, "A", BASE + "test.mp4"); await ctrl.wait_for_timeout(2000)
    st = await ctrl.evaluate(PLAYER_STATUS)
    check("local clip plays on deck A via WebGL", st["decks"]["A"]["mode"] == "gl" and (st["decks"]["A"]["duration"] or 0) > 1, st["decks"]["A"]["mode"])
    await load_url(ctrl, "B", DESTOCKD_STREAM); await ctrl.wait_for_timeout(1500)
    st = await ctrl.evaluate(PLAYER_STATUS)
    check("Destockd stream on deck B falls back to CSS", st["decks"]["B"]["mode"] == "css" and not st["decks"]["B"]["error"], st["decks"]["B"])
    av = await ctrl.evaluate("() => ({bKaleido: document.querySelector('.deck[data-deck=B] [data-param=kaleido]').disabled, aKaleido: document.querySelector('.deck[data-deck=A] [data-param=kaleido]').disabled, aBlur: document.querySelector('.deck[data-deck=A] [data-param=blur]').disabled, bBlur: document.querySelector('.deck[data-deck=B] [data-param=blur]').disabled, fb: document.querySelector('[data-master=feedback]').disabled})")
    check("WebGL-only controls are disabled on the CSS deck, everything else stays on", av == {"bKaleido": True, "aKaleido": False, "aBlur": False, "bBlur": False, "fb": False}, av)
    # safe load: a source that does not exist must leave the current clip playing
    srcA = await player.evaluate("document.getElementById('deckA').currentSrc")
    await ctrl.click(".tabs button[data-tab=url]")
    await ctrl.fill("#url-input", BASE + "does-not-exist.mp4"); await ctrl.click("#url-load-a")
    await ctrl.wait_for_function("document.querySelector('.pane[data-pane=A] .badge').classList.contains('error')", timeout=30000)
    keep = await player.evaluate("() => { const v = document.getElementById('deckA'); return {src: v.currentSrc, paused: v.paused, t: v.currentTime} }")
    title = await ctrl.evaluate("document.querySelector('.deck[data-deck=A] .title').textContent")
    check("a failing load keeps the current clip playing and the controller falls back to it", keep["src"] == srcA and not keep["paused"] and keep["t"] > 0 and title == "test.mp4", {**keep, "title": title})
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.evaluate(SET_MASTER, ["crossfade", "0"]); await ctrl.wait_for_timeout(600)
    plain = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "blur", "20"]); await ctrl.wait_for_timeout(500)
    blurred = gray(await player.screenshot())
    check("blur works on the WebGL deck", diff(plain, blurred) > 1.5, diff(plain, blurred))
    await ctrl.evaluate(SET_PARAM, ["A", "blur", "0"]); await ctrl.wait_for_timeout(300)
    # random fx throws a few effects; bypass shows the deck without them and leaves the sliders alone; reset fx undoes the throw
    await ctrl.evaluate("document.querySelector('.deck[data-deck=A] .rand').click()"); await ctrl.wait_for_timeout(700)
    thrown = await ctrl.evaluate("(() => { const d = JSON.parse(localStorage.getItem('vj-elato-controller') || '{}'); return [...document.querySelectorAll('.deck[data-deck=A] .params:not(.gen-params) input[type=range][data-param]')].filter((i) => i.value !== i.defaultValue).map((i) => i.dataset.param); })()")
    r1 = gray(await player.screenshot())
    await ctrl.evaluate("document.querySelector('.deck[data-deck=A] .bypass').click()"); await ctrl.wait_for_timeout(600)
    r2 = gray(await player.screenshot())
    kept = await ctrl.evaluate("[document.querySelector('.deck[data-deck=A] .bypass').classList.contains('on'), [...document.querySelectorAll('.deck[data-deck=A] .params:not(.gen-params) input[type=range][data-param]')].filter((i) => i.value !== i.defaultValue).length]")
    await ctrl.evaluate("document.querySelector('.deck[data-deck=A] .bypass').click()"); await ctrl.wait_for_timeout(600)
    r3 = gray(await player.screenshot())
    await ctrl.evaluate("document.querySelector('.deck[data-deck=A] .reset').click()"); await ctrl.wait_for_timeout(600)
    r4 = gray(await player.screenshot())
    check("random fx throws two to four effects and changes the picture; bypass shows the deck plain while the sliders stay; off again the look is back; reset fx undoes it",
          2 <= len(thrown) <= 4 and not any(k in ("opacity", "speed", "brightness", "contrast") or k.startswith("cross") for k in thrown) and diff(plain, r1) > 0.5 and diff(plain, r2) < 0.5 and kept == [True, len(thrown)] and diff(plain, r3) > 0.5 and diff(plain, r4) < 0.5,
          [thrown, diff(plain, r1), diff(plain, r2), kept, diff(plain, r3), diff(plain, r4)])
    await ctrl.evaluate(SET_MASTER, ["crt", "1"]); await ctrl.wait_for_timeout(500); t1 = gray(await player.screenshot())
    await ctrl.click("#master-bypass"); await ctrl.wait_for_timeout(500); t2 = gray(await player.screenshot())
    await ctrl.click("#master-bypass"); await ctrl.evaluate(SET_MASTER, ["crt", "0"]); await ctrl.wait_for_timeout(500)
    check("the master's bypass shows the output without the master effects", diff(plain, t1) > 1 and diff(plain, t2) < 0.5, [diff(plain, t1), diff(plain, t2)])
    # master TV set, on a paused clip so only the set moves the picture
    await ctrl.evaluate(SET_MASTER, ["tvHHold", "0.2"]); await ctrl.wait_for_timeout(1200)
    slid = gray(await player.screenshot())
    check("TV horizontal hold slides the picture", diff(plain, slid) > 1.5, diff(plain, slid))
    await ctrl.evaluate(SET_MASTER, ["tvHHold", "0"]); await ctrl.evaluate(SET_MASTER, ["tvVHold", "0.6"]); await ctrl.wait_for_timeout(1000)
    roll = [gray(await player.screenshot()) for _ in range(3)]
    check("TV vertical hold rolls the paused picture", max(diff(plain, r) for r in roll) > 3 and max(diff(roll[0], roll[1]), diff(roll[1], roll[2])) > 1.5, [diff(plain, roll[0]), diff(roll[0], roll[1]), diff(roll[1], roll[2])])
    await ctrl.evaluate(SET_MASTER, ["tvVHold", "0"]); await ctrl.evaluate(SET_MASTER, ["tvSignal", "0.15"]); await ctrl.wait_for_timeout(1000)
    snow = gray(await player.screenshot())
    check("TV weak signal breaks the picture up", diff(plain, snow) > 3, diff(plain, snow))
    await ctrl.click("#master-reset"); await ctrl.wait_for_timeout(2000)
    # tape and tube
    await ctrl.evaluate(SET_MASTER, ["vhs", "1"]); await ctrl.evaluate(SET_MASTER, ["vhsTrack", "1"]); await ctrl.wait_for_timeout(600)
    tape = [gray(await player.screenshot()) for _ in range(2)]
    check("VHS tape changes the paused picture and keeps moving", diff(plain, tape[0]) > 1 and diff(tape[0], tape[1]) > 0.3, [diff(plain, tape[0]), diff(tape[0], tape[1])])
    # the camera's two marks: the rim on edges (in the tape pass, with the tape itself at rest) and the smear of lights
    await ctrl.evaluate(SET_MASTER, ["vhs", "0"]); await ctrl.evaluate(SET_MASTER, ["vhsTrack", "0"]); await ctrl.evaluate(SET_MASTER, ["vhsDetail", "2"]); await ctrl.wait_for_timeout(600)
    rimmed = [gray(await player.screenshot()) for _ in range(2)]
    check("VHS detail alone draws rims on the paused picture and holds still", diff(plain, rimmed[0]) > 0.3 and diff(rimmed[0], rimmed[1]) < 0.2, [diff(plain, rimmed[0]), diff(rimmed[0], rimmed[1])])
    await ctrl.evaluate(SET_MASTER, ["vhsDetail", "0"]); await ctrl.evaluate(SET_PARAM, ["A", "brightness", "2"]); await ctrl.wait_for_timeout(500)
    lit = gray(await player.screenshot())
    await ctrl.evaluate(SET_MASTER, ["camSmear", "1"]); await ctrl.wait_for_timeout(600)
    smeared = gray(await player.screenshot())
    check("camera smear lays lines over a bright picture", diff(lit, smeared) > 0.5, diff(lit, smeared))
    await ctrl.evaluate(SET_MASTER, ["camSmear", "0"]); await ctrl.evaluate(SET_PARAM, ["A", "brightness", "1"]); await ctrl.wait_for_timeout(400)
    check("and both at rest leave the picture as it was", diff(plain, gray(await player.screenshot())) < 0.3, diff(plain, gray(await player.screenshot())))
    await ctrl.evaluate(SET_MASTER, ["crt", "1"]); await ctrl.wait_for_timeout(500)
    tube = gray(await player.screenshot())
    await ctrl.evaluate(SET_MASTER, ["crtCurve", "1"]); await ctrl.wait_for_timeout(500)
    bulged = gray(await player.screenshot())
    check("CRT tube changes the picture and the curve bends it", diff(plain, tube) > 1 and diff(tube, bulged) > 1, [diff(plain, tube), diff(tube, bulged)])
    kinds = {}
    for k in ("1", "2", "3", "4", "5"):
        await ctrl.evaluate(SET_MASTER, ["crtType", k]); await ctrl.wait_for_timeout(400)
        kinds[k] = round(diff(bulged, gray(await player.screenshot())), 2)
    await ctrl.evaluate(SET_MASTER, ["crtType", "0"]); await ctrl.evaluate(SET_MASTER, ["crtConv", "1"]); await ctrl.wait_for_timeout(400)
    fringe = await player.screenshot()
    # fringes are colour, so they are looked for in the colour, not in the grey picture
    def chroma(png):
        from PIL import Image
        im = Image.open(io.BytesIO(png)).convert("RGB").resize((192, 108)); px = list(im.getdata())
        return round(sum(abs(r - b) for r, g, b in px) / len(px), 2)
    await ctrl.evaluate(SET_MASTER, ["crtConv", "0"]); await ctrl.wait_for_timeout(400)
    clean = await player.screenshot()
    check("each tube type changes the picture, and the convergence error adds colour fringes", min(kinds.values()) > 0.3 and chroma(fringe) > chroma(clean) + 0.2, [kinds, chroma(fringe), chroma(clean)])
    await ctrl.click("#master-reset"); await ctrl.wait_for_timeout(500)
    # feedback extras: a zooming trail, blurred, then its vanishing point moved, then keyed
    await ctrl.evaluate(SET_MASTER, ["feedback", "0.9"]); await ctrl.evaluate(SET_MASTER, ["fbZoom", "1.06"]); await ctrl.wait_for_timeout(1500)
    trail = gray(await player.screenshot())
    await ctrl.evaluate(SET_MASTER, ["fbBlur", "1"]); await ctrl.wait_for_timeout(1500)
    soft = gray(await player.screenshot())
    await ctrl.evaluate(SET_MASTER, ["fbBlur", "0"]); await ctrl.evaluate(SET_MASTER, ["fbX", "0.3"]); await ctrl.evaluate(SET_MASTER, ["fbTilt", "0.4"]); await ctrl.wait_for_timeout(1500)
    moved = gray(await player.screenshot())
    await ctrl.evaluate(SET_MASTER, ["fbKey", "0.5"]); await ctrl.wait_for_timeout(1500)
    keyed = gray(await player.screenshot())
    check("feedback blur, vanishing point and key each change the trail", diff(trail, soft) > 0.3 and min(diff(trail, moved), diff(moved, keyed)) > 0.5, [diff(trail, soft), diff(trail, moved), diff(moved, keyed)])
    await ctrl.click("#master-reset"); await ctrl.wait_for_timeout(2500)
    back = gray(await player.screenshot())
    st = await ctrl.evaluate(PLAYER_STATUS)
    check("reset master fx brings back an untouched picture", diff(plain, back) < 0.3 and st["master"]["crt"] == 0 and st["master"]["fbKey"] == 0 and st["master"]["tvSignal"] == 1 and st["master"]["tvVHold"] == 0, [diff(plain, back), st["master"]])
    # deck looks, one at a time on the paused clip
    looks = {}
    for k, v in (("palette", "2"), ("edges", "1"), ("halftone", "0.6"), ("dither", "0.6"), ("ledWall", "0.6"), ("ripple", "1"), ("spiral", "0.6"), ("glitch", "1"),
                 ("ascii", "0.3"), ("riso", "0.5"), ("warp", "0.8"), ("radialBlur", "0.8"), ("stretch", "0.45"), ("stretchGrid", "1"),
                 ("interference", "0.8"), ("grain", "1"), ("lumalines", "0.5"), ("scanMod", "0.5"), ("fisheye", "0.8"), ("photocopy", "0.6"), ("glow", "0.8"), ("rays", "0.8"), ("glass", "0.8"), ("rim", "0.8"), ("relief", "0.7"), ("colorCast", "0.6"),
                 ("drift", "1"), ("bump", "1"), ("hatch", "0.5"), ("tiles", "0.6"), ("lens", "1"), ("displace", "1")):
        await ctrl.evaluate(SET_PARAM, ["A", k, v]); await ctrl.wait_for_timeout(500)
        if k in ("drift", "bump", "hatch", "tiles", "lens", "displace"): await player.screenshot(path=os.path.join(OUT, f"look_{k}.png"))
        looks[k] = round(diff(plain, gray(await player.screenshot())), 2)
        # two looks move by themselves and pass through moments of doing little (the colours drift back together, the lens
        # crosses plain sky): judged by the most they do over a second and a half, not by one moment
        for _ in range(3 if k in ("drift", "bump") else 0):
            await player.wait_for_timeout(500); looks[k] = max(looks[k], round(diff(plain, gray(await player.screenshot())), 2))
        await ctrl.evaluate(SET_PARAM, ["A", k, "0"])
    # the screen grids layer: LED blocks alone, dots alone, then both
    grids = []
    for led, dots in (("0.7", "0"), ("0", "0.15"), ("0.7", "0.15")):
        await ctrl.evaluate(SET_PARAM, ["A", "ledWall", led]); await ctrl.evaluate(SET_PARAM, ["A", "halftone", dots]); await ctrl.wait_for_timeout(500)
        grids.append(gray(await player.screenshot()))
    check("LED wall and halftone layer instead of one replacing the other", min(diff(grids[2], grids[0]), diff(grids[2], grids[1])) > 1, [diff(grids[2], grids[0]), diff(grids[2], grids[1])])
    await ctrl.evaluate(SET_PARAM, ["A", "ledWall", "0"]); await ctrl.evaluate(SET_PARAM, ["A", "halftone", "0"])
    await ctrl.wait_for_timeout(500)
    check("each of the 32 deck looks changes the picture", min(looks.values()) > 1, looks)
    check("and leave it untouched when back at zero", diff(plain, gray(await player.screenshot())) < 0.3, diff(plain, gray(await player.screenshot())))
    for k, v in (("kaleido", "5"), ("hue", "90"), ("pixelate", "0.3")): await ctrl.evaluate(SET_PARAM, ["A", k, v])
    await ctrl.wait_for_timeout(600)
    fx = gray(await player.screenshot())
    check("deck effects change the player picture", diff(plain, fx) > 5, diff(plain, fx))
    st = await ctrl.evaluate(PLAYER_STATUS)
    check("stepped kaleido slider sends the step value (position 5 = 8 segments)", st["decks"]["A"]["params"]["kaleido"] == 8, st["decks"]["A"]["params"]["kaleido"])
    await ctrl.evaluate(CLICK_CMD, ["A", "play"]); await ctrl.evaluate(SET_MASTER, ["feedback", "0.95"]); await ctrl.evaluate(SET_MASTER, ["fbZoom", "1.05"]); await ctrl.wait_for_timeout(2000)
    fb = gray(await player.screenshot())
    check("feedback trail changes the picture", diff(fx, fb) > 5, diff(fx, fb))
    await ctrl.evaluate(SET_MASTER, ["feedback", "0"]); await ctrl.evaluate(SET_MASTER, ["strobe", "2"]); await ctrl.wait_for_timeout(300)
    shots = []
    for i in range(10):     # growing gaps, so the samples sweep the 0.5 s blink however long a screenshot takes
        shots.append(mean(gray(await player.screenshot()))); await player.wait_for_timeout(70 * i)
    check("strobe blinks the output", min(shots) < 2 and max(shots) > 10, shots)
    await ctrl.evaluate(SET_MASTER, ["strobe", "0"])
    # tempo: four taps half a second apart are 120 BPM; the strobe tied to it blinks by the beat with its slider at zero
    await ctrl.evaluate("document.querySelector('#tap').scrollIntoView({ block: 'center' })"); await ctrl.screenshot(path=os.path.join(OUT, "tempo.png"))
    await ctrl.click("#tap")      # the button itself, then three more taps timed inside the page: a click from here takes its own uneven time
    await ctrl.evaluate("new Promise((done) => { let t0 = 0, n = 0; const go = () => { if (!n) t0 = performance.now(); window.vjTempo.tap(); if (++n < 4) setTimeout(go, Math.max(0, t0 + n * 500 - performance.now())); else done(); }; setTimeout(go, 2100); })")
    bpm = float(await ctrl.evaluate("document.querySelector('#bpm').value"))
    await ctrl.evaluate("(() => { const el = document.querySelector('[data-master=strobeBeat]'); el.value = '1'; el.dispatchEvent(new Event('change', { bubbles: true })); el.dispatchEvent(new Event('input', { bubbles: true })); })()"); await ctrl.wait_for_timeout(300)
    shots = []
    for i in range(10):
        shots.append(mean(gray(await player.screenshot()))); await player.wait_for_timeout(60 * i)
    await ctrl.wait_for_timeout(2300); await ctrl.click("#tap"); await ctrl.wait_for_timeout(200)
    bpm2 = float(await ctrl.evaluate("document.querySelector('#bpm').value"))
    await ctrl.click("#bpm-double"); bpm3 = float(await ctrl.evaluate("document.querySelector('#bpm').value")); await ctrl.click("#bpm-half")
    check("four taps set the tempo, the strobe tied to it blinks by the beat, one tap alone leaves the tempo, double doubles it", abs(bpm - 120) < 6 and min(shots) < 2 and max(shots) > 10 and bpm2 == bpm and abs(bpm3 - 2 * bpm) < 0.2, [bpm, shots, bpm2, bpm3])
    await ctrl.evaluate("(() => { const el = document.querySelector('[data-master=strobeBeat]'); el.value = '0'; el.dispatchEvent(new Event('change', { bubbles: true })); el.dispatchEvent(new Event('input', { bubbles: true })); })()")
    await ctrl.evaluate(SET_MASTER, ["crossfade", "0.3"]); await ctrl.wait_for_timeout(500)
    op = await ctrl.evaluate("document.querySelector('#pvB').style.opacity")
    check("crossfader is linear for normal blend (B at 30 %)", abs(float(op) - 0.3) < 0.02, op)
    await ctrl.click(".deck[data-deck=A] .reset"); await ctrl.wait_for_timeout(300)
    st = await ctrl.evaluate(PLAYER_STATUS)
    p = st["decks"]["A"]["params"]
    check("reset fx returns kaleido, hue, pixelate, opacity, speed", p["kaleido"] == 0 and p["hue"] == 0 and p["pixelate"] == 0 and p["opacity"] == 1 and p["speed"] == 1, p)
    # generators: a shader as the deck's source, loaded from its own library tab
    await ctrl.evaluate(SET_MASTER, ["crossfade", "0"])
    await ctrl.click(".tabs button[data-tab=gen]")
    try:
        await ctrl.wait_for_function("document.querySelectorAll('#results .card').length === 59 && [...document.querySelectorAll('#results .card img')].every(i => i.src.startsWith('data:') || (i.src.includes('/vendor/butterchurn/thumbs/') && (i.loading === 'lazy' || i.naturalWidth > 0)))", timeout=60000)
        listed = True
    except Exception:
        listed = False
    check("generators tab lists the seventeen generators, MilkDrop's 29 presets and the thirteen from ISF shaders, all with pictures", listed, await ctrl.evaluate("[...document.querySelectorAll('#results .card')].filter(c => !c.querySelector('img').src).map(c => c.dataset.key)"))
    await ctrl.screenshot(path=os.path.join(OUT, "generators.png"))
    # the ones made from ISF shaders: each compiles and draws something (many are still pictures), and its first slider changes it
    isf = {}
    for key in await ctrl.evaluate("[...document.querySelectorAll('#results .card')].map(c => c.dataset.key).filter(k => k.startsWith('gen:isf-'))"):
        await ctrl.evaluate(f"document.querySelector(\"#results .card[data-key='{key}'] button[data-deck=A]\").click()"); await ctrl.wait_for_timeout(600)
        a = gray(await player.screenshot())
        # its first slider, moved well away from where it rests (not to an end: a turn or a shift comes round to the same picture there)
        await ctrl.evaluate("(() => { const i = document.querySelector('.deck[data-deck=A] .gen-x input[type=range]'); const lo = parseFloat(i.min), span = parseFloat(i.max) - lo, at = (parseFloat(i.value) - lo) / span; i.value = lo + span * (Math.abs(at - 0.37) > Math.abs(at - 0.71) ? 0.37 : 0.71); i.dispatchEvent(new Event('input', { bubbles: true })); })()"); await ctrl.wait_for_timeout(350)
        b = gray(await player.screenshot())
        isf[key[8:]] = [max(a), round(diff(a, b), 2)]
    check("every ISF generator draws a picture on the player and answers its first slider", all(m > 40 and d > 0.05 for m, d in isf.values()) and len(isf) == 13, isf)
    gens = {}
    for g in ("tunnel", "starfield", "grid", "bars", "nebula", "fractalgrid", "moire", "rug", "ridges", "rosette", "houndstooth", "keffiyeh", "moquette", "logo", "text", "flight", "plasma"):
        await ctrl.evaluate(f"document.querySelector(\"#results .card[data-key='gen:{g}'] button[data-deck=A]\").click()"); await ctrl.wait_for_timeout(700)
        a = gray(await player.screenshot()); await ctrl.wait_for_timeout(800); b = gray(await player.screenshot())
        gens[g] = [max(a), diff(a, b)]
    st = await ctrl.evaluate(PLAYER_STATUS)
    dA = st["decks"]["A"]
    check("every generator draws a moving picture on the player", all(m > 60 and d > 0.05 for m, d in gens.values()) and dA["mode"] == "gl" and not dA["error"] and dA["meta"]["key"] == "gen:plasma", [gens, dA["mode"], dA["error"]])
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(500)
    p1 = gray(await player.screenshot()); await ctrl.wait_for_timeout(500); p2 = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "genA", "0.95"]); await ctrl.wait_for_timeout(400)
    p3 = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "kaleido", "5"]); await ctrl.wait_for_timeout(400)
    p4 = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "kaleido", "0"])
    ui = await ctrl.evaluate("() => { const d = document.querySelector('.deck[data-deck=A]'); return {row: !d.querySelector('.gen-params').classList.contains('hidden'), label: d.querySelector('.gen-label').textContent, text: !d.querySelector('.gen-text').classList.contains('hidden'), scrub: d.querySelector('.scrub').disabled, rowB: !document.querySelector('.deck[data-deck=B] .gen-params').classList.contains('hidden')}; }")
    check("a paused generator holds still, its slider and a deck look change it, and the deck shows its controls",
          diff(p1, p2) < 0.3 and diff(p2, p3) > 1 and diff(p3, p4) > 1 and ui == {"row": True, "label": "scale", "text": False, "scrub": True, "rowB": False}, [diff(p1, p2), diff(p2, p3), diff(p3, p4), ui])
    await ctrl.evaluate("document.querySelector(\"#results .card[data-key='gen:text'] button[data-deck=A]\").click()"); await ctrl.wait_for_timeout(700)
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(400)
    t1 = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "genText", "HELLO WORLD 123"]); await ctrl.wait_for_timeout(500)
    t2 = gray(await player.screenshot())
    st = await ctrl.evaluate(PLAYER_STATUS)
    shown = await ctrl.evaluate("!document.querySelector('.deck[data-deck=A] .gen-text').classList.contains('hidden')")
    check("the text generator shows its text box and draws what is typed", diff(t1, t2) > 0.5 and shown and st["decks"]["A"]["params"]["genText"] == "HELLO WORLD 123", [diff(t1, t2), shown])
    # a generator's further settings: rows under its three sliders, each kind its own control, all reaching the player
    pick = lambda g: ctrl.evaluate(f"document.querySelector(\"#results .card[data-key='gen:{g}'] button[data-deck=A]\").click()")
    rows = "[...document.querySelectorAll('.deck[data-deck=A] .gen-x [data-param]')].map((i) => [i.dataset.param, i.tagName === 'SELECT' ? 'select' : i.type])"
    setv = "([k, v]) => { const i = document.querySelector('.deck[data-deck=A] [data-param=' + k + ']'); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); }"
    await pick("isf-truchet-tile"); await ctrl.wait_for_timeout(900)
    r1 = await ctrl.evaluate(rows); g0 = gray(await player.screenshot())
    three = "document.querySelector('.deck[data-deck=A] [data-param=genA]').closest('label').classList.contains('hidden')"
    no3 = await ctrl.evaluate(three)
    await ctrl.evaluate(setv, ["g_color1", "#ff0000"]); await ctrl.wait_for_timeout(400); g1 = gray(await player.screenshot())
    await ctrl.evaluate(setv, ["g_lineMode", "1"]); await ctrl.wait_for_timeout(400); g2 = gray(await player.screenshot())
    lst = await ctrl.evaluate("window.vjFx.list('A')")
    await ctrl.evaluate("window.vjFx.nudge('A', 'g_color1', 40)"); await ctrl.wait_for_timeout(400)
    hue = await ctrl.evaluate("document.querySelector('.deck[data-deck=A] [data-param=g_color1]').value"); g3 = gray(await player.screenshot())
    await ctrl.screenshot(path=os.path.join(OUT, "gen_settings.png"))
    check("an ISF generator shows all its settings as one list, shape and motion first and colours after, without the three fixed sliders; each changes the picture, and the knobs' list is the same list",
          r1 == [["g_tSize", "range"], ["g_nSeed", "range"], ["g_lineMode", "range"], ["g_color2", "color"], ["g_color1", "color"]] and no3 and diff(g0, g1) > 1 and diff(g1, g2) > 1
          and lst[:6] == ["g_tSize", "g_nSeed", "g_lineMode", "g_color2", "g_color1", "opacity"],
          [r1, no3, diff(g0, g1), diff(g1, g2), lst[:7]])
    check("a knob on a colour turns its hue (red, 120 degrees on, is green) and the picture follows", hue == "#00ff00" and diff(g2, g3) > 1, [hue, diff(g2, g3)])
    await pick("isf-grid-warp"); await ctrl.wait_for_timeout(900)
    r2 = await ctrl.evaluate(rows); stale = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["params"]
    w0 = gray(await player.screenshot())
    await ctrl.evaluate(setv, ["g_centerX", "0.2"]); await ctrl.evaluate("(() => { const i = document.querySelector('.deck[data-deck=A] [data-param=g_majorDivisions]'); i.value = '12'; i.dispatchEvent(new Event('change', { bubbles: true })); })()"); await ctrl.wait_for_timeout(500)
    w1 = gray(await player.screenshot())
    check("another generator brings its own settings (a point as two sliders, choices as dropdowns) and lets the last one's go",
          [k for k, t in r2] == ["g_radius", "g_majorDivisions", "g_majorDivisionLineWidth", "g_square", "g_minorHDivisions", "g_minorVDivisions", "g_level", "g_centerX", "g_centerY", "g_bgColor", "g_lineColor"] and dict(r2)["g_majorDivisions"] == "select"
          and "g_color1" not in await ctrl.evaluate("Object.keys(JSON.parse(localStorage.getItem('vj-elato-controller') || '{}').decks?.A?.params || {})") and diff(w0, w1) > 0.5, [r2, diff(w0, w1)])
    await pick("houndstooth"); await ctrl.wait_for_timeout(900)
    r3 = await ctrl.evaluate(rows); h0 = gray(await player.screenshot())
    await ctrl.evaluate(setv, ["g_xCloth", "#2030ff"]); await ctrl.wait_for_timeout(400); h1 = gray(await player.screenshot())
    has3 = not await ctrl.evaluate(three)
    await pick("tunnel"); await ctrl.wait_for_timeout(700)
    order = await ctrl.evaluate("[...document.querySelectorAll('.deck[data-deck=A] .gen-params [data-param]')].filter((i) => i.offsetParent).map((i) => i.dataset.param)")
    looks_ = await ctrl.evaluate("[...document.querySelectorAll('.deck[data-deck=A] .gen-params label, .master-params label')].filter((l) => l.offsetParent && l.querySelector('input[type=range], select, input[type=color]')).map((l) => [Math.round(l.getBoundingClientRect().height), getComputedStyle(l).borderRadius, !!l.querySelector('.pname')])")
    await pick("isf-worley-cells"); await ctrl.wait_for_timeout(900); await ctrl.screenshot(path=os.path.join(OUT, "gen_rows.png"))
    looks_ += await ctrl.evaluate("[...document.querySelectorAll('.deck[data-deck=A] .gen-params label')].filter((l) => l.offsetParent).map((l) => [Math.round(l.getBoundingClientRect().height), getComputedStyle(l).borderRadius, !!l.querySelector('.pname')])")
    check("every generator is laid out alike (shape, then its colour slider and colour settings), and every row is the same bar whatever it sets",
          order == ["genA", "genB", "g_xRings", "genC"] and len(looks_) > 20 and all(r == [22, "11px", True] for r in looks_), [order, sorted(set(map(str, looks_)))])
    await pick("houndstooth"); await ctrl.wait_for_timeout(700)
    check("our own generators keep their three sliders and have further settings too: houndstooth's cloth colour", r3 == [["g_xCloth", "color"]] and has3 and diff(h0, h1) > 1, [r3, has3, diff(h0, h1)])
    # cross effects: the other deck acting on this one. Deck B still holds a stream the browser cannot read: they are greyed out
    off = "document.querySelector('.deck[data-deck=A] [data-param=crossKey]').disabled"
    await pick("tunnel"); await ctrl.wait_for_timeout(900)
    greyed = await ctrl.evaluate(off)
    await ctrl.evaluate("document.querySelector(\"#results .card[data-key='gen:bars'] button[data-deck=B]\").click()"); await ctrl.wait_for_timeout(1500)
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.evaluate(CLICK_CMD, ["B", "pause"]); await ctrl.evaluate(SET_MASTER, ["crossfade", "0"]); await ctrl.wait_for_timeout(900)
    usable = not await ctrl.evaluate(off)
    c0 = gray(await player.screenshot()); cross = {}
    # deck B is faded out entirely and has no pane on the player: it is drawn all the same while deck A reads it
    for k, v in (("crossKey", "0.5"), ("crossKey", "-0.5"), ("crossPush", "1"), ("crossTint", "1")):
        await ctrl.evaluate(SET_PARAM, ["A", k, v]); await ctrl.wait_for_timeout(500)
        shot = await player.screenshot(); g = gray(shot)
        if k == "crossTint": open(os.path.join(OUT, "cross_tint.png"), "wb").write(shot)
        cross[k + v] = [round(diff(c0, g), 2), round(mean(g) / max(mean(c0), 1), 2)]
        await ctrl.evaluate(SET_PARAM, ["A", k, "0"])
    await ctrl.wait_for_timeout(400); c1 = gray(await player.screenshot())
    check("the other deck cuts, pushes and tints this one though it is faded out itself; the cut shows part of the picture, the bright part or the dark; at rest nothing is changed",
          greyed and usable and all(d > 1 for d, _ in cross.values()) and 0.1 < cross["crossKey0.5"][1] < 0.92 and 0.1 < cross["crossKey-0.5"][1] < 0.92 and diff(c0, c1) < 0.5,
          [greyed, usable, cross, diff(c0, c1)])
    # transition mosh: deck A's still picture carried along by deck B's movement, deck B itself faded out
    await pick("bars"); await ctrl.wait_for_timeout(700)
    await ctrl.evaluate("document.querySelector(\"#results .card[data-key='gen:tunnel'] button[data-deck=B]\").click()"); await ctrl.wait_for_timeout(1200)
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(700)
    m0 = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "crossMosh", "1"]); await ctrl.wait_for_timeout(2500)
    shot = await player.screenshot(); m1 = gray(shot); open(os.path.join(OUT, "mosh.png"), "wb").write(shot)
    await ctrl.wait_for_timeout(700); m2 = gray(await player.screenshot())
    await ctrl.evaluate(CLICK_CMD, ["B", "pause"]); await ctrl.wait_for_timeout(900)
    m3 = gray(await player.screenshot()); await ctrl.wait_for_timeout(700); m4 = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "crossMosh", "0"]); await ctrl.wait_for_timeout(500); m5 = gray(await player.screenshot())
    check("transition mosh: a still picture is carried along by the other deck's movement and keeps moving, holds where it is when the other deck stops, and is itself again when the mosh is off",
          diff(m0, m1) > 1 and diff(m1, m2) > 0.2 and diff(m3, m4) < 0.2 and diff(m0, m3) > 1 and diff(m0, m5) < 0.5, [diff(m0, m1), diff(m1, m2), diff(m3, m4), diff(m0, m3), diff(m0, m5)])
    # bloom: the last movement goes on being applied though the other deck has stopped (deck B is paused here, deck A a paused test card)
    await ctrl.evaluate(CLICK_CMD, ["B", "play"]); await ctrl.evaluate(SET_PARAM, ["A", "crossMosh", "1"]); await ctrl.wait_for_timeout(450)          # briefly: under the tunnel the card soon melts to flat colour, where movement no longer shows
    await ctrl.evaluate(SET_PARAM, ["A", "crossMoshBloom", "1"]); await ctrl.wait_for_timeout(200)
    await ctrl.evaluate(CLICK_CMD, ["B", "pause"]); await ctrl.wait_for_timeout(400)
    b1 = gray(await player.screenshot()); await ctrl.wait_for_timeout(700); b2 = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "crossMoshBloom", "0"]); await ctrl.wait_for_timeout(700)
    b3 = gray(await player.screenshot()); await ctrl.wait_for_timeout(700); b4 = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "crossMosh", "0"])
    check("mosh bloom keeps the picture pouring after the other deck has stopped, and without it the picture holds", diff(b1, b2) > 0.1 and diff(b3, b4) < 0.03, [diff(b1, b2), diff(b3, b4)])
    # melt: the picture carried by its own movement. It needs no other deck: with deck B a stream the browser cannot read, it stays usable while the cross effects grey out
    await pick("tunnel"); await ctrl.wait_for_timeout(700)
    await ctrl.evaluate("(() => { const i = document.querySelector('.deck[data-deck=A] [data-param=crossMoshBy]'); i.value = 'self'; i.dispatchEvent(new Event('change', { bubbles: true })); })()")
    await load_url(ctrl, "B", DESTOCKD_STREAM); await ctrl.wait_for_timeout(1200)
    avail = await ctrl.evaluate("['crossMosh', 'crossMoshBlock', 'crossMoshBy', 'crossKey'].map((k) => document.querySelector('.deck[data-deck=A] [data-param=' + k + ']').disabled)")
    await ctrl.evaluate(SET_PARAM, ["A", "crossMosh", "1"]); await ctrl.wait_for_timeout(2200)
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(700)
    shot = await player.screenshot(); s1 = gray(shot); open(os.path.join(OUT, "melt.png"), "wb").write(shot)
    await ctrl.wait_for_timeout(600); s2 = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "crossMosh", "0"]); await ctrl.wait_for_timeout(500); s3 = gray(await player.screenshot())
    check("melt: a deck's picture carried by its own movement differs from the frame it would show, holds when the deck is paused, and works beside a stream that greys the cross effects out",
          avail == [False, False, False, True] and diff(s1, s3) > 1 and diff(s1, s2) < 0.2, [avail, diff(s1, s3), diff(s1, s2)])
    await ctrl.evaluate("document.querySelector('.deck[data-deck=A] .reset').click()"); await ctrl.wait_for_timeout(300)
    by = await ctrl.evaluate("document.querySelector('.deck[data-deck=A] [data-param=crossMoshBy]').value")
    check("reset fx puts the mosh back to the other deck's movement", by == "other", by)
    # MilkDrop: drawn by its own library on the player only, fetched when first used; the preview shows a card
    asked = []
    ctx.on("request", lambda r: asked.append(r.url.rsplit("/", 1)[-1]) if "/vendor/" in r.url and r.url.endswith(".js") else None)          # the library itself; the cards' pictures are plain files
    await ctrl.click(".tabs button[data-tab=gen]"); await ctrl.wait_for_selector("#results .card[data-key='gen:milkdrop:5']")          # the melt check above left the URL tab open
    early = await player.evaluate("[!!window.butterchurn, window.vjMilk.live()]")
    # the filter in Generators: built in, MilkDrop, ISF
    counts = []
    for v in ("own", "milk", "isf", "all"):
        await ctrl.evaluate("(v) => { const f = document.querySelector('#filter'); f.value = v; f.dispatchEvent(new Event('change', { bubbles: true })); }", v); await ctrl.wait_for_timeout(300)
        counts.append(await ctrl.evaluate("document.querySelectorAll('#results .card').length"))
    thumb = await ctrl.evaluate("fetch(document.querySelector(\"#results .card[data-key='gen:milkdrop:5'] img\").src).then((r) => r.ok && r.headers.get('content-type'))")
    check("the Generators tab filters to built in, MilkDrop and ISF, and a MilkDrop card's picture is a file drawn ahead of time", counts == [16, 29, 13, 58] and thumb == "image/jpeg", [counts, thumb])
    await pick("milkdrop:5")
    await player.wait_for_function("window.vjMilk.live() === 1 && !!window.butterchurn", timeout=40000); await ctrl.wait_for_timeout(2500)
    k1 = gray(await player.screenshot()); await ctrl.wait_for_timeout(800); k2shot = await player.screenshot(); k2 = gray(k2shot)
    open(os.path.join(OUT, "milkdrop.png"), "wb").write(k2shot)
    rows_m = await ctrl.evaluate(rows)
    await ctrl.evaluate("(() => { const i = document.querySelector('.deck[data-deck=A] [data-param=g_mBlend]'); i.value = 0; i.dispatchEvent(new Event('input', { bubbles: true })); })()")
    await pick("milkdrop:11"); await ctrl.wait_for_timeout(1500)          # another preset's card on a deck that shows MilkDrop: the preset changes, nothing is loaded anew
    k3 = gray(await player.screenshot())
    same = await ctrl.evaluate("[document.querySelector('.deck[data-deck=A] [data-param=g_mPreset]').value, document.querySelector('.deck[data-deck=A] .title').textContent]") + [await player.evaluate("window.vjMilk.live()")]
    here = await ctrl.evaluate("[!!window.butterchurn, document.querySelector('.pane[data-pane=A] .badge').textContent]")
    check("MilkDrop loads its library only when picked, draws a moving picture on the player, and another preset is another picture; the controller's page does not load it",
          early == [False, 0] and max(k1) > 40 and diff(k1, k2) > 0.3 and diff(k2, k3) > 2 and same == ["11", "MilkDrop", 1] and [k for k, t in rows_m] == ["g_mPreset", "g_mBlend", "g_mEvery"] and here[0] is False and sorted(set(asked)) == ["butterchurn.min.js", "butterchurnPresetsMinimal.min.js"],
          [early, max(k1), diff(k1, k2), diff(k2, k3), same, rows_m, here, sorted(set(asked))])
    await pick("plasma"); await ctrl.wait_for_timeout(1200)
    check("a deck that loads something else lets its MilkDrop go", await player.evaluate("window.vjMilk.live()") == 0, await player.evaluate("window.vjMilk.live()"))
    await ctrl.screenshot(path=os.path.join(OUT, "smoke_controller.png"))
    await player.screenshot(path=os.path.join(OUT, "smoke_player.png"))
    # a video shown by CSS (not readable by WebGL) is cut off at the output pane, however it is turned or zoomed
    clip = await ctrl.evaluate("(() => { const b = document.querySelector('#pvB').parentElement, r = b.getBoundingClientRect(), o = document.querySelector('.pane[data-pane=out]').getBoundingClientRect(); return [b.className, getComputedStyle(b).overflow, Math.abs(r.left - o.left) + Math.abs(r.top - o.top) + Math.abs(r.width - o.width) + Math.abs(r.height - o.height)]; })()")
    check("the preview's CSS videos sit in a box that cuts them off at the output pane", clip[0] == "css-clip" and clip[1] == "hidden" and clip[2] < 2, clip)
    # a second player window: the controller says so, keeps following the first, and forgets it once closed
    pill = "document.querySelector('#player-status').textContent"
    second = await ctx.new_page(); await second.goto(BASE + "player.html"); await ctrl.wait_for_timeout(1500)
    two = await ctrl.evaluate(pill)
    badge = await ctrl.evaluate("document.querySelector('.pane[data-pane=A] .badge').className")
    await second.close(); await ctrl.wait_for_timeout(3000)
    one = await ctrl.evaluate(pill)
    check("two player windows are named on the pill, and it is back to one when the second closes", two == "2 players open" and one == "player connected" and "error" not in badge, [two, one, badge])

async def reload(ctx, check, logs):
    player, ctrl = await open_pages(ctx, logs)
    await load_url(ctrl, "A", BASE + "test.mp4")
    await load_url(ctrl, "B", DESTOCKD_STREAM)
    await ctrl.evaluate(SET_PARAM, ["A", "hue", "90"]); await ctrl.evaluate(SET_MASTER, ["feedback", "0.8"]); await ctrl.evaluate(SET_MASTER, ["crossfade", "0.3"])
    await ctrl.wait_for_timeout(3000)
    pa = await player.evaluate("document.getElementById('deckA').currentTime")
    await ctrl.reload()
    await ctrl.wait_for_function("document.querySelector('#player-status').textContent.includes('connected')")
    await ctrl.wait_for_timeout(3500)
    r = await ctrl.evaluate("() => ({titles:[...document.querySelectorAll('.deck .title')].map(e=>e.textContent), hue:document.querySelector('.deck[data-deck=A] [data-param=hue]').value, fb:document.querySelector('[data-master=feedback]').value, xf:document.querySelector('#crossfade').value, pvA:document.querySelector('#pvA').currentTime, pvB:document.querySelector('#pvB').currentTime})")
    pa2 = await player.evaluate("document.getElementById('deckA').currentTime")
    check("controller reload restores clips and settings", r["titles"] == ["test.mp4", "shot_026.mp4"] and r["hue"] == "90" and r["fb"] == "0.8" and r["xf"] == "0.3", r)
    await player.wait_for_timeout(1000)
    pa2b = await player.evaluate("document.getElementById('deckA').currentTime")
    check("controller reload leaves the player playing", pa2b != pa2 and not await player.evaluate("document.getElementById('deckA').paused"), f"{pa:.1f} -> {pa2:.1f} -> {pa2b:.1f} (the 14 s clip may have looped)")
    # the preview is nudged to the player at most every 2 s, and the 14 s clip loops, so sample
    # for a few seconds rather than once
    synced, pair = False, None
    for _ in range(8):
        pv = await ctrl.evaluate("document.querySelector('#pvA').currentTime")
        pl = await player.evaluate("document.getElementById('deckA').currentTime")
        pair = (pv, pl)
        if abs(pv - pl) < 1.2 and r["pvB"] > 0: synced = True; break
        await ctrl.wait_for_timeout(1000)
    check("previews resume after controller reload", synced, f"preview {pair[0]:.1f} vs player {pair[1]:.1f}")
    await player.reload()
    # with safe loading the clip is on screen only once it can play at the resumed position
    await ctrl.wait_for_function("""() => new Promise(res => { const bc=new BroadcastChannel('vj-elato'); bc.onmessage=e=>{ if(e.data.type==='status'){ const a=e.data.decks.A; if (a.meta && !a.loading && a.ready) { res(true); bc.close(); } } }; setTimeout(() => { res(false); bc.close(); }, 900); })""", timeout=60000, polling=1000)
    await player.wait_for_timeout(500)
    st = await ctrl.evaluate(PLAYER_STATUS)
    pa3 = await player.evaluate("document.getElementById('deckA').currentTime")
    check("player reload resumes clips, settings and position", st["decks"]["A"]["mode"] == "gl" and st["decks"]["A"]["params"]["hue"] == 90 and st["master"]["feedback"] == 0.8 and min(abs(pa3 - pa2), (st["decks"]["A"]["duration"] or 99) - abs(pa3 - pa2)) < 6, f"{pa2:.1f} -> {pa3:.1f} (the clip loops at {st['decks']['A']['duration']:.1f})")
    # both pages started afresh, the player first (a browser reopening its tabs): the player holds nothing,
    # and the controller must give it the saved set rather than adopt its emptiness
    await ctrl.close()
    await player.reload(); await player.wait_for_timeout(2500)
    ctrl = await ctx.new_page()
    ctrl.on("pageerror", lambda e: logs.append(("controller", "pageerror", str(e)[:300])))
    await ctrl.goto(BASE + "controller.html")
    try:
        await ctrl.wait_for_function("""() => new Promise(res => { const bc=new BroadcastChannel('vj-elato'); bc.onmessage=e=>{ if(e.data.type==='status'){ const a=e.data.decks.A; if (a.meta && !a.loading && a.ready) { res(true); bc.close(); } } }; setTimeout(() => res(false), 15000); })""", timeout=20000)
    except Exception: pass
    await ctrl.wait_for_timeout(800)
    st = await ctrl.evaluate(PLAYER_STATUS)
    label = await ctrl.evaluate("document.querySelector('.deck[data-deck=A] .mode').textContent")
    check("a player opened before the controller, holding nothing, gets the saved clips and settings", bool(st["decks"]["A"]["meta"]) and st["decks"]["A"]["mode"] == "gl" and st["decks"]["A"]["params"]["hue"] == 90 and st["master"]["feedback"] == 0.8 and label == "webgl", {"meta": bool(st["decks"]["A"]["meta"]), "mode": st["decks"]["A"]["mode"], "hue": st["decks"]["A"]["params"]["hue"], "label": label})

async def crop(ctx, check, logs):
    player, ctrl = await open_pages(ctx, logs)
    await load_url(ctrl, "A", BASE + "test.mp4"); await ctrl.wait_for_timeout(1500)
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(500)
    plain = gray(await player.screenshot())
    await ctrl.click(".deck[data-deck=A] .bars"); await ctrl.wait_for_timeout(400)
    contain = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "fit", "cover"]); await ctrl.wait_for_timeout(400)
    cover = gray(await player.screenshot())
    check("4:3 bars button sets 12.5 % side crop", (await ctrl.evaluate("document.querySelector('.deck[data-deck=A] [data-param=cropX]').parentElement.querySelector('output').value")) == "12.5%")
    check("cover differs from contain once bars are cropped", diff(contain, cover) > 10, diff(contain, cover))

async def proxy(ctx, check, logs):
    import urllib.request
    info = json.load(urllib.request.urlopen(BASE + "proxy/info", timeout=10))
    check("server advertises the proxy", info.get("proxy") is True and info["cache"]["enabled"], info.get("cache"))
    player, ctrl = await open_pages(ctx, logs)
    check("controller shows the proxy status", await ctrl.evaluate("!document.querySelector('#proxy-status').classList.contains('hidden')"))
    await load_url(ctrl, "A", DESTOCKD_STREAM); await ctrl.wait_for_timeout(2500)
    st = await ctrl.evaluate(PLAYER_STATUS)
    badge = await ctrl.evaluate("document.querySelector('.pane[data-pane=A] .badge').textContent")
    check("Destockd stream through the proxy plays on WebGL", st["decks"]["A"]["mode"] == "gl" and not st["decks"]["A"]["error"] and (st["decks"]["A"]["duration"] or 0) > 1, f"mode={st['decks']['A']['mode']} badge={badge}")
    cached = None
    for _ in range(40):
        lst = json.load(urllib.request.urlopen(BASE + "proxy/list", timeout=10))["entries"]
        cached = next((e for e in lst if e["url"] == DESTOCKD_STREAM), None)
        if cached: break
        await ctrl.wait_for_timeout(1500)
    site = os.path.join(SITE, "vj-elato")
    on_disk = cached and os.path.getsize(os.path.join(site, "clips", cached["file"])) == cached["bytes"]
    check("fetch on play cached the whole clip on the stick", bool(cached) and on_disk, cached and f"{cached['file']} {cached['bytes']} bytes")
    info = json.load(urllib.request.urlopen(BASE + "proxy/info", timeout=10))
    check("cache usage is reported", info["cache"]["used"] > 0 and info["cache"]["count"] >= 1, f"{info['cache']['used']} bytes, {info['cache']['count']} clips")
    await load_url(ctrl, "B", DESTOCKD_STREAM); await ctrl.wait_for_timeout(1500)
    st = await ctrl.evaluate(PLAYER_STATUS)
    check("second play is served from the cache and still WebGL", st["decks"]["B"]["mode"] == "gl" and (st["decks"]["B"]["duration"] or 0) > 1)
    await ctrl.evaluate("fetch('proxy/settings', {method:'POST', body: JSON.stringify({fetchOnPlay:false})})"); await ctrl.wait_for_timeout(500)
    info = json.load(urllib.request.urlopen(BASE + "proxy/info", timeout=10))
    check("fetch-on-play toggle reaches the server", info["fetchOnPlay"] is False)
    # keep: the cached clip is moved into the clips folder, a clip that is not cached is downloaded there
    def keep_job(url):
        return json.load(urllib.request.urlopen(BASE + "stick/keep?url=" + urllib.parse.quote(url, safe=""), timeout=10))
    req = urllib.request.Request(BASE + "stick/keep", data=json.dumps({"url": DESTOCKD_STREAM, "title": "test", "source": "destockd"}).encode(), method="POST")
    job = json.load(urllib.request.urlopen(req, timeout=20))
    for _ in range(30):
        if job.get("state") != "working": break
        await ctrl.wait_for_timeout(500); job = keep_job(DESTOCKD_STREAM)
    lib = os.path.join(site, "clips")
    moved = job.get("state") == "done" and job.get("how") == "moved from the cache" and os.path.isfile(os.path.join(lib, job["file"])) and job["file"].startswith("destockd/")
    still_cached = any(e["url"] == DESTOCKD_STREAM for e in json.load(urllib.request.urlopen(BASE + "proxy/list", timeout=10))["entries"])
    idx = json.load(urllib.request.urlopen(BASE + "stick/index", timeout=10))
    check("keep moves a cached clip out of the cache into the clips folder and the library lists it as kept", moved and not still_cached and any(e.get("kept") and e["url"] == DESTOCKD_STREAM for e in idx["cache"]), job)
    await load_url(ctrl, "A", DESTOCKD_STREAM); await ctrl.wait_for_timeout(1500)
    st = await ctrl.evaluate(PLAYER_STATUS)
    badge = await ctrl.evaluate("document.querySelector('.pane[data-pane=A] .badge').textContent")
    # (the controller was not told, so it still asks the proxy, which now answers from the kept file)
    check("the kept clip still plays on WebGL though the cache no longer has it", st["decks"]["A"]["mode"] == "gl" and not st["decks"]["A"]["error"] and (st["decks"]["A"]["duration"] or 0) > 1, f"mode={st['decks']['A']['mode']} badge={badge}")
    # through the card's button, on the first catalog clip that is not local yet
    await ctrl.click(".tabs button[data-tab=destockd]"); await ctrl.fill("#search", "")
    await ctrl.wait_for_function("document.querySelectorAll('#results .card').length > 20")
    n = await ctrl.evaluate("[...document.querySelectorAll('#results .card')].findIndex(c => !c.querySelector('.local'))")
    name = await ctrl.evaluate("(n) => document.querySelectorAll('#results .card')[n].querySelector('.sub').textContent", n)
    await ctrl.hover(f"#results .card >> nth={n}"); await ctrl.click(f"#results .card >> nth={n} >> button.keep")
    try:
        await ctrl.wait_for_function("(n) => { const c = document.querySelectorAll('#results .card')[n]; return c && c.querySelector('.local') && !c.querySelector('button.keep'); }", arg=n, timeout=90000)
        local = True
    except Exception:
        local = False
    kept = json.load(open(os.path.join(lib, "vj-elato-kept.json"), encoding="utf-8"))["clips"] if os.path.isfile(os.path.join(lib, "vj-elato-kept.json")) else {}
    files = [e["file"] for e in kept.values()]
    check("the card's keep button downloads a clip into the clips folder and the card turns local", local and len(kept) == 2 and all(os.path.isfile(os.path.join(lib, f)) for f in files), {"card": name, "local": local, "files": files})

YOUTUBE_TEST = "https://www.youtube.com/watch?v=aqz-KE-bpKQ"     # Big Buck Bunny, Blender Foundation, CC-BY

async def youtube(ctx, check, logs):
    import urllib.request
    info = json.load(urllib.request.urlopen(BASE + "proxy/info", timeout=10))
    if not info.get("youtube"):
        print("  skip: no yt-dlp on this machine"); return
    player, ctrl = await open_pages(ctx, logs)
    await ctrl.click(".tabs button[data-tab=url]")
    await ctrl.fill("#url-input", YOUTUBE_TEST); await ctrl.click("#url-load-a")
    await ctrl.wait_for_function("/\d+p\d*|YouTube:/.test(document.querySelector('#url-status').textContent)", timeout=200000)
    status = await ctrl.evaluate("document.querySelector('#url-status').textContent")
    import re
    check("yt-dlp resolves the video (title, height and link speed shown)", "Big Buck Bunny" in status and re.search(r"\d+p\d*", status) is not None and "link" in status, status)
    await ctrl.wait_for_function(DECK_READY, arg="A", timeout=120000); await ctrl.wait_for_timeout(2500)
    st = await ctrl.evaluate(PLAYER_STATUS)
    check("YouTube video plays through the proxy on WebGL", st["decks"]["A"]["mode"] == "gl" and not st["decks"]["A"]["error"] and (st["decks"]["A"]["duration"] or 0) > 60, f"mode={st['decks']['A']['mode']} dur={st['decks']['A']['duration']} err={st['decks']['A']['error']}")
    check("thumbnail comes from YouTube", "ytimg.com" in (await ctrl.evaluate("document.querySelector('.pane[data-pane=A] img').src")))

async def adapt(ctx, check, logs):
    """Runs against a server started with --fake-speed youtube=1.2: the pick must drop below 720p."""
    import urllib.request
    info = json.load(urllib.request.urlopen(BASE + "proxy/info", timeout=10))
    if not info.get("youtube"):
        print("  skip: no yt-dlp on this machine"); return
    check("server reports the (faked) link speed", info.get("speed", {}).get("youtube") == 1.2, info.get("speed"))
    r = json.load(urllib.request.urlopen(BASE + "proxy/resolve?url=" + urllib.parse.quote(YOUTUBE_TEST, safe=""), timeout=200))
    check("a 1.2 Mbps link gets a rendition below 720p", "error" not in r and r["height"] < 720 and r["tbr"] * 1000 * 2 <= 1.2e6 + 1, {k: r.get(k) for k in ("height", "fps", "tbr", "speedMbps", "stall", "error")})

async def stick(ctx, check, logs):
    """The server lists the stick: no folder picker, clips play as same-origin URLs, stars save on the stick."""
    import urllib.request
    idx = json.load(urllib.request.urlopen(BASE + "stick/index", timeout=10))
    check("stick/index lists the test clip", any(f["path"] == "stick-test.mp4" for f in idx["files"]) and os.path.normcase(idx["root"]) == os.path.normcase(os.path.join(SITE, "vj-elato", "clips")), [f["path"] for f in idx["files"]][:3])
    player, ctrl = await open_pages(ctx, logs)
    await ctrl.wait_for_function("document.querySelector('#folder-status').textContent.includes('clips')", timeout=20000)
    status = await ctrl.evaluate("document.querySelector('#folder-status').textContent")
    check("library comes from the server without a picker", status.startswith("stick") and await ctrl.evaluate("document.querySelector('#pick-folder').classList.contains('hidden')"), status)
    await ctrl.click(".tabs button[data-tab=stick]")
    await ctrl.fill("#search", "stick-test")                 # the proxy scenario may have left cached clips on this stick
    await ctrl.wait_for_function("document.querySelectorAll('#results .card').length === 1")
    await ctrl.wait_for_timeout(1500)
    thumb = await ctrl.evaluate("document.querySelector('#results .card img').src")
    check("stick clip without a sibling image gets a grabbed-frame thumbnail", thumb.startswith("blob:"), thumb[:40])
    await ctrl.evaluate("document.querySelector('#results .card button[data-deck=A]').click()")
    await ctrl.wait_for_function(DECK_READY, arg="A"); await ctrl.wait_for_timeout(1500)
    st = await ctrl.evaluate(PLAYER_STATUS)
    badge = await ctrl.evaluate("document.querySelector('.pane[data-pane=A] .badge').textContent")
    check("stick clip plays via the server URL on WebGL with the stick badge", st["decks"]["A"]["mode"] == "gl" and badge.startswith("stick"), f"mode={st['decks']['A']['mode']} badge={badge}")
    await ctrl.hover("#results .card >> nth=0"); await ctrl.click("#results .card >> nth=0 >> button.star"); await ctrl.wait_for_timeout(800)
    path = os.path.join(SITE, "vj-elato", "clips", "vj-elato-collections.json")
    saved = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else {}
    check("star writes vj-elato-collections.json on the stick through the server", "stick-test.mp4" in saved.get("collections", {}).get("Starred", []), saved)

async def search(ctx, check, logs):
    import urllib.request
    info = json.load(urllib.request.urlopen(BASE + "proxy/info", timeout=10))
    if not info.get("youtube"):
        print("  skip: no yt-dlp on this machine"); return
    player, ctrl = await open_pages(ctx, logs)
    try: await ctrl.wait_for_function("!document.querySelector('.tabs button[data-tab=youtube]').classList.contains('hidden')", timeout=5000)   # shown once the server probe answers
    except Exception: pass
    check("YouTube tab is offered when yt-dlp is available", not await ctrl.evaluate("document.querySelector('.tabs button[data-tab=youtube]').classList.contains('hidden')"))
    await ctrl.click(".tabs button[data-tab=youtube]")
    await ctrl.fill("#search", "big buck bunny blender"); await ctrl.press("#search", "Enter")
    await ctrl.wait_for_function("document.querySelectorAll('#results .card').length >= 5", timeout=120000)
    titles = await ctrl.evaluate("[...document.querySelectorAll('#results .card .name')].map(e => e.textContent)")
    check("search lists results with titles and YouTube thumbnails", any("Bunny" in t for t in titles) and "ytimg.com" in await ctrl.evaluate("document.querySelector('#results .card img').src"), titles[:3])
    await ctrl.evaluate("document.querySelector('#results .card button[data-deck=B]').click()")
    await ctrl.wait_for_function("/\\d+p\\d*|YouTube:/.test(document.querySelector('#yt-status').textContent)", timeout=200000)
    await ctrl.wait_for_function(DECK_READY, arg="B", timeout=120000); await ctrl.wait_for_timeout(2000)
    st = await ctrl.evaluate(PLAYER_STATUS)
    check("a search result loads and plays through the proxy on WebGL", st["decks"]["B"]["mode"] == "gl" and (st["decks"]["B"]["duration"] or 0) > 10, f"mode={st['decks']['B']['mode']} dur={st['decks']['B']['duration']}")
    r = json.load(urllib.request.urlopen(BASE + "proxy/resolve?url=" + urllib.parse.quote(YOUTUBE_TEST, safe=""), timeout=200))
    check("resolve carries a SponsorBlock segment list", isinstance(r.get("segments"), list), r.get("segments"))
    # Random IMG: a search for one random iPhone file name; the results are listed, nothing is played
    await ctrl.click("#yt-random")
    q = await ctrl.evaluate("document.querySelector('#search').value")
    await ctrl.wait_for_function("/^\\d+ results$|YouTube:/.test(document.querySelector('#yt-status').textContent)", timeout=120000)
    status = await ctrl.evaluate("document.querySelector('#yt-status').textContent")
    titles = await ctrl.evaluate("[...document.querySelectorAll('#results .card .name')].map(e => e.textContent)")
    import re as _re
    check("Random IMG searches a random IMG_nnnn and lists what comes back", bool(_re.fullmatch(r'"IMG_\d{4}"', q)) and _re.fullmatch(r"\d+ results", status) and len(titles) >= 1, [q, status, titles[:4]])
    # leaving the tab with results and a search term in the box: the other tab is not filtered by it, and the results are there on return
    await ctrl.click(".tabs button[data-tab=gen]"); await ctrl.wait_for_timeout(300)
    away = await ctrl.evaluate("[document.querySelector('#search').value, document.querySelectorAll('#results .card').length]")
    await ctrl.click(".tabs button[data-tab=youtube]"); await ctrl.wait_for_timeout(300)
    home = await ctrl.evaluate("[document.querySelector('#search').value, document.querySelectorAll('#results .card').length, document.querySelector('.tabs button.active').dataset.tab]")
    check("each tab keeps its own search text, and the YouTube results are still listed after a visit elsewhere", away[0] == "" and away[1] >= 13 and home[0] == q and home[1] == len(titles) and home[2] == "youtube", [away, home])
    sel = await ctrl.evaluate("() => { const r = document.createRange(); r.selectNodeContents(document.querySelector('.mixer-scroll')); const s = getSelection(); s.removeAllRanges(); s.addRange(r); const n = String(s).length; s.removeAllRanges(); return [n, getComputedStyle(document.body).userSelect, getComputedStyle(document.querySelector('#search')).userSelect]; }")
    check("the page's text cannot be selected, a text box's can", sel[1] == "none" and sel[2] == "text", sel)
    # a video YouTube only plays to a signed-in visitor: one the server already knows, one found out by the first try
    fake = {"query": "x", "entries": [{"id": "AAAAAAAAAAA", "title": "restricted one", "duration": 60, "channel": "c", "thumb": ""},
                                      {"id": "BBBBBBBBBBB", "title": "known one", "duration": 60, "channel": "c", "thumb": "", "blocked": "age-restricted"}]}
    await ctrl.route("**/proxy/search*", lambda r: r.fulfill(json=fake))
    await ctrl.route("**/proxy/resolve*", lambda r: r.fulfill(json={"error": "age-restricted: YouTube only plays this to a signed-in visitor, so it cannot be loaded", "blocked": "age-restricted"}))
    await ctrl.fill("#search", "blocked test"); await ctrl.press("#search", "Enter")
    await ctrl.wait_for_function("document.querySelectorAll('#results .card').length === 2", timeout=10000)
    first = "#results .card[data-key='yt:AAAAAAAAAAA']"
    before = await ctrl.evaluate("[...document.querySelectorAll('#results .card')].map(c => [c.classList.contains('blocked'), c.querySelector('button[data-deck=A]').disabled])")
    await ctrl.evaluate(f"document.querySelector(\"{first} button[data-deck=A]\").click()")
    await ctrl.wait_for_function(f"document.querySelector(\"{first}\").classList.contains('blocked')", timeout=10000)
    after = await ctrl.evaluate(f"() => {{ const c = document.querySelector(\"{first}\"); return [c.querySelector('button[data-deck=A]').disabled, c.querySelector('button[data-deck=B]').disabled, c.querySelector('.blocked-note').textContent, document.querySelectorAll('#results .card').length]; }}")
    check("a video YouTube refuses stays listed, greyed out with a note and no way to load it", before == [[False, False], [True, True]] and after == [True, True, "age-restricted · cannot play", 2], [before, after])
    await ctrl.screenshot(path=os.path.join(OUT, "youtube_blocked.png"))
    await ctrl.unroute("**/proxy/search*"); await ctrl.unroute("**/proxy/resolve*")

async def unplug(ctx, check, logs):
    """Simulates pulling the stick (the server's --unplug-flag file) and plugging it back."""
    import urllib.request, urllib.error
    flag = os.path.join(OUT, "unplugged.flag")
    player, ctrl = await open_pages(ctx, logs)
    await ctrl.wait_for_function("document.querySelector('#folder-status').textContent.includes('clips')", timeout=20000)
    await ctrl.click(".tabs button[data-tab=stick]"); await ctrl.fill("#search", "stick-test")
    await ctrl.wait_for_function("document.querySelectorAll('#results .card').length === 1")
    await ctrl.evaluate("document.querySelector('#results .card button[data-deck=A]').click()")
    await ctrl.wait_for_function(DECK_READY, arg="A"); await ctrl.wait_for_timeout(2000)
    open(flag, "w").write("1")
    try:
        info = json.load(urllib.request.urlopen(BASE + "proxy/info", timeout=10))
        check("server reports the stick as absent", info.get("stickPresent") is False)
        try: urllib.request.urlopen(BASE + "stick/index", timeout=10); code = 200
        except urllib.error.HTTPError as e: code = e.code
        check("stick requests answer 503 while it is absent", code == 503, code)
        await ctrl.wait_for_function("!document.querySelector('#stick-status').classList.contains('hidden')", timeout=15000)
        check("controller shows the stick as removed", True)
        t1 = await player.evaluate("document.getElementById('deckA').currentTime")
    finally:
        os.remove(flag)
    await ctrl.wait_for_function("document.querySelector('#stick-status').classList.contains('hidden')", timeout=15000)
    await ctrl.wait_for_timeout(2500)
    status = await ctrl.evaluate("document.querySelector('#folder-status').textContent")
    t2 = await player.evaluate("() => { const v = document.getElementById('deckA'); return {t: v.currentTime, paused: v.paused, src: v.currentSrc} }")
    check("stick back: pill clears, library rescanned, deck A still plays its stick clip", status.startswith("stick") and "clips" in status and not t2["paused"] and t2["t"] > t1 and "stick-test" in t2["src"], {"status": status, **t2})

async def logging(ctx, check, logs):
    """Events from both pages and the server land in the session file on the laptop and on the stick."""
    import urllib.request
    player, ctrl = await open_pages(ctx, logs)
    await load_url(ctrl, "A", BASE + "test.mp4")
    await load_url(ctrl, "B", BASE + "does-not-exist.mp4")
    await ctrl.wait_for_function("document.querySelector('.pane[data-pane=B] .badge').classList.contains('error')", timeout=30000)
    await ctrl.wait_for_timeout(3000)                      # batches flush every 2 s
    info = json.load(urllib.request.urlopen(BASE + "proxy/info", timeout=10))
    text = urllib.request.urlopen(BASE + "log/current", timeout=10).read().decode("utf-8")
    lines = [json.loads(l) for l in text.splitlines() if l.strip()]
    srcs = {l["src"] for l in lines}; types = {l["type"] for l in lines}
    check("session file has the server header and events from both pages", "session.start" in types and {"server", "controller", "player"} <= srcs, sorted(srcs))
    check("clip loads and the failed load are logged", "clip.load" in types and "clip.loadfail" in types and "deck.loadfail" in types, sorted(t for t in types if t.startswith(("clip", "deck"))))
    log_file = os.path.join(SITE, "vj-elato", "logs", info["log"])
    check("the session file is in the tool folder's logs and nothing is written above it", os.path.isfile(log_file) and os.path.getsize(log_file) > 200 and sorted(os.listdir(SITE)) == ["vj-elato"], {"file": os.path.isfile(log_file), "above": sorted(os.listdir(SITE))})
    check("no event is logged more than once per status tick (no chatter)", len(lines) < 60, len(lines))

async def mia(ctx, check, logs):
    """Moving Image Archive tab: collections from the catalog, a clip plays, and (with the server) the
    describe-a-shot search returns picture matches."""
    import urllib.request
    player, ctrl = await open_pages(ctx, logs)
    await ctrl.click(".tabs button[data-tab=mia]")
    await ctrl.wait_for_function("document.querySelectorAll('#results .card').length > 20")
    n = await ctrl.evaluate("document.querySelectorAll('#results .card').length")
    thumb = await ctrl.evaluate("document.querySelector('#results .card img').src")
    check("collections render with r2 thumbnails", n > 20 and "r2.dev" in thumb and "/thumbnails/" in thumb, f"{n} cards, {thumb[:60]}")
    await ctrl.select_option("#filter", "col:film-countdowns")
    await ctrl.wait_for_timeout(500)
    n2 = await ctrl.evaluate("document.querySelectorAll('#results .card').length")
    check("a collection filter narrows the list", 0 < n2 < n, n2)
    await ctrl.evaluate("document.querySelector('#results .card button[data-deck=B]').click()")
    await ctrl.wait_for_function(DECK_READY, arg="B", timeout=90000); await ctrl.wait_for_timeout(1500)
    st = await ctrl.evaluate(PLAYER_STATUS)
    info = json.load(urllib.request.urlopen(BASE + "proxy/info", timeout=10)) if await ctrl.evaluate("!document.querySelector('#proxy-status').classList.contains('hidden')") else None
    expect = "gl" if info else "css"
    check(f"a Moving Image clip plays ({'through the proxy on WebGL' if info else 'as a CSS layer on the web'})", st["decks"]["B"]["mode"] == expect and not st["decks"]["B"]["error"] and (st["decks"]["B"]["duration"] or 0) > 0.5, f"mode={st['decks']['B']['mode']} err={st['decks']['B']['error']}")
    if info:
        await ctrl.select_option("#filter", "describe")
        await ctrl.fill("#search", "a crowd of people cheering"); await ctrl.press("#search", "Enter")
        await ctrl.wait_for_function("document.querySelectorAll('#results .card').length >= 5", timeout=90000)
        subs = await ctrl.evaluate("[...document.querySelectorAll('#results .card .sub')].slice(0,3).map(e => e.textContent)")
        check("describe-a-shot search returns ranked picture matches", all("match" in s for s in subs), subs)

async def midi(ctx, check, logs):
    """The MIDI engine driven with synthetic messages from the Mixtrack Pro map: faders, soft takeover,
    toggles, momentary buttons, the shift layer and the browse encoder."""
    player, ctrl = await open_pages(ctx, logs)
    await load_url(ctrl, "A", BASE + "test.mp4"); await ctrl.wait_for_timeout(1000)
    dev = json.load(open(os.path.join(ROOT, "midi", "numark-mixtrack-pro.json"), encoding="utf-8"))
    dev["controls"]["A.selectpress"]["num"] = 53; dev["controls"]["B.selectpress"]["num"] = 54      # not captured on the unit yet: stand-in numbers
    await ctrl.evaluate("(dev) => window.vjMidi.useDevice(dev)", dev)
    pill = await ctrl.evaluate("document.querySelector('#midi-status').textContent")
    check("engine accepts the device map", "virtual" in pill, pill)
    c = dev["controls"]
    send = lambda name, val: ctrl.evaluate("([n,v]) => { window.vjMidi.handle([0xB0, n, v]); window.vjMidi.flush(); }", [c[name]["num"], val])      # flush: a fader's position is otherwise held up to 15 ms
    note = lambda name, on: ctrl.evaluate("([n,v]) => window.vjMidi.handle([0x90, n, v])", [c[name]["num"], 127 if on else 0])
    # every absolute control needs to pass the on-screen value once (soft takeover): the crossfade is at 0,
    # which on this unit's inverted crossfader is the value 127
    await send("xfader", 127); await send("xfader", 64); await ctrl.wait_for_timeout(200)
    mid = float(await ctrl.evaluate("document.querySelector('#crossfade').value"))
    await send("xfader", 0); await ctrl.wait_for_timeout(200)
    end = float(await ctrl.evaluate("document.querySelector('#crossfade').value"))
    await send("xfader", 64); await ctrl.wait_for_timeout(200)
    check("crossfader moves the master crossfade, inverted (0 is deck B)", abs(mid - 0.5) < 0.02 and end > 0.98, [mid, end])
    # the crossfader stood away from the value at first and did nothing until it passed it; a deck fader away from its value glides to it
    opacity = "parseFloat(document.querySelector('.deck[data-deck=A] [data-param=opacity]').value)"
    glide = await ctrl.evaluate("([n]) => new Promise((done) => { const el = document.querySelector('.deck[data-deck=A] [data-param=opacity]'); const seen = [parseFloat(el.value)]; window.vjMidi.handle([0xB0, n, 10]); window.vjMidi.flush(); seen.push(parseFloat(el.value)); setTimeout(() => seen.push(parseFloat(el.value)), 90); setTimeout(() => { seen.push(parseFloat(el.value)); done(seen); }, 900); })", [c["A.fader"]["num"]])
    check("a fader far from the value on screen does not jump: the value glides to it", glide[0] == 1 and glide[1] == 1 and 0.12 < glide[2] < 0.95 and abs(glide[3] - 10 / 127) < 0.02, glide)
    await send("A.fader", 60); op1 = await ctrl.evaluate(opacity)
    for v in (100, 127, 110): await send("A.fader", v)
    op2 = await ctrl.evaluate(opacity)
    check("once it has arrived the fader is followed directly", abs(op1 - 60 / 127) < 0.02 and abs(op2 - 110 / 127) < 0.02, (op1, op2))
    await ctrl.evaluate("(() => { const el = document.querySelector('#crossfade'); el.value = 0.9; el.dispatchEvent(new Event('input')); })()")
    await send("xfader", 100); await ctrl.wait_for_timeout(500); xf1 = float(await ctrl.evaluate("document.querySelector('#crossfade').value"))
    await send("xfader", 5); await send("xfader", 64); await ctrl.wait_for_timeout(200); xf2 = float(await ctrl.evaluate("document.querySelector('#crossfade').value"))
    check("the crossfader never glides: away from the value it waits, and takes over when it passes it", xf1 == 0.9 and abs(xf2 - 0.5) < 0.02, [xf1, xf2])
    burst = await ctrl.evaluate("([n]) => new Promise((done) => { const el = document.querySelector('.deck[data-deck=A] [data-param=opacity]'); const seen = []; for (const v of [100, 30, 90, 20, 64]) { window.vjMidi.handle([0xB0, n, v]); seen.push(parseFloat(el.value)); } setTimeout(() => done([seen, parseFloat(el.value)]), 80); })", [c["A.fader"]["num"]])
    check("of several fader positions arriving together only the last is applied", all(abs(v - 110 / 127) < 0.02 for v in burst[0]) and abs(burst[1] - 64 / 127) < 0.02, burst)
    await note("A.hot2", True); await note("A.hot2", False); await ctrl.wait_for_timeout(300)
    st = await ctrl.evaluate(PLAYER_STATUS)
    check("hot cue 2 toggles mirror top-bottom on the player", st["decks"]["A"]["params"]["mirror"] == 2, st["decks"]["A"]["params"]["mirror"])
    await note("A.fx", True); await ctrl.wait_for_timeout(300)
    k1 = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["params"]["kaleido"]
    await note("A.fx", False); await ctrl.wait_for_timeout(300)
    k2 = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["params"]["kaleido"]
    check("effect button is momentary: kaleido while held, back on release", k1 == 6 and k2 == 0, (k1, k2))
    # zoom 1.0 sits at 20 % of the knob's travel: the knob has to cross it before it takes over
    await note("A.scratch", True)
    for v in (10, 20, 30, 64, 96): await send("A.treble", v)
    await note("A.scratch", False); await ctrl.wait_for_timeout(300)
    z = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["params"]
    check("holding scratch shifts the treble knob to zoom and leaves hue alone", z["zoom"] > 2.5 and z["hue"] == 0, (z["zoom"], z["hue"]))
    await note("A.play", True); await note("A.play", False); await ctrl.wait_for_timeout(500)
    check("play button pauses the running deck", (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["paused"] is True)
    # the jog moves through the paused clip, half a second a tick, both ways, and turns nothing
    await ctrl.evaluate(CLICK_CMD, ["A", "restart"]); await ctrl.wait_for_timeout(300); await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(600)
    j0 = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["time"]
    await send("A.jog", 3); await ctrl.wait_for_timeout(700)
    j1 = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]
    await send("A.jog", 126); await ctrl.wait_for_timeout(700)
    j2 = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["time"]
    check("the jog wheel moves through the clip, both ways, and no longer turns the picture", abs(j1["time"] - j0 - 1.5) < 0.3 and abs(j1["time"] - j2 - 1.0) < 0.3 and j1["params"]["rotate"] == 0, (j0, j1["time"], j2, j1["params"]["rotate"]))
    # the rotate slider itself still goes round and round
    wrap = await ctrl.evaluate("(() => { const el = document.querySelector('.deck[data-deck=A] [data-param=rotate]'); return 'wrap' in el.dataset; })()")
    check("the rotate slider wraps instead of stopping at 180", wrap is True, wrap)
    fill = await ctrl.evaluate("import('./js/gl.js').then((m) => [0, 45, 90, 180, 270].map((d) => m.rotateFill(d, 16 / 9, 16 / 9, true)).concat([m.rotateFill(0, 16 / 9, 4 / 3, false), m.rotateFill(90, 16 / 9, 4 / 3, false)]))")
    ok = abs(fill[0] - 1) < 1e-6 and abs(fill[2] - 16 / 9) < 1e-3 and abs(fill[3] - 1) < 1e-3 and abs(fill[4] - 16 / 9) < 1e-3 and 1 < fill[1] and abs(fill[5] - 1) < 1e-6 and abs(fill[6] - 16 / 9) < 1e-3
    check("a turned picture is grown just enough to fill the screen, and not at all upright", ok, [round(f, 3) for f in fill])
    await ctrl.click(".tabs button[data-tab=destockd]"); await ctrl.wait_for_function("document.querySelectorAll('#results .card').length > 20")
    # the browse knob: tabs, then the tab's collections, then the clips; press goes in, BACK goes up
    tab = lambda: ctrl.evaluate("[document.querySelector('.tabs button.active').dataset.tab, document.querySelector('#library').dataset.browse || '', document.querySelector('#filter').selectedIndex, [...document.querySelectorAll('#results .card')].findIndex(c => c.classList.contains('selected'))]")
    await send("browse.turn", 1); first = await tab()
    await send("browse.turn", 1); t1 = await tab()
    await send("browse.turn", 127); t2 = await tab()
    check("browse knob: the first tick shows the level, then it walks the tabs", first[:2] == ["destockd", "tabs"] and t1[0] == "spelunkr" and t2[0] == "destockd", [first, t1, t2])
    # inside a tab the knob walks one line: search box, collections, then the clips; it starts on the first clip
    kf = "[(document.querySelector('#library .kfocus') || {}).id || '', (document.activeElement || {}).id || '', (document.querySelector('#library .kopen') || {}).id || '']"
    await note("browse.press", True); await note("browse.press", False); r0 = [await tab(), await ctrl.evaluate(kf)]
    await send("browse.turn", 127); r1 = await ctrl.evaluate(kf)
    await send("browse.turn", 127); r2 = await ctrl.evaluate(kf)
    await send("browse.turn", 127); r2b = await ctrl.evaluate(kf)
    await send("browse.turn", 1); r3 = [await tab(), await ctrl.evaluate(kf)]
    check("press goes into the tab on its first clip; turning left reaches the collections, then the search box, and stops there",
          r0[0][1] == "cards" and r0[0][3] == 0 and r0[1][0] == "" and r1[0] == "filter" and r2[:2] == ["search", "search"] and r2b[:2] == ["search", "search"] and r3[1][0] == "filter" and r3[1][1] != "search" and r3[0][3] == -1, [r0, r1, r2, r2b, r3])
    await send("browse.turn", 1); stay = await tab()                      # on the closed collections a turn moves on, it does not change the collection
    await send("browse.turn", 127)
    lst = "(() => { const l = document.querySelector('#filter-list'); return [!l.classList.contains('hidden'), l.children.length, [...l.children].findIndex(e => e.classList.contains('on')), document.querySelector('#filter').options.length]; })()"
    await note("browse.press", True); await note("browse.press", False); o0 = [await tab(), await ctrl.evaluate(kf), await ctrl.evaluate(lst)]
    for _ in range(2): await send("browse.turn", 1)
    f1 = [await tab(), await ctrl.evaluate(lst)]
    await note("back", True); await note("back", False); f2 = [await tab(), await ctrl.evaluate(kf), await ctrl.evaluate(lst)]
    check("a press on the collections opens their list, the knob moves along it without changing anything, BACK leaves it as it was",
          stay[2] == 0 and stay[3] == 0 and o0[0][1] == "filter" and o0[1][2] == "filter" and o0[2][0] and o0[2][1] == o0[2][3] and o0[2][2] == 0
          and f1[0][2] == 0 and f1[1][2] == 2 and f2[0][1] == "cards" and f2[0][2] == 0 and f2[1][0] == "filter" and not f2[2][0], [stay, o0, f1, f2])
    await note("browse.press", True); await note("browse.press", False)
    for _ in range(2): await send("browse.turn", 1)
    await note("browse.press", True); await note("browse.press", False); await ctrl.wait_for_timeout(300)
    o1 = [await tab(), await ctrl.evaluate(kf), await ctrl.evaluate(lst)]
    shown = await ctrl.evaluate("[document.querySelector('#filter').selectedOptions[0].textContent, document.querySelector('#count').textContent]")
    check("a press on a collection takes it and puts the knob on its first clip", o1[0][1] == "cards" and o1[0][2] == 2 and o1[0][3] == 0 and o1[1][0] == "" and not o1[2][0] and shown[1] in shown[0], [o1, shown])
    for _ in range(2): await send("browse.turn", 1)
    c1 = await tab()
    check("and the knob walks on through the clips", c1[1] == "cards" and c1[3] == 2, c1)
    key = await ctrl.evaluate("document.querySelector('#results .card.selected').dataset.key")
    # press on a clip opens it: A is in hand first, a turn moves to B, press loads there and closes the clip again
    card = "(() => { const c = document.querySelector('#results .card.selected'); const b = [...c.querySelectorAll('.actions button')]; return [c.classList.contains('open'), getComputedStyle(c.querySelector('.actions')).display, b.map(x => x.dataset.deck || x.className.replace(' focus', '').trim()), b.findIndex(x => x.classList.contains('focus')), document.querySelector('#library').dataset.browse]; })()"
    await note("browse.press", True); await note("browse.press", False); o1 = await ctrl.evaluate(card)
    await send("browse.turn", 1); o2 = await ctrl.evaluate(card)
    check("press on a clip opens it with A in hand, and the knob walks its buttons", o1[0] and o1[1] == "flex" and o1[2][:2] == ["A", "B"] and o1[3] == 0 and o1[4] == "actions" and o2[3] == 1, [o1, o2])
    await note("browse.press", True); await note("browse.press", False); await ctrl.wait_for_timeout(1500)
    loaded = await ctrl.evaluate("[document.querySelector('.deck[data-deck=B] .title').textContent, document.querySelector('.deck[data-deck=A] .title').textContent]")
    o3 = await ctrl.evaluate(card)
    check("press on B loads the clip to deck B, leaves deck A alone and closes the clip", loaded[0] != "empty" and loaded[1] == "test.mp4" and not o3[0] and o3[4] == "cards", [key, loaded, o3])
    await send("browse.turn", 1)
    await note("A.load", True); await note("A.load", False); await ctrl.wait_for_timeout(1500)
    la = await ctrl.evaluate("[document.querySelector('.deck[data-deck=A] .title').textContent, document.querySelector('.deck[data-deck=B] .title').textContent]")
    check("LOAD A loads the clip under the cursor to deck A at once", la[0] not in ("test.mp4", "empty") and la[1] == loaded[0], la)
    await ctrl.click("#results .card >> nth=0 >> .meta"); m1 = await tab()      # beside the buttons: the picture is covered by A and B while the mouse is over it
    mo = await ctrl.evaluate("document.querySelector('#results .card').classList.contains('open')")
    check("a mouse click on a clip opens it and moves the knob's cursor there", mo and m1[1] == "actions" and m1[3] == 0, [mo, m1])
    await note("back", True); await note("back", False); b0 = await tab()
    await note("back", True); await note("back", False); b1 = await tab()
    await note("back", True); await note("back", False); b2 = await tab()
    check("BACK closes the clip, then leaves the tab, and stops at the tabs", b0[1] == "cards" and b0[3] == 0 and b1[1] == "tabs" and b1[3] == -1 and b2[1] == "tabs" and b2[0] == "destockd", [b0, b1, b2])
    for _ in range(3): await send("browse.turn", 1)                        # mia, generators: a tab whose only row items are the search box and its filter
    g0 = await tab()
    await note("browse.press", True); await note("browse.press", False); g1 = [await tab(), await ctrl.evaluate(kf)]
    await send("browse.turn", 127); g2 = [await tab(), await ctrl.evaluate(kf)]
    await send("browse.turn", 1); g3 = [await tab(), await ctrl.evaluate(kf)]
    check("the generators tab: first entry, its filter to the left of it, and back", g0[0] == "gen" and g1[0][1] == "cards" and g1[0][3] == 0 and g2[0][3] == -1 and g2[1][0] == "filter" and g3[0][3] == 0 and g3[1][:2] == ["", ""], [g0, g1, g2, g3])
    await note("back", True); await note("back", False)
    for _ in range(3): await send("browse.turn", 127)
    m = await tab()
    check("a tab remembers its collection while another one is visited", m[0] == "destockd" and m[2] == 2, m)
    # the mouse and the keyboard use the same collections list as the knob
    await ctrl.click("#filter"); ml0 = await ctrl.evaluate(lst)
    await ctrl.click("#filter-list > div >> nth=3"); await ctrl.wait_for_timeout(300); ml1 = [await tab(), await ctrl.evaluate(lst)]
    check("a mouse click on the collections opens our list, a click on an entry takes it", ml0[0] and ml0[1] == ml0[3] and ml0[2] == 2 and ml1[0][2] == 3 and ml1[0][3] == 0 and not ml1[1][0], [ml0, ml1])
    await ctrl.click("#filter")
    for k in "wor": await ctrl.keyboard.press(k)
    name = await ctrl.evaluate("(document.querySelector('#filter-list > div.on') || {}).textContent || ''")
    await ctrl.keyboard.press("ArrowDown"); await ctrl.keyboard.press("ArrowUp")
    await ctrl.keyboard.press("Escape"); k0 = [await tab(), await ctrl.evaluate(lst)]
    await ctrl.click("#filter")
    for k in "wor": await ctrl.keyboard.press(k)
    await ctrl.keyboard.press("Enter"); await ctrl.wait_for_timeout(300)
    k1 = [await ctrl.evaluate("document.querySelector('#filter').selectedOptions[0].textContent"), await ctrl.evaluate(lst)]
    await ctrl.click("#filter"); k2pre = await ctrl.evaluate(lst); hit = await ctrl.evaluate("(() => { const e = document.elementFromPoint(1000, 150); return e ? e.tagName + '#' + e.id + '.' + e.className : null; })()"); await ctrl.mouse.click(1000, 150); await ctrl.wait_for_timeout(200); k2 = await ctrl.evaluate(lst)      # on the previews, clear of the list
    check("typing a name jumps to it, Escape leaves the collection alone, Enter takes it, a click elsewhere closes the list",
          name.lower().startswith("wor") and k0[0][2] == 3 and not k0[1][0] and k1[0] == name and not k1[1][0] and not k2[0], [name, k0, k1, k2pre, hit, k2])
    row = await ctrl.evaluate("(() => { const t =[...document.querySelectorAll('.tabs button:not(.hidden)')].map(b => b.getBoundingClientRect().top); return Math.max(...t) - Math.min(...t); })()")
    check("the tabs stay in one row", row < 2, row)
    nav = "[document.querySelector('#tabs-left').classList.contains('hidden'), document.querySelector('#tabs-right').classList.contains('hidden')]"
    n0 = await ctrl.evaluate(nav)
    await ctrl.evaluate("document.querySelector('.tabs').style.maxWidth = '200px'"); await ctrl.wait_for_timeout(300); n1 = await ctrl.evaluate(nav)
    await ctrl.click("#tabs-right"); await ctrl.wait_for_timeout(900); n2 = await ctrl.evaluate(nav)
    check("the tab strip shows its arrows only while tabs are out of view, and they scroll it", n0 == [True, True] and n1 == [True, False] and n2[0] is False, [n0, n1, n2])
    # the effect cursor: SELECT walks a deck's sliders, CONTROL 1 and 2 turn the one under it and the next, KEYLOCK goes to the master
    marks = "(() => ['fx1-A', 'fx2-A'].map(c => { const l = document.querySelector('.params label.' + c); const i = l && l.querySelector('input,select'); return i ? (i.dataset.param || i.dataset.master) : null; }))()"
    await send("A.select", 127); m0 = await ctrl.evaluate(marks)
    await send("A.select", 127); await send("A.select", 127); m1 = await ctrl.evaluate(marks)
    names = await ctrl.evaluate("window.vjFx.list('A')")
    check("SELECT first shows the cursor, then walks it along the deck's sliders, two in hand", m0 == names[0:2] and m1 == names[2:4] and names[2:4] == ["hue", "saturate"], [m0, m1, names[:5]])
    p0 = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["params"]
    await send("A.ctrl1", 2); await send("A.ctrl2", 127); await ctrl.wait_for_timeout(300)
    p1 = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["params"]
    check("CONTROL 1 turns the slider under the cursor, CONTROL 2 the next one", p1["hue"] - p0["hue"] == 8 and abs(p0["saturate"] - p1["saturate"] - 0.05) < 1e-6, [p0["hue"], p1["hue"], p0["saturate"], p1["saturate"]])
    # SCRATCH held: the jog is the fine control of the same slider, five ticks to one click of the knob
    await note("A.scratch", True)
    await send("A.jog", 2); await ctrl.wait_for_timeout(200); f1 = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["params"]["hue"]
    await send("A.jog", 3); await ctrl.wait_for_timeout(200); f2 = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["params"]["hue"]
    await send("A.jog", 123); await ctrl.wait_for_timeout(200); f3 = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["params"]["hue"]
    await note("A.scratch", False)
    check("with SCRATCH held the jog wheel is the fine control of the slider under the cursor", [f1 - p1["hue"], f2 - p1["hue"], f3 - p1["hue"]] == [1, 4, 0], [p1["hue"], f1, f2, f3])
    # the same thirty ticks go further when they come fast
    spin = "([n, gap]) => new Promise(async (done) => { const el = document.querySelector('.deck[data-deck=A] [data-param=hue]'); el.value = 0; el.dispatchEvent(new Event('input')); await new Promise(r => setTimeout(r, 400)); for (let i = 0; i < 30; i++) { window.vjMidi.handle([0xB0, n, 1]); await new Promise(r => setTimeout(r, gap)); } setTimeout(() => done(parseFloat(el.value)), 150); })"
    slow = await ctrl.evaluate(spin, [c["A.ctrl1"]["num"], 70]); fast = await ctrl.evaluate(spin, [c["A.ctrl1"]["num"], 4])
    check("a slow turn moves a slider one step a tick, a fast spin several", slow == 120 and fast > slow * 1.8, [slow, fast])
    await ctrl.evaluate("(() => { const el = document.querySelector('.deck[data-deck=A] [data-param=hue]'); el.value = 8; el.dispatchEvent(new Event('input')); })()"); await ctrl.wait_for_timeout(300)
    await note("A.keylock", True); await note("A.keylock", False)
    mm = await ctrl.evaluate(marks); ml = await ctrl.evaluate("window.vjFx.list('A')")
    f0 = (await ctrl.evaluate(PLAYER_STATUS))["master"][mm[0]]
    await send("A.ctrl1", 3); await ctrl.wait_for_timeout(300)
    fb = (await ctrl.evaluate(PLAYER_STATUS))["master"][mm[0]] - f0
    away = await ctrl.evaluate("document.querySelector('.deck[data-deck=A]').classList.contains('fx-away')")
    await ctrl.screenshot(path=os.path.join(OUT, "fx_cursor.png"))
    await note("A.keylock", True); await note("A.keylock", False); back = await ctrl.evaluate(marks)
    check("KEYLOCK sends the side's knobs to the master effects and back, each place keeping its cursor", mm[0] == ml[0] and fb > 0 and away and back == ["hue", "saturate"], [mm, fb, away, back])
    await ctrl.click(".tabs button[data-tab=gen]"); await ctrl.wait_for_selector("#results .card[data-key='gen:plasma']")
    await ctrl.evaluate("document.querySelector(\"#results .card[data-key='gen:plasma'] button[data-deck=B]\").click()"); await ctrl.wait_for_timeout(1200)
    gl = await ctrl.evaluate("window.vjFx.list('B')")
    await send("B.select", 127); await send("B.ctrl1", 3); await ctrl.wait_for_timeout(300)
    ga = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["B"]["params"]["genA"]
    check("a generator's own sliders head its deck's list, so the same knobs shape it", gl[1:4] == ["genA", "genB", "genC"] and abs(ga - 0.53) < 1e-6, [gl[:5], ga])
    blend = "(async () => (await (%s)()).decks.B.params.blend)()" % PLAYER_STATUS
    await send("B.select", 1); await send("B.ctrl1", 3); await ctrl.wait_for_timeout(200); b0 = await ctrl.evaluate(blend)
    for v in (3, 3, 1): await send("B.ctrl1", v)
    await ctrl.wait_for_timeout(300); bl = await ctrl.evaluate(blend)
    check("deck B's list starts with its blend mode; a dropdown moves one option per five ticks of the knob", gl[0] == "blend" and b0 == "normal" and bl == "multiply", [gl[0], b0, bl])
    # a press of SELECT: a slider goes back to rest, a dropdown opens as a list
    await note("A.selectpress", True); await note("A.selectpress", False); await ctrl.wait_for_timeout(300)
    hue = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]["params"]["hue"]
    check("a press of SELECT on a slider puts it back to its resting value", p1["hue"] != 0 and hue == 0, [p1["hue"], hue])
    shown = "(() => { const l = document.querySelector('#fx-list'); return [!l.classList.contains('hidden'), l.children.length, (l.querySelector('.on') || {}).textContent || '']; })()"
    await note("B.selectpress", True); await note("B.selectpress", False); o1 = await ctrl.evaluate(shown)
    await send("B.select", 127); await send("B.select", 127); o2 = await ctrl.evaluate(shown); still = await ctrl.evaluate(blend)
    await ctrl.screenshot(path=os.path.join(OUT, "fx_list.png"))
    await note("B.selectpress", True); await note("B.selectpress", False); await ctrl.wait_for_timeout(300)
    o3 = await ctrl.evaluate(shown); picked = await ctrl.evaluate(blend)
    check("on a dropdown it opens the list, SELECT moves along it and a second press takes the option",
          o1 == [True, 10, "multiply"] and o2[2] == "lighten" and still == "multiply" and o3[0] is False and picked == "lighten", [o1, o2, still, o3, picked])
    await note("B.selectpress", True); await note("B.selectpress", False); await send("B.select", 127)
    lvl = await ctrl.evaluate("document.querySelector('#library').dataset.browse")
    await note("back", True); await note("back", False); o4a = await ctrl.evaluate(shown)
    await note("B.delete", True); await note("B.delete", False); await ctrl.wait_for_timeout(300)
    o4 = await ctrl.evaluate(shown); pb = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["B"]["params"]
    check("that side's DELETE shuts the list, leaves the option as it was and resets nothing; BACK does not touch the list",
          o4a[0] is True and o4[0] is False and pb["blend"] == "lighten" and abs(pb["genA"] - 0.53) < 1e-6, [lvl, o4a, o4, pb["blend"], pb["genA"]])
    await ctrl.evaluate("window.vjMidi.handle([0x90, 61, 127])")
    pill = await ctrl.evaluate("document.querySelector('#midi-status').textContent")
    check("a control the device file does not know is named on the MIDI pill", pill == "unmapped note 61", pill)

async def lightshow(ctx, check, logs):
    """The idle light show: starts after the idle time, writes animated LED frames, stops on the first
    input and the state LEDs come back; every animation renders on the virtual display."""
    player, ctrl = await open_pages(ctx, logs)
    dev = json.load(open(os.path.join(ROOT, "midi", "numark-mixtrack-pro.json"), encoding="utf-8"))
    await ctrl.evaluate("(dev) => { window.vjMidi.state.ledLog = []; window.vjMidi.useDevice(dev); }", dev)
    await ctrl.wait_for_function("!document.querySelector('#lightshow').classList.contains('hidden')", timeout=5000)
    check("the lights panel appears for a device with a layout", True)
    await ctrl.click("#lights-toggle"); await ctrl.wait_for_timeout(200)
    check("the lights button shows the panel", await ctrl.evaluate("document.querySelector('#show-canvas').offsetParent !== null"))
    names = await ctrl.evaluate("window.vjShow.get().animations.map(a => a.name)")
    lit = await ctrl.evaluate("""() => { const s = window.vjShow.get(); const out = {}; for (const a of s.animations) { let n = 0; for (let t = 0; t < a.seconds; t += 0.5) { const r = s.frame(Date.now() + t * 1000, a); n += Object.values(r.on).filter(Boolean).length; } out[a.name] = n; } return out; }""")
    check("every animation lights something over its run", all(v > 0 for v in lit.values()), lit)
    await ctrl.evaluate("() => { document.querySelector('#show-idle').value = 2; document.querySelector('#show-idle').dispatchEvent(new Event('change')); window.vjMidi.state.lastInput = Date.now() - 5000; }")
    try: await ctrl.wait_for_function("window.vjMidi.state.show === true", timeout=6000)
    except Exception:
        why = await ctrl.evaluate("() => { const s = window.vjMidi.state; return { status: s.status, show: s.show, idleFor: Date.now() - s.lastInput, idle: document.querySelector('#show-idle').value, enabled: document.querySelector('#show-enabled').checked, device: !!s.device }; }")
        check("the show starts after the idle time", False, why); return
    await ctrl.wait_for_timeout(2500)
    n1 = await ctrl.evaluate("window.vjMidi.state.ledLog.length"); frames = await ctrl.evaluate("window.vjShow.frames()")
    check("the show starts after the idle time and writes LED frames", frames > 20 and n1 > 20, {"frames": frames, "ledWrites": n1})
    c = dev["controls"]
    await ctrl.evaluate("([n]) => window.vjMidi.handle([0x90, n, 127])", [c["A.hot1"]["num"]]); await ctrl.evaluate("([n]) => window.vjMidi.handle([0x90, n, 0])", [c["A.hot1"]["num"]])
    await ctrl.wait_for_timeout(600)
    n2 = await ctrl.evaluate("window.vjMidi.state.ledLog.length")
    last = await ctrl.evaluate("window.vjMidi.state.ledLog.slice(-60)")
    stopped = await ctrl.evaluate("window.vjMidi.state.show === false")
    hot1_on = any(e[0] == "A.hot1" and e[1] for e in last)
    check("any input stops the show and the state LEDs return (hot cue 1 lit for mirror)", stopped and hot1_on, {"stopped": stopped, "hot1": hot1_on})
    await ctrl.wait_for_timeout(1200)
    n3 = await ctrl.evaluate("window.vjMidi.state.ledLog.length")
    check("no more frames are written after the show stopped", n3 - n2 < 5, n3 - n2)
    # a fader resting between two values flickers by one step: not a touch
    xf = c["xfader"]; cc = "([ch, n, v]) => window.vjMidi.handle([0xB0 + ch - 1, n, v])"
    await ctrl.evaluate(cc, [xf.get("ch", 1), xf["num"], 60])
    await ctrl.evaluate("window.vjMidi.state.lastInput = Date.now() - 5000")
    await ctrl.wait_for_function("window.vjMidi.state.show === true", timeout=6000)
    for v in (61, 60, 59, 60): await ctrl.evaluate(cc, [xf.get("ch", 1), xf["num"], v])
    await ctrl.wait_for_timeout(300)
    flicker = await ctrl.evaluate("window.vjMidi.state.show")
    await ctrl.evaluate(cc, [xf.get("ch", 1), xf["num"], 64]); await ctrl.wait_for_timeout(300)
    moved = await ctrl.evaluate("window.vjMidi.state.show")
    check("a fader flickering by one step leaves the show running, a real move stops it", flicker is True and moved is False, [flicker, moved])
    for name in ("ripples", "radar", "life"):
        await ctrl.select_option("#show-anim", name); await ctrl.wait_for_timeout(1200)
        await ctrl.locator("#lightshow").screenshot(path=os.path.join(OUT, f"lightshow_{name}.png"))

async def picture(ctx, check, logs):
    """A link to a picture in the URL tab loads as a still: a one-frame clip on WebGL."""
    from PIL import Image
    im = Image.new("RGB", (400, 300), (0, 0, 0)); im.paste((255, 255, 255), (0, 0, 200, 300)); im.save(os.path.join(SITE, "vj-elato", "still.png"))   # left half white
    player, ctrl = await open_pages(ctx, logs)
    await ctrl.click(".tabs button[data-tab=url]")
    await ctrl.fill("#url-input", BASE + "still.png"); await ctrl.click("#url-load-a")
    await ctrl.wait_for_function("document.querySelector('.deck[data-deck=A] .mode').textContent === 'webgl'", timeout=40000)
    await ctrl.wait_for_timeout(800)
    a = gray(await player.screenshot())
    st = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]
    ui = await ctrl.evaluate("() => ({ badge: document.querySelector('.pane[data-pane=A] .badge').textContent, scrub: document.querySelector('.deck[data-deck=A] .scrub').disabled, title: document.querySelector('.deck[data-deck=A] .title').textContent })")
    left, right = mean([a[y * 96 + 30] for y in range(54)]), mean([a[y * 96 + 66] for y in range(54)])     # contain: a 4:3 picture in the middle of 16:9
    check("a picture link plays as a still on the player through WebGL", left > 200 and right < 30 and st["mode"] == "gl" and not st["error"] and st["ready"] and ui == {"badge": "picture", "scrub": True, "title": "still.png"}, [left, right, st["mode"], st["error"], ui])
    pv = gray(await ctrl.locator(".preview-strip").screenshot())
    check("the preview shows it too", max(pv) > 200, max(pv))
    await ctrl.evaluate(SET_PARAM, ["A", "invert", "1"]); await ctrl.wait_for_timeout(500)
    b = gray(await player.screenshot())
    l2 = mean([b[y * 96 + 30] for y in range(54)])
    await ctrl.evaluate(SET_PARAM, ["A", "invert", "0"])
    check("a deck look changes the still", l2 < 60, l2)
    await player.reload(); await ctrl.wait_for_timeout(5000)
    c = gray(await player.screenshot())
    check("a reloaded player gets the picture back", diff(a, c) < 1 and max(c) > 200, [diff(a, c), max(c)])
    # an animated GIF plays as a looping clip: two frames, white then black, 0.3 s each
    f1 = Image.new("RGB", (200, 150), (255, 255, 255)); f2 = Image.new("RGB", (200, 150), (0, 0, 0))
    f1.save(os.path.join(SITE, "vj-elato", "blink.gif"), save_all=True, append_images=[f2], duration=300, loop=0)
    await ctrl.fill("#url-input", BASE + "blink.gif"); await ctrl.click("#url-load-a")
    await ctrl.wait_for_function("document.querySelector('.deck[data-deck=A] .title').textContent === 'blink.gif'", timeout=40000)
    await ctrl.wait_for_timeout(2500)
    seen = []
    for i in range(10): seen.append(max(gray(await player.screenshot()))); await ctrl.wait_for_timeout(110 + 23 * i)
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(600)
    held = []
    for i in range(6): held.append(max(gray(await player.screenshot()))); await ctrl.wait_for_timeout(150)
    await ctrl.evaluate(CLICK_CMD, ["A", "play"])
    check("an animated GIF plays its frames in a loop, and pause holds one", max(seen) > 200 and min(seen) < 30 and len(set(held)) == 1, [seen, held])
    # then a clip on the same deck takes over from the still
    await load_url(ctrl, "A", BASE + "test.mp4"); await ctrl.wait_for_timeout(1500)
    st = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]
    d = gray(await player.screenshot())
    check("a clip loaded after it replaces the still", st["duration"] and st["time"] > 0 and diff(a, d) > 1, [st["duration"], st["time"], diff(a, d)])
    # the bouncing logo, kept as a picture to look at
    await ctrl.click(".tabs button[data-tab=gen]"); await ctrl.wait_for_selector("#results .card[data-key='gen:logo']")
    await ctrl.evaluate("document.querySelector(\"#results .card[data-key='gen:logo'] button[data-deck=A]\").click()"); await ctrl.wait_for_timeout(1200)
    await ctrl.evaluate(SET_PARAM, ["A", "genA", "1"]); await ctrl.wait_for_timeout(500)
    await player.screenshot(path=os.path.join(OUT, "logo_player.png"))

async def scrub(ctx, check, logs):
    """Dragging the scrub bar: a burst of seeks keeps a picture on screen and ends where the bar was let go."""
    player, ctrl = await open_pages(ctx, logs)
    await load_url(ctrl, "A", BASE + "test.mp4"); await ctrl.wait_for_timeout(1500)
    before = gray(await player.screenshot())
    # 60 steps of the bar in about a second, as a drag sends them; the picture is looked at in the middle of it
    drag = """async ([from, to, n, ms]) => { const s = document.querySelector('.deck[data-deck=A] .scrub');
      for (let i = 0; i <= n; i++) { s.value = Math.round(from + (to - from) * i / n); s.dispatchEvent(new Event('input', { bubbles: true })); await new Promise(r => setTimeout(r, ms)); } return s.value; }"""
    task = asyncio.ensure_future(ctrl.evaluate(drag, [100, 800, 60, 16]))
    await player.wait_for_timeout(500)
    mid = gray(await player.screenshot())
    end = int(await task)
    await ctrl.wait_for_timeout(1500)
    st = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]
    want = end / 1000 * st["duration"]
    # playing on from the target for the 1.5 s waited; a loop back to the start would show as a small time
    check("the picture stays on screen while the bar is dragged", max(before) > 60 and max(mid) > 60, [max(before), max(mid)])
    check("the drag ends where the bar was let go", st["mode"] == "gl" and -0.5 < st["time"] - want < 4, {"want": round(want, 2), "time": st["time"], "duration": st["duration"]})
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(300)
    task = asyncio.ensure_future(ctrl.evaluate(drag, [800, 200, 60, 16]))
    await player.wait_for_timeout(500)
    mid2 = gray(await player.screenshot())
    end = int(await task); await ctrl.wait_for_timeout(1200)
    st = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]
    want = end / 1000 * st["duration"]
    check("a paused deck scrubs too: picture held, and it stops on the frame the bar points at", max(mid2) > 60 and abs(st["time"] - want) < 0.3 and st["paused"], {"want": round(want, 2), "time": st["time"], "bright": max(mid2)})

async def camera(ctx, check, logs):
    """A live camera as a deck source, with Chrome's fake capture device (a moving test pattern) standing in."""
    player, ctrl = await open_pages(ctx, logs)
    await ctrl.click(".tabs button[data-tab=cam]")
    try:
        await ctrl.wait_for_function("document.querySelectorAll('#results .card[data-key^=\"cam:\"]').length >= 1", timeout=20000); listed = True
    except Exception:
        listed = False
    check("cameras tab lists the camera by name", listed, await ctrl.evaluate("document.querySelector('#results').innerText.slice(0, 120)"))
    if not listed: return
    await ctrl.evaluate("document.querySelector('#results .card button[data-deck=A]').click()")
    await ctrl.wait_for_function("document.querySelector('.deck[data-deck=A] .mode').textContent === 'webgl'", timeout=40000)
    await ctrl.wait_for_timeout(1500)
    a = gray(await player.screenshot()); await ctrl.wait_for_timeout(1000); b = gray(await player.screenshot())
    st = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]
    ui = await ctrl.evaluate("() => ({ badge: document.querySelector('.pane[data-pane=A] .badge').textContent, scrub: document.querySelector('.deck[data-deck=A] .scrub').disabled, pv: document.querySelector('#pvA') ? 1 : 0 })")
    check("the camera plays live on the player through WebGL", max(a) > 60 and diff(a, b) > 0.05 and st["mode"] == "gl" and not st["error"] and st["meta"]["key"].startswith("cam:") and "camera" in ui["badge"] and ui["scrub"],
          [max(a), diff(a, b), st["mode"], st["error"], ui])
    await ctrl.evaluate(SET_PARAM, ["A", "kaleido", "5"]); await ctrl.wait_for_timeout(500)
    c = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "kaleido", "0"])
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(700)
    p1 = gray(await player.screenshot()); await ctrl.wait_for_timeout(1000); p2 = gray(await player.screenshot())
    check("a deck look changes the camera picture, and pause freezes the frame", diff(b, c) > 1 and diff(p1, p2) < 0.05, [diff(b, c), diff(p1, p2)])
    # the same camera on the other deck as well, then a reloaded player gets it back
    await ctrl.evaluate("document.querySelector('#results .card button[data-deck=B]').click()")
    await ctrl.wait_for_function("document.querySelector('.deck[data-deck=B] .mode').textContent === 'webgl'", timeout=40000)
    await ctrl.evaluate(CLICK_CMD, ["A", "play"]); await ctrl.wait_for_timeout(800)
    st = (await ctrl.evaluate(PLAYER_STATUS))["decks"]
    check("both decks show the one camera at once", all(st[n]["mode"] == "gl" and not st[n]["error"] and st[n]["ready"] and not st[n]["paused"] for n in "AB"), {n: [st[n]["mode"], st[n]["error"], st[n]["ready"], st[n]["paused"]] for n in "AB"})
    await player.reload(); await ctrl.wait_for_timeout(5000)
    st = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["A"]
    a = gray(await player.screenshot()); await ctrl.wait_for_timeout(1000); b = gray(await player.screenshot())
    check("a reloaded player opens the camera again", st["mode"] == "gl" and not st["error"] and st["ready"] and diff(a, b) > 0.05, [st["mode"], st["error"], st["ready"], diff(a, b)])
    # the browser's question left unanswered (stood in for by a camera request that does not return until told):
    # the deck says it is waiting to be allowed, does not give up, and takes the camera once it is allowed
    await player.evaluate("(() => { const md = navigator.mediaDevices, real = md.getUserMedia.bind(md); md.getUserMedia = (c) => new Promise((ok, no) => { window.__allow = () => real(c).then(ok, no); }); })()")
    await ctrl.evaluate("document.querySelector('#results .card button[data-deck=B]').click()"); await ctrl.wait_for_timeout(2500)
    badge = "document.querySelector('.pane[data-pane=B] .badge').textContent"
    waiting = await ctrl.evaluate(badge); asking = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["B"]["asking"]
    await player.evaluate("window.__allow()"); await ctrl.wait_for_timeout(3000)
    st = (await ctrl.evaluate(PLAYER_STATUS))["decks"]["B"]; after = await ctrl.evaluate(badge)
    check("a camera the player may not use yet: the deck says it waits to be allowed, and plays once it is", "waiting to be allowed in the player window" in waiting and asking and not st["asking"] and not st["error"] and st["ready"] and "waiting" not in after, [waiting, asking, st["asking"], st["error"], after])
    panel = await player.evaluate("[document.querySelector('#cam-state').textContent, document.querySelector('#cam-allow').className]")
    check("the player's start panel says whether cameras are allowed in its window", panel[0].startswith("Cameras are"), panel)
    await ctrl.screenshot(path=os.path.join(OUT, "camera_controller.png"))

FAKE_MIDI = """(() => {
  // a controller that exists only here: one input, one output, and a way for the test to make it speak
  const port = { id: 'in1', name: 'Fake DJ 2000', type: 'input', state: 'connected', onmidimessage: null };
  window.__midiOut = [];
  const out = { id: 'out1', name: 'Fake DJ 2000', type: 'output', state: 'connected', send: (d) => window.__midiOut.push([...d]) };
  const access = { inputs: new Map([['in1', port]]), outputs: new Map([['out1', out]]), onstatechange: null };
  navigator.requestMIDIAccess = async () => access;
  window.__midiIn = (bytes) => { if (port.onmidimessage) port.onmidimessage({ data: new Uint8Array(bytes) }); };
})()"""

async def setup(ctx, check, logs):
    """The guided setup learns a controller the tool has no file for, and the controller page takes the result up."""
    await ctx.add_init_script(FAKE_MIDI)
    player, ctrl = await open_pages(ctx, logs)
    pill = "document.querySelector('#midi-status').textContent"
    await ctrl.wait_for_function(pill + ".includes('unknown controller')", timeout=15000)
    check("a controller without a device file is named unknown, with the way to set it up", "set it up" in await ctrl.evaluate(pill), await ctrl.evaluate(pill))
    page = await ctx.new_page(); await page.goto(BASE + "midi-setup.html")
    page.on("pageerror", lambda e: logs.append(("setup", "pageerror", str(e)[:300])))
    await page.click("button.port")
    steps = await page.evaluate("window.vjSetup.st.steps.map((s) => [s.id, s.type])")
    say = lambda bytes_: page.evaluate("(b) => window.__midiIn(b)", bytes_)
    # this unit is built unlike the Mixtrack: channel 2, crossfader low on the left, pitch low when pulled down,
    # the browse knob counts around 64, the SELECT knobs count backwards
    n = 20; dup = None
    for i, (cid, typ) in enumerate(steps):
        n += 1
        if typ == "button":
            first = next(k for k, (c, t) in enumerate(steps) if t == "button")
            if dup is None and i > first:
                await say([0x91, 21 + first, 127]); await page.wait_for_timeout(250)
                dup = await page.evaluate("document.querySelector('#note').textContent")
            await say([0x91, n, 127]); await say([0x81, n, 0])
        elif typ in ("fader", "knob"):
            low = cid == "xfader" or cid.endswith(".pitch")
            for v in ([100, 80, 60, 40, 20, 5, 0] if low else [10, 30, 50, 70, 90, 110, 127]): await say([0xB1, n, v])
        else:
            v = 65 if cid == "browse.turn" else 127 if cid.endswith(".select") else 1
            for _ in range(5): await say([0xB1, n, v])
        if i == 5: await page.screenshot(path=os.path.join(OUT, "setup_step.png"))
        await page.wait_for_function("(i) => window.vjSetup.st.at > i", arg=i, timeout=8000)
    check("pressing a control that is already taken is refused, by name", dup is not None and "already taken" in dup, dup)
    await page.wait_for_selector("#end:not(.hidden)")
    lit = await page.evaluate("window.__midiOut.filter((m) => m[2] === 127).length")
    await page.click("#lights-yes")
    await page.fill("#device-name", "Fake DJ 2000"); await page.click("#save"); await page.wait_for_timeout(800)
    await page.screenshot(path=os.path.join(OUT, "setup_end.png"))
    dev = await page.evaluate("Object.values(window.vjSetup.stored())[0]")
    c, r = dev["controls"], dev["roles"]
    ok = (len(c) == len(steps) and dev["match"] == ["Fake DJ 2000"] and c["A.play"]["msg"] == "note" and c["A.play"]["ch"] == 2
          and c["browse.turn"].get("rel") == "offset" and c["A.select"].get("reverse") is True and "rel" not in c["A.jog"] and "reverse" not in c["A.jog"]
          and "invert" not in r["xfader"] and r["A.pitch"].get("invert") is True and "invert" not in r["A.fader"] and "invert" not in r["A.select"]
          and r["A.play"]["do"] == "cmd" and r["A.jog"]["do"] == "seek" and "noLed" not in c["A.play"] and c["A.fader"].get("noLed") is True)
    check("the setup learns every control asked for: its message, how its knobs count, which way its faders run; the roles are the reference ones",
          ok and lit >= 5, [len(c), len(steps), lit, c.get("browse.turn"), c.get("A.select"), r.get("xfader"), r.get("A.pitch")])
    # touching a control on the last screen lights its line
    await say([0x91, c["A.play"]["num"], 127]); await page.wait_for_timeout(100)
    hit = await page.evaluate("document.querySelector('.row.hit .n') ? document.querySelector('.row.hit .n').textContent : ''")
    check("on the last screen a touched control lights its line", hit == "PLAY", hit)
    # the controller page, open all the while, takes the file up without a reload
    await ctrl.wait_for_function(pill + " === 'Fake DJ 2000'", timeout=10000)
    speak = lambda bytes_: ctrl.evaluate("(b) => { window.__midiIn(b); window.vjMidi.flush(); }", bytes_)
    await speak([0xB1, c["A.fader"]["num"], 127]); await speak([0xB1, c["A.fader"]["num"], 64]); await ctrl.wait_for_timeout(200)
    op = float(await ctrl.evaluate("document.querySelector('.deck[data-deck=A] [data-param=opacity]').value"))
    for _ in range(2): await speak([0xB1, c["browse.turn"]["num"], 65])
    lvl = await ctrl.evaluate("document.querySelector('#library').dataset.browse || ''")
    await speak([0xB1, c["A.pitch"]["num"], 0]); await ctrl.wait_for_timeout(600); await speak([0xB1, c["A.pitch"]["num"], 2]); await ctrl.wait_for_timeout(600)
    sp = float(await ctrl.evaluate("document.querySelector('.deck[data-deck=A] [data-param=speed]').value"))
    check("the open controller page takes the new file up at once: fader, browse knob and the pitch fader built the other way all work", abs(op - 64 / 127) < 0.02 and lvl == "tabs" and sp > 1.8, [op, lvl, sp])
    await page.close()

async def catalog(ctx, check, logs):
    """Device files that come with the tool are fetched only when their controller is plugged in."""
    await ctx.add_init_script(FAKE_MIDI.replace("Fake DJ 2000", "PIONEER DDJ-400"))
    asked = []
    ctx.on("request", lambda r: asked.append(r.url.split("/midi/")[1].split("?")[0]) if "/midi/" in r.url else None)
    player, ctrl = await open_pages(ctx, logs)
    pill = "document.querySelector('#midi-status').textContent"
    await ctrl.wait_for_function(pill + ".includes('DDJ-400')", timeout=15000)
    text = await ctrl.evaluate(pill)
    files = sorted(set(a for a in asked if a.endswith(".json")))
    check("only the list and the plugged-in controller's own file are fetched, with the reference for its roles",
          files == ["community/pioneer-ddj-400.json", "index.json", "numark-mixtrack-pro.json"] and "untested" in text, [files, text])
    dev = json.load(open(os.path.join(ROOT, "midi", "community", "pioneer-ddj-400.json"), encoding="utf-8"))["controls"]
    say = lambda c, v: ctrl.evaluate("(b) => { window.__midiIn(b); window.vjMidi.flush(); }", [0xB0 | (c["ch"] - 1), c["num"], v])
    await say(dev["A.fader"], 127); await say(dev["A.fader"], 64); await ctrl.wait_for_timeout(200)
    op = float(await ctrl.evaluate("document.querySelector('.deck[data-deck=A] [data-param=opacity]').value"))
    for v in (0, 127, 64): await say(dev["xfader"], v)
    await ctrl.wait_for_timeout(200)
    xf = float(await ctrl.evaluate("document.querySelector('#crossfade').value"))
    # this unit's knobs count around 64, which its file does not say: 65 is one step, not minus sixty-three
    for _ in range(3): await say(dev["browse.turn"], 65)
    cur = await ctrl.evaluate("[document.querySelector('#library').dataset.browse || '', window.vjMidi.state.device.controls['browse.turn'].rel || '']")
    check("the controller obeys the file: fader, crossfader, and a knob that counts around 64 is recognised as such",
          abs(op - 64 / 127) < 0.02 and abs(xf - 0.5) < 0.02 and cur == ["tabs", "offset"], [op, xf, cur])

async def sound(ctx, check, logs):
    """Sliders that follow the sound: levels sent to the player move the picture, the slider stays; listening itself with Chrome's stand-in input."""
    await ctx.grant_permissions(["microphone"])
    player, ctrl = await open_pages(ctx, logs)
    await load_url(ctrl, "A", BASE + "test.mp4"); await ctrl.wait_for_timeout(1500)
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(2000)
    still = gray(await player.screenshot())
    # zoom follows the bass by 40 % of its range: nothing changes while nothing is heard
    await ctrl.evaluate("window.vjSound.set('A', 'zoom', 'low', 0.4)"); await ctrl.wait_for_timeout(400)
    quiet = gray(await player.screenshot())
    await ctrl.evaluate("window.__feed = setInterval(() => window.vjSound.feed({ low: 1, mid: 0, high: 0, beat: 0 }), 40)"); await ctrl.wait_for_timeout(500)
    loud = gray(await player.screenshot())
    slider = float(await ctrl.evaluate("document.querySelector('.deck[data-deck=A] [data-param=zoom]').value"))
    tag = await ctrl.evaluate("document.querySelector('.deck[data-deck=A] [data-param=zoom]').closest('label').dataset.mod || ''")
    await ctrl.evaluate("clearInterval(window.__feed)"); await ctrl.wait_for_timeout(900)
    after = gray(await player.screenshot())
    check("a slider set to follow the bass moves the picture while bass is heard, stays where it was put, and the picture comes back in silence",
          diff(still, quiet) < 0.5 and diff(quiet, loud) > 3 and slider == 1 and tag == "low" and diff(quiet, after) < 0.5, [diff(still, quiet), diff(quiet, loud), slider, tag, diff(quiet, after)])
    # the tapped tempo as a source needs no sound: brightness pulses on the beat
    await ctrl.evaluate("window.vjSound.set('A', 'zoom', '', 0)")
    await ctrl.evaluate("window.vjTempo.set(120, Date.now()); window.vjSound.set('A', 'brightness', 'tempo', 0.5)"); await ctrl.wait_for_timeout(300)
    means = []
    for i in range(8): means.append(mean(gray(await player.screenshot()))); await player.wait_for_timeout(45 * i)
    check("a slider following the tempo pulses on the tapped beat without any sound", max(means) - min(means) > 4, means)
    # the chooser: right-click a slider, pick a source; reset fx lets go of it
    await ctrl.click(".deck[data-deck=A] [data-param=contrast]", button="right")
    title = await ctrl.evaluate("document.querySelector('#mod-pop .mod-title').textContent")
    await ctrl.click("#mod-pop button[data-src=mid]"); await ctrl.keyboard.press("Escape")
    mods = await ctrl.evaluate("JSON.parse(JSON.stringify(window.vjSound.sound && Object.keys((() => { const o = {}; for (const l of document.querySelectorAll('.params label[data-mod]')) o[l.querySelector('input').dataset.param] = l.dataset.mod; return o; })())))")
    await ctrl.click(".deck[data-deck=A] [data-param=speed]", button="right"); nospeed = await ctrl.evaluate("document.querySelector('#mod-pop').classList.contains('hidden')")
    await ctrl.evaluate("document.querySelector('.deck[data-deck=A] .reset').click()"); await ctrl.wait_for_timeout(200)
    left = await ctrl.evaluate("document.querySelectorAll('.params label[data-mod]').length")
    check("right-click on a slider opens the chooser and takes a source; the clip's speed cannot follow; reset fx lets go of all", "contrast follows" in title and sorted(mods) == ["brightness", "contrast"] and nospeed and left == 0, [title, mods, nospeed, left])
    # following the music: beats heard every half second pull a tempo of 100 to 120 and put the beat on them
    beats = "([n, gap]) => new Promise((done) => { let t0 = 0, i = 0; const go = () => { if (!i) t0 = performance.now(); window.vjTempo.heard(Date.now()); if (++i < n) setTimeout(go, Math.max(0, t0 + i * gap - performance.now())); else done(); }; go(); })"
    place = "(() => { const m = JSON.parse(localStorage.getItem('vj-elato-controller') || '{}').master || {}; return [parseFloat(document.querySelector('#bpm').value), document.querySelector('#follow').className]; })()"
    await ctrl.evaluate("window.vjTempo.set(100, Date.now() - 137); window.vjTempo.follow(true)")
    await ctrl.evaluate(beats, [12, 500]); f1 = await ctrl.evaluate(place)
    on_beat = await ctrl.evaluate("import('./js/gl.js').then((m) => { const h = window.vjTempo.state.heard; const b = m.beatsNow({ bpm: parseFloat(document.querySelector('#bpm').value), beatAt: window.vjStateBeatAt() }, h[h.length - 1]); return Math.abs(b - Math.round(b)); })")
    # double stays double while the same music goes on
    await ctrl.click("#bpm-double"); await ctrl.evaluate(beats, [8, 500]); f2 = await ctrl.evaluate(place)
    # uneven beats change nothing; after a silence it runs on, no longer marked as on the music
    await ctrl.evaluate("(async () => { for (const g of [310, 720, 260, 900, 400]) { window.vjTempo.heard(Date.now()); await new Promise((r) => setTimeout(r, g)); } })()"); f3 = await ctrl.evaluate(place)
    await ctrl.wait_for_timeout(3200); f4 = await ctrl.evaluate(place)
    await ctrl.click("#tap"); f5 = await ctrl.evaluate(place)
    check("following: steady beats set the tempo and the place of the beat, double stays double, uneven beats and silence leave it running, a tap takes over",
          abs(f1[0] - 120) < 3 and "locked" in f1[1] and on_beat < 0.12 and abs(f2[0] - 240) < 6 and abs(f3[0] - f2[0]) < 0.2 and "locked" not in f4[1] and "on" in f4[1] and abs(f4[0] - f2[0]) < 0.2 and f5[1].strip() == "",
          [f1, round(on_beat, 3), f2, f3, f4, f5])
    # listening for real: Chrome's stand-in input beeps, and the levels move
    await ctrl.click("#sound-on"); await ctrl.wait_for_function("document.querySelector('#sound-on').classList.contains('on')", timeout=10000)
    seen = await ctrl.evaluate("new Promise((done) => { const top = { low: 0, mid: 0, high: 0, beat: 0 }; const t = setInterval(() => { const l = window.vjSound.sound.state.levels; for (const k in top) top[k] = Math.max(top[k], l[k]); }, 30); setTimeout(() => { clearInterval(t); done(top); }, 4000); })")
    await ctrl.screenshot(path=os.path.join(OUT, "sound.png"))
    await ctrl.click("#sound-on")
    check("listening turns the input into levels that move", max(seen["low"], seen["mid"], seen["high"]) > 0.3, seen)

async def fit(ctx, check, logs):
    """Fitting the output to the wall: corners, trim, mask and grid reach the player; a corner dragged on the output reaches the controller."""
    player, ctrl = await open_pages(ctx, logs)
    await ctrl.click(".tabs button[data-tab=gen]"); await ctrl.wait_for_selector("#results .card[data-key='gen:bars']")
    await ctrl.evaluate("document.querySelector(\"#results .card[data-key='gen:bars'] button[data-deck=A]\").click()"); await ctrl.wait_for_timeout(1200)
    from PIL import Image
    def at(png, x, y):          # brightness at a place given as fractions of the window
        im = Image.open(io.BytesIO(png)).convert("L"); return im.getpixel((int(x * (im.width - 1)), int(y * (im.height - 1))))
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(600)          # the test card has a moving sweep: held still, so that pictures can be compared
    plain = await player.screenshot()
    # the top-left corner pulled in to 30 % / 30 %: that part of the window goes black, the middle stays lit
    await ctrl.evaluate("window.vjFit.set({ corners: [[0.3, 0.3], [1, 0], [1, 1], [0, 1]] })"); await ctrl.wait_for_timeout(500)
    warped = await player.screenshot()
    tf = await player.evaluate("getComputedStyle(document.getElementById('stage')).transform")
    check("a corner pulled inwards warps the whole output: black where the picture has left, picture where it remains",
          tf.startswith("matrix3d") and at(plain, 0.08, 0.08) > 60 and at(warped, 0.08, 0.08) < 8 and at(warped, 0.7, 0.4) > 30, [tf[:40], at(plain, 0.08, 0.08), at(warped, 0.08, 0.08), at(warped, 0.7, 0.4)])
    # the fit panel: the button opens it, the grid shows on the output, arrow keys nudge the last corner and leave the crossfader alone
    await ctrl.click("#fit-toggle"); await ctrl.check("#fit-grid"); await ctrl.wait_for_timeout(300)
    grid = await player.evaluate("[!document.getElementById('grid').classList.contains('hidden'), document.querySelectorAll('#grid svg path').length > 5]")
    await ctrl.focus("#fit-pad")
    for _ in range(5): await ctrl.keyboard.press("ArrowRight")
    await ctrl.keyboard.press("Shift+ArrowDown")
    nudged = await ctrl.evaluate("[window.vjFit.get().corners[0], document.querySelector('#crossfade').value]")
    await ctrl.screenshot(path=os.path.join(OUT, "fit_panel.png")); await player.screenshot(path=os.path.join(OUT, "fit_output.png"))
    check("the grid shows on the output, and the arrow keys nudge a corner by a thousandth (a hundredth with Shift) without moving the crossfader",
          grid == [True, True] and abs(nudged[0][0] - 0.305) < 1e-6 and abs(nudged[0][1] - 0.31) < 1e-6 and float(nudged[1]) == 0, [grid, nudged])
    # a corner dragged on the output itself, while the grid shows: the controller follows
    box = player.viewport_size
    await player.mouse.move(box["width"] * 0.97, box["height"] * 0.96); await player.mouse.down()
    await player.mouse.move(box["width"] * 0.8, box["height"] * 0.85, steps=4); await player.mouse.up(); await ctrl.wait_for_timeout(400)
    br = await ctrl.evaluate("window.vjFit.get().corners[2]")
    check("a corner dragged on the output is taken up by the controller", abs(br[0] - 0.8) < 0.01 and abs(br[1] - 0.85) < 0.01, br)
    # closing the panel takes the grid away; ellipse and trim cut the picture; reset squares it again
    await ctrl.click("#fit-close"); await ctrl.wait_for_timeout(300)
    hidden = await player.evaluate("document.getElementById('grid').classList.contains('hidden')")
    await ctrl.evaluate("window.vjFit.set({ corners: [[0, 0], [1, 0], [1, 1], [0, 1]], mask: 'ellipse', trim: 0.1 })"); await ctrl.wait_for_timeout(400)
    oval = await player.screenshot(); clip = await player.evaluate("document.getElementById('stage').style.clipPath")
    await ctrl.evaluate("window.vjFit.set({ mask: 'none', trim: 0 })"); await ctrl.wait_for_timeout(400)
    back = await player.screenshot(); tf2 = await player.evaluate("getComputedStyle(document.getElementById('stage')).transform")
    check("closing the panel hides the grid; the ellipse with trim cuts the corners and edges off; at rest the output is as it was",
          hidden and "ellipse(40% 40%" in clip and at(oval, 0.08, 0.08) < 8 and at(oval, 0.5, 0.04) < 8 and at(oval, 0.5, 0.5) > 60 and tf2 == "none" and diff(gray(plain), gray(back)) < 0.5,
          [hidden, clip, at(oval, 0.08, 0.08), at(oval, 0.5, 0.04), at(oval, 0.5, 0.5), tf2, diff(gray(plain), gray(back))])
    # the fit survives a reload of the player and of the controller
    await ctrl.evaluate("window.vjFit.set({ corners: [[0.1, 0.05], [1, 0], [1, 1], [0, 1]] })"); await ctrl.wait_for_timeout(900)
    await player.reload(); await ctrl.wait_for_timeout(2500)
    p1 = await player.evaluate("window.vjFit.get().corners[0]")
    await ctrl.reload(); await ctrl.wait_for_function("window.vjFit && document.querySelector('#player-status').textContent.includes('connected')"); await ctrl.wait_for_timeout(500)
    c1 = await ctrl.evaluate("[window.vjFit.get().corners[0], document.querySelector('#fit-toggle').classList.contains('set')]")
    check("the fit is still there after the player and the controller are reloaded, and the fit button shows that one is set", p1 == [0.1, 0.05] and c1 == [[0.1, 0.05], True], [p1, c1])

async def autopilot(ctx, check, logs):
    """Autopilot: started by its switch it fills both decks from generators, fades between them, throws effects, never touches the master; a hand on the mixer switches it off."""
    player, ctrl = await open_pages(ctx, logs)
    await ctrl.evaluate("window.vjAuto.state.test = { round: 7, fade: 1.2, wait: 20 }")          # quick rounds for the test
    kinds = await ctrl.evaluate("(() => { const seen = {}; for (let i = 0; i < 300; i++) { const c = window.vjAuto.pool(); const k = c.key.startsWith('gen:milkdrop') ? 'milk' : c.key.startsWith('gen:isf-') ? 'isf' : c.gen ? 'own' : 'clip'; seen[k] = (seen[k] || 0) + 1; seen.bad = (seen.bad || 0) + (['gen:bars', 'gen:text', 'gen:isf-color-bars'].includes(c.key) ? 1 : 0); } return seen; })()")
    before = (await ctrl.evaluate(PLAYER_STATUS))["master"]
    await ctrl.click("#auto-toggle")
    seen = {"cf": [], "titles": set(), "fx": 0, "status": set()}
    for _ in range(34):
        await ctrl.wait_for_timeout(700)
        snap = await ctrl.evaluate("[parseFloat(document.querySelector('#crossfade').value), [...document.querySelectorAll('.deck .title')].map((e) => e.textContent), document.querySelectorAll('.deck .params:not(.gen-params) input[type=range][data-param]').length && [...document.querySelectorAll('.deck .params:not(.gen-params) input[type=range][data-param]')].filter((i) => i.value !== i.defaultValue && !['opacity', 'speed'].includes(i.dataset.param)).length, document.querySelector('#auto-status').textContent]")
        seen["cf"].append(snap[0]); seen["titles"].update(snap[1]); seen["fx"] = max(seen["fx"], snap[2]); seen["status"].add(snap[3].split(" ")[0])
    st = await ctrl.evaluate(PLAYER_STATUS)
    lit = max(gray(await player.screenshot()))
    on = await ctrl.evaluate("[document.querySelector('#auto-toggle').classList.contains('on'), !document.querySelector('#auto-panel').classList.contains('hidden')]")
    same_master = all(st["master"][k] == before[k] for k in before if k != "crossfade")
    check("the pool is generators of every kind and no test card when there is no library", kinds.get("own", 0) > 50 and kinds.get("milk", 0) > 30 and kinds.get("isf", 0) > 10 and kinds.get("bad") == 0 and "clip" not in kinds, kinds)
    check("autopilot fills both decks, goes to and fro between them more than once, with a picture on the output",
          on == [True, True] and "empty" not in [st["decks"][n]["meta"] and "x" or "empty" for n in "AB"] and min(seen["cf"]) < 0.05 and max(seen["cf"]) > 0.95 and len(seen["titles"] - {"empty"}) >= 3 and lit > 40,
          [on, min(seen["cf"]), max(seen["cf"]), sorted(seen["titles"])[:8], lit, sorted(seen["status"])])
    check("it throws effects on the decks and leaves the master effects, the strobe among them, alone", seen["fx"] >= 1 and same_master and st["master"]["strobe"] == 0 and st["master"]["strobeBeat"] == 0, [seen["fx"], same_master, st["master"]["strobe"]])
    # the kinds of change, each asked for in turn, with a tempo of 120 set: a recorder in the page notes the fader, deck B's blend and the mosh
    await ctrl.evaluate("""(() => { window.vjTempo.set(120, Date.now()); const q = (s) => document.querySelector(s);
      window.rec = []; setInterval(() => window.rec.push({ t: Date.now(), cf: parseFloat(q('#crossfade').value), blend: q('.deck[data-deck=B] [data-param=blend]').value,
        mosh: Math.max(parseFloat(q('.deck[data-deck=A] [data-param=crossMosh]').value), parseFloat(q('.deck[data-deck=B] [data-param=crossMosh]').value)), status: q('#auto-status').textContent }), 15); })()""")
    got = {}
    for kind in ("fade", "blend", "mosh", "cut"):
        await ctrl.evaluate("(k) => { window.vjAuto.state.test = { round: 5, fade: 2, wait: 20, kind: k }; }", kind)
        # wait for a round planned with this kind to begin and to arrive at the other end
        await ctrl.wait_for_function("window.vjAuto.state.step === 'fading' && window.vjAuto.state.kind === '%s'" % kind, timeout=30000)
        await ctrl.evaluate("window.recFrom = window.rec.length")
        await ctrl.wait_for_function("window.vjAuto.state.step !== 'fading'", timeout=20000); await ctrl.wait_for_timeout(200)
        got[kind] = await ctrl.evaluate("""(() => { const r = window.rec.slice(window.recFrom), beat = 500, at = window.vjAuto.state.fadeAt;
          const moving = r.filter((x, i) => i && x.cf !== r[i - 1].cf), mid = r.filter((x) => x.cf > 0.02 && x.cf < 0.98);
          const first = moving.length ? moving[0].t : 0, last = moving.length ? moving[moving.length - 1].t : 0;
          const bar = ((at - window.vjAuto.beat().at) % (4 * beat) + 4 * beat) % (4 * beat);
          return { ends: [r[0].cf, r[r.length - 1].cf], mid: mid.length, took: last - first, late: first - at, bar: Math.min(bar, 4 * beat - bar),
            blends: [...new Set(r.map((x) => x.blend))], blendEnd: r[r.length - 1].blend, moshMax: Math.max(...r.map((x) => x.mosh)), moshEnd: r[r.length - 1].mosh, status: [...new Set(r.map((x) => x.status))].join(' / ') }; })()""")
    crossed = lambda g: sorted(g["ends"]) == [0, 1]
    onbar = lambda g: g["bar"] < 3 and -5 <= g["late"] < 140
    check("with a tempo a fade starts on a bar line and lasts a whole number of beats", crossed(got["fade"]) and onbar(got["fade"]) and got["fade"]["mid"] > 20 and 1700 < got["fade"]["took"] < 2200 and got["fade"]["blends"] == ["normal"] and got["fade"]["moshMax"] == 0, got["fade"])
    check("a blend fade puts a blend mode on deck B for the fade and takes it off at the end", crossed(got["blend"]) and len(got["blend"]["blends"]) == 2 and got["blend"]["blendEnd"] == "normal" and not set(got["blend"]["blends"]) & {"multiply", "darken", "overlay", "hard-light"}, got["blend"])
    check("a mosh fade holds the outgoing picture by the mosh for the fade and lets go at the end", crossed(got["mosh"]) and got["mosh"]["moshMax"] == 0.9 and got["mosh"]["moshEnd"] == 0, got["mosh"])
    check("a cut goes over at once, on the bar line", crossed(got["cut"]) and got["cut"]["mid"] == 0 and onbar(got["cut"]) and "cutting" in got["cut"]["status"], got["cut"])
    await ctrl.evaluate("window.vjAuto.state.test = { round: 7, fade: 1.2, wait: 20, kind: 'fade' }")
    # a hand on the mixer takes over: the switch goes off and the crossfader stays where the hand left it
    await ctrl.click(".tempo #tap"); still_on = await ctrl.evaluate("document.querySelector('#auto-toggle').classList.contains('on')")
    box = await ctrl.evaluate("(() => { const r = document.querySelector('.deck[data-deck=A] [data-param=hue]').getBoundingClientRect(); return [r.left + r.width * 0.7, r.top + r.height / 2]; })()")
    await ctrl.mouse.click(box[0], box[1]); await ctrl.wait_for_timeout(300)
    off = await ctrl.evaluate("[document.querySelector('#auto-toggle').classList.contains('on'), document.querySelector('#auto-panel').classList.contains('hidden')]")
    c1 = await ctrl.evaluate("parseFloat(document.querySelector('#crossfade').value)"); await ctrl.wait_for_timeout(9000)
    c2 = await ctrl.evaluate("parseFloat(document.querySelector('#crossfade').value)")
    check("tapping the tempo leaves it running; a hand on a deck switches it off, and nothing moves any more", still_on and off == [False, True] and c1 == c2, [still_on, off, c1, c2])

async def scenes(ctx, check, logs):
    """Scenes: a look is stored in a slot and brought back whole; what belongs to the playing is left alone; scope, naming, undo, and they survive a reload."""
    player, ctrl = await open_pages(ctx, logs)
    await load_url(ctrl, "A", BASE + "test.mp4"); await ctrl.wait_for_timeout(1200)
    await ctrl.evaluate(CLICK_CMD, ["A", "pause"]); await ctrl.wait_for_timeout(700)
    val = "(k) => { const i = document.querySelector('.deck[data-deck=A] [data-param=' + k + ']') || document.querySelector('[data-master=' + k + ']'); return i.dataset.steps ? i.dataset.steps.split(',')[i.value] : i.value; }"
    vals = lambda: ctrl.evaluate("(ks) => { const f = " + val + "; return ks.map(f); }", ["hue", "kaleido", "blur", "opacity", "crt"])
    for k, v in (("hue", "120"), ("kaleido", "3")): await ctrl.evaluate(SET_PARAM, ["A", k, v])
    await ctrl.evaluate(SET_MASTER, ["crt", "0.8"]); await ctrl.wait_for_timeout(500)
    early = gray(await player.screenshot()); await ctrl.wait_for_timeout(4000)
    stored_at = await vals(); look = gray(await player.screenshot()); settle = diff(early, look); await ctrl.wait_for_timeout(700); still = diff(look, gray(await player.screenshot()))          # taken before the zoom is set to follow the tempo: after that the picture breathes
    await ctrl.evaluate("window.vjSound.set('A', 'zoom', 'tempo', 0.3)")
    await ctrl.click("#scenes .slot[data-i='0']", modifiers=["Shift"]); await ctrl.wait_for_timeout(300)
    slot = await ctrl.evaluate("[document.querySelector(\"#scenes .slot[data-i='0']\").className, window.vjScenes.list().filter(Boolean).length]")
    # the look is thrown away, something not in the scene is put on, and what belongs to the playing is changed
    await ctrl.evaluate("document.querySelector('.deck[data-deck=A] .reset').click()"); await ctrl.click("#master-reset")
    await ctrl.evaluate(SET_PARAM, ["A", "blur", "12"]); await ctrl.evaluate(SET_PARAM, ["A", "opacity", "0.5"]); await ctrl.wait_for_timeout(400)
    away = await vals(); await ctrl.wait_for_timeout(300); gone = diff(look, gray(await player.screenshot()))
    await ctrl.click("#scenes .slot[data-i='0']"); await ctrl.wait_for_timeout(600)
    back = await vals(); mod = await ctrl.evaluate("document.querySelector('.deck[data-deck=A] [data-param=zoom]').closest('label').dataset.mod || ''")
    st = (await ctrl.evaluate(PLAYER_STATUS))
    check("a scene stored with Shift-click comes back whole on a click: its effects, the master's, what follows the sound; what it does not hold goes to rest, and opacity is left as it is",
          "full" in slot[0] and "now" in slot[0] and slot[1] == 1 and away[:3] == ["0", "0", "12"] and back == [stored_at[0], stored_at[1], "0", "0.5", stored_at[4]] and mod == "tempo"
          and st["decks"]["A"]["params"]["hue"] == 120 and st["decks"]["A"]["params"]["kaleido"] == int(stored_at[1]) and st["master"]["crt"] == 0.8,
          [slot, stored_at, away, back, mod])
    await ctrl.evaluate(SET_PARAM, ["A", "opacity", "1"]); await ctrl.evaluate("window.vjSound.set('A', 'zoom', '', 0)"); await ctrl.wait_for_timeout(600)
    near = diff(look, gray(await player.screenshot()))          # the follow taken off again, so the paused picture stands still
    check("and the picture is the stored one again, not the look that was thrown away", near < 1 and gone > 5, [near, gone, settle, still])
    # the scope switches: without the master, the master is left alone
    await ctrl.uncheck("#scenes [data-scope=M]"); await ctrl.evaluate(SET_MASTER, ["crt", "0"]); await ctrl.evaluate(SET_PARAM, ["A", "hue", "0"])
    await ctrl.click("#scenes .slot[data-i='0']"); await ctrl.wait_for_timeout(400)
    part = await vals(); await ctrl.check("#scenes [data-scope=M]")
    check("with master switched out of the scope a scene changes the decks only", part[0] == "120" and part[4] == "0", part)
    # one deck's part only, as the autopilot asks for it: deck B takes the scene's (resting) look, deck A and the master stay
    await ctrl.evaluate(SET_PARAM, ["A", "hue", "40"]); await ctrl.evaluate(SET_PARAM, ["B", "hue", "200"]); await ctrl.evaluate(SET_MASTER, ["crt", "0.3"])
    await ctrl.evaluate("window.vjScenes.recall(0, { B: true })"); await ctrl.wait_for_timeout(300)
    one = await ctrl.evaluate("[document.querySelector('.deck[data-deck=A] [data-param=hue]').value, document.querySelector('.deck[data-deck=B] [data-param=hue]').value, document.querySelector('[data-master=crt]').value]")
    check("a scene asked for one deck changes that deck alone", one == ["40", "0", "0.3"], one)
    await ctrl.evaluate(SET_PARAM, ["A", "hue", "120"]); await ctrl.evaluate(SET_MASTER, ["crt", "0"])
    # a hand on a slider: the look is no longer the scene's
    box = await ctrl.evaluate("(() => { const r = document.querySelector('.deck[data-deck=A] [data-param=saturate]').getBoundingClientRect(); return [r.left + r.width * 0.8, r.top + r.height / 2]; })()")
    await ctrl.mouse.click(box[0], box[1]); await ctrl.wait_for_timeout(200)
    lit = await ctrl.evaluate("document.querySelector(\"#scenes .slot[data-i='0']\").classList.contains('now')")
    # store over it with the store button, then undo
    await ctrl.click("#scene-store"); await ctrl.click("#scenes .slot[data-i='0']"); await ctrl.wait_for_timeout(200)
    over = await ctrl.evaluate("[window.vjScenes.list()[0].A.saturate, !document.querySelector('#scene-undo').classList.contains('hidden')]")
    await ctrl.click("#scene-undo"); undone = await ctrl.evaluate("window.vjScenes.list()[0].A.saturate")
    check("a moved slider unlights the scene; store then a slot overwrites it, and undo store puts the old one back", lit is False and over[0] != 1 and over[1] is True and undone == 1, [lit, over, undone])
    # a name by right-click, Alt with a number, and the scenes are in the library folder and survive a reload
    await ctrl.click("#scenes .slot[data-i='0']", button="right"); await ctrl.fill("#scene-name", "neon"); await ctrl.keyboard.press("Enter")
    focus = await ctrl.evaluate("document.activeElement.id || document.activeElement.tagName")
    await ctrl.keyboard.press("Alt+Shift+Digit2"); await ctrl.evaluate(SET_PARAM, ["A", "hue", "0"]); await ctrl.keyboard.press("Alt+Digit1"); await ctrl.wait_for_timeout(1200)
    names = await ctrl.evaluate("[...document.querySelectorAll('#scenes .slot')].slice(0, 3).map((b) => b.textContent)")
    hue = (await vals())[0]
    served = await ctrl.evaluate("fetch('scenes').then((r) => r.json()).then((d) => d.scenes.filter(Boolean).length)")
    await ctrl.reload(); await ctrl.wait_for_function("window.vjScenes && document.querySelector('#player-status').textContent.includes('connected')"); await ctrl.wait_for_timeout(500)
    kept = await ctrl.evaluate("[...document.querySelectorAll('#scenes .slot')].slice(0, 3).map((b) => [b.textContent, b.classList.contains('full')])")
    check("a scene takes a name, Alt with a number stores and brings back, the scenes are saved to the library folder and are still there after a reload",
          names == ["1 neon", "2", "3"] and hue == "120" and served == 2 and kept == [["1 neon", True], ["2", True], ["3", False]], [names, hue, served, kept, focus])
    await ctrl.click("#scenes .slot[data-i='1']", button="right"); await ctrl.click("#scene-clear"); await ctrl.wait_for_timeout(200)
    check("clear empties a slot", await ctrl.evaluate("window.vjScenes.list().filter(Boolean).length") == 1, await ctrl.evaluate("window.vjScenes.list().filter(Boolean).length"))
    # a browser that has no scenes takes the library folder's, a while after start-up
    await ctrl.wait_for_timeout(1000)
    await ctrl.evaluate("(() => { const d = JSON.parse(localStorage.getItem('vj-elato-controller')); delete d.scenes; localStorage.setItem('vj-elato-controller', JSON.stringify(d)); window.onbeforeunload = null; })()")
    await ctx.add_init_script("if (location.pathname.endsWith('controller.html') && !sessionStorage.getItem('vjOnce')) { sessionStorage.setItem('vjOnce', '1'); const d = JSON.parse(localStorage.getItem('vj-elato-controller') || '{}'); delete d.scenes; localStorage.setItem('vj-elato-controller', JSON.stringify(d)); }")
    await ctrl.evaluate("sessionStorage.removeItem('vjOnce')"); await ctrl.reload(); await ctrl.wait_for_function("window.vjScenes")
    empty = await ctrl.evaluate("window.vjScenes.list().filter(Boolean).length")
    await ctrl.wait_for_function("window.vjScenes.list().filter(Boolean).length === 1", timeout=15000)
    check("a browser without scenes takes the library folder's a few seconds after start-up", empty == 0 and await ctrl.evaluate("document.querySelector(\"#scenes .slot[data-i='0']\").textContent") == "1 neon", empty)
    await ctrl.screenshot(path=os.path.join(OUT, "scenes.png"))

async def flight(ctx, check, logs):
    """The flight generator: the plane flies itself over hills on the player, the deck's pitch fader, EQ
    knobs and jog wheel fly it instead of doing their jobs while it is loaded, and get their jobs back after."""
    player, ctrl = await open_pages(ctx, logs)
    dev = json.load(open(os.path.join(ROOT, "midi", "numark-mixtrack-pro.json"), encoding="utf-8"))
    await ctrl.evaluate("(dev) => window.vjMidi.useDevice(dev)", dev)
    c = dev["controls"]
    send = lambda name, val: ctrl.evaluate("([n,v]) => { window.vjMidi.handle([0xB0, n, v]); window.vjMidi.flush(); }", [c[name]["num"], val])
    params = "(() => { const p = {}; for (const k of ['speed', 'hue', 'saturate', 'contrast', 'opacity']) p[k] = parseFloat(document.querySelector('.deck[data-deck=A] [data-param=' + k + ']').value); return p; })()"
    await ctrl.evaluate(SET_MASTER, ["crossfade", "0"])
    await ctrl.click(".tabs button[data-tab=gen]"); await ctrl.wait_for_selector("#results .card[data-key='gen:flight']")
    await ctrl.evaluate("document.querySelector(\"#results .card[data-key='gen:flight'] button[data-deck=A]\").click()"); await ctrl.wait_for_timeout(1500)
    a = gray(await player.screenshot()); await ctrl.wait_for_timeout(800); b = gray(await player.screenshot())
    await player.screenshot(path=os.path.join(OUT, "flight.png"))
    st = await ctrl.evaluate(PLAYER_STATUS)
    check("the flight generator draws hills that move by on the player", max(a) > 60 and diff(a, b) > 0.3 and not st["decks"]["A"]["error"], [max(a), diff(a, b), st["decks"]["A"]["error"]])
    res = await ctrl.evaluate("(() => { const r = document.querySelector('.deck[data-deck=A] .gen-res'); return [!r.classList.contains('hidden'), parseFloat(r.querySelector('input').value)]; })()")
    await ctrl.evaluate(SET_PARAM, ["A", "genRes", "1"]); await ctrl.wait_for_timeout(500)
    full = gray(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "genRes", "0.25"])
    check("the flight generator starts drawn at a quarter size, and its resolution slider draws it full size", res == [True, 0.25] and max(full) > 60, [res, max(full)])
    names = await ctrl.evaluate("[...document.querySelectorAll('.deck[data-deck=A] .gen-params label')].filter(l => !l.classList.contains('hidden') && l.querySelector('input[type=range]')).map(l => l.querySelector('span').textContent)")
    await ctrl.evaluate(SET_PARAM, ["A", "genD", "1"]); await ctrl.wait_for_timeout(1200)
    tall = gray(await player.screenshot()); fade = await ctrl.evaluate("window.vjFlight.A.plane.state.fade")
    await ctrl.evaluate(SET_PARAM, ["A", "genD", "0.5"]); await ctrl.wait_for_timeout(300)
    check("the terrain sliders are there and reshape the hills, without wrecking the plane",
          names == ["haze", "sun", "colour", "height", "frequency", "roughness", "water", "resolution", "controls", "hud", "hud hue"] and diff(full, tall) > 1 and fade == 0, [names, diff(full, tall), fade])
    # the HUD: green lines drawn into the picture, on by default, gone with its slider off
    def hud_green(png):
        from PIL import Image
        return sum(1 for r, g, b in Image.open(io.BytesIO(png)).convert("RGB").getdata() if g > r + 70 and g > b + 40)
    on = hud_green(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "hudLight", "0"]); await ctrl.wait_for_timeout(500)
    off = hud_green(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "hudLight", "1"]); await ctrl.wait_for_timeout(500)
    white = hud_green(await player.screenshot())
    await ctrl.evaluate(SET_PARAM, ["A", "hudLight", "0.5"]); await ctrl.evaluate(SET_PARAM, ["A", "hudHue", "0.0"]); await ctrl.wait_for_timeout(500)
    red = sum(1 for r, g, b in __import__("PIL.Image", fromlist=["Image"]).open(io.BytesIO(await player.screenshot())).convert("RGB").getdata() if r > g + 70 and r > b + 40)
    await ctrl.evaluate(SET_PARAM, ["A", "hudHue", "0.37"]); await ctrl.wait_for_timeout(300)
    check("the flight HUD draws green lines on the player at half light, none at 0, white ones at 1, and its hue turns them red",
          on > 500 and off < on / 10 and white < on / 4 and red > on / 2, [on, off, white, red])
    before = await ctrl.evaluate(params)
    plane = "(() => { const p = window.vjFlight.A.plane; return { inp: { ...p.input }, spin: p.state.spin, f: p.state.f }; })()"
    await send("A.pitch", 0); await send("A.mid", 0); await send("A.bass", 127)      # the pitch fader is inverted on this unit: 0 is its + end, nose up
    for _ in range(5): await ctrl.evaluate("([n]) => window.vjMidi.handle([0xB0, n, 3])", [c["A.jog"]["num"]])
    got = await ctrl.evaluate(plane)
    await ctrl.wait_for_timeout(300)
    after = await ctrl.evaluate(params)
    i = got["inp"]
    check("while flying, the pitch fader, mid and bass knobs and jog fly the plane and leave the deck's sliders alone",
          after == before and i["throttle"] > 0.99 and i["pitch"] > 0.99 and i["turn"] < -0.99 and got["spin"] > 0.1, [before, after, got])
    for v in (0, 64, 127): await send("A.treble", v)
    await ctrl.wait_for_timeout(500)
    check("the treble knob still sets the deck's hue", (await ctrl.evaluate(params))["hue"] != before["hue"], await ctrl.evaluate(params))
    await send("A.fader", 127); await send("A.fader", 40); await ctrl.wait_for_timeout(500)
    op = (await ctrl.evaluate(params))["opacity"]
    check("the volume fader still sets the deck's opacity", abs(op - 40 / 127) < 0.03, op)
    await ctrl.wait_for_timeout(1200)
    g1 = gray(await player.screenshot())
    check("the plane climbs with the pitch fader pulled towards you (the player is shown it)", (await ctrl.evaluate(plane))["f"][1] > 0.3 and max(g1) > 30, await ctrl.evaluate(plane))
    # realistic controls: the mid knob held off centre rolls the plane round and round instead of holding a bank
    bank = "(() => { const s = window.vjFlight.A.plane.state; return Math.atan2(-s.r[1], s.u[1]); })()"
    shown = await ctrl.evaluate("!document.querySelector('.deck[data-deck=A] [data-param=flightReal]').closest('label').classList.contains('hidden')")
    await send("A.pitch", 64); await send("A.mid", 0)
    await ctrl.wait_for_timeout(1500)
    arcade = [abs(await ctrl.evaluate(bank)) for _ in range(5)]
    await ctrl.evaluate("(() => { const i = document.querySelector('.deck[data-deck=A] [data-param=flightReal]'); i.value = 1; i.dispatchEvent(new Event('input')); })()"); await ctrl.wait_for_timeout(100)
    real = await ctrl.evaluate("window.vjFlight.A.plane.input.real")
    banks = []
    for _ in range(20): banks.append(abs(await ctrl.evaluate(bank))); await ctrl.wait_for_timeout(100)
    check("the controls slider is there for flight, and set to realistic the mid knob rolls the plane round instead of holding a bank",
          shown and real is True and max(arcade) < 1.5 and max(banks) > 2.5, [shown, real, arcade, banks])
    # realistic: a restart is on the approach to a runway (on the line through an airfield), and a plane
    # standing on the runway rolls with the throttle open and lifts off with the stick pulled
    await send("A.mid", 64)
    lined = await ctrl.evaluate("(() => { const p = window.vjFlight.A.plane; p.restart(0, 0); const s = p.state; return [s.pos[0] % 3000, s.grounded, Math.abs(s.f[2])]; })()")
    await ctrl.evaluate("(() => { const s = window.vjFlight.A.plane.state; Object.assign(s, { pos: [0, 0, -440], vel: [0, 0, 0], f: [0, 0, 1], u: [0, 1, 0], r: [1, 0, 0], grounded: true, nose: 0, spin: 0, grace: 0 }); })()")
    await send("A.pitch", 64); await send("A.bass", 127)
    await ctrl.wait_for_timeout(4000)
    rolling = await ctrl.evaluate("(() => { const s = window.vjFlight.A.plane.state; return [s.grounded, s.speed, s.fade]; })()")
    await send("A.pitch", 0)          # pulled towards you
    await ctrl.wait_for_timeout(9000)
    flying = await ctrl.evaluate("(() => { const s = window.vjFlight.A.plane.state; return [s.grounded, s.speed, s.vel[1], s.fade]; })()")
    await send("A.pitch", 64)
    await ctrl.evaluate("(() => { const i = document.querySelector('.deck[data-deck=A] [data-param=flightReal]'); i.value = 0; i.dispatchEvent(new Event('input')); })()")
    check("realistic: a restart lines up on a runway; on it the plane rolls under power and lifts off with the stick pulled",
          lined[0] == 0 and lined[1] is False and lined[2] == 1 and rolling[0] is True and rolling[1] > 8 and rolling[2] == 0 and flying[0] is False and flying[2] > 0 and flying[3] == 0,
          [lined, rolling, flying])
    # flight off the deck: the knobs pick their values up again (soft takeover) and then move them
    await ctrl.evaluate("document.querySelector(\"#results .card[data-key='gen:plasma'] button[data-deck=A]\").click()"); await ctrl.wait_for_timeout(600)
    await send("A.mid", 30); await ctrl.wait_for_timeout(600); await send("A.mid", 20); await ctrl.wait_for_timeout(200)
    sat = (await ctrl.evaluate(params))["saturate"]
    check("with the flight generator gone, the knobs do their own jobs again", "A" not in await ctrl.evaluate("Object.keys(window.vjFlight)") and sat != before["saturate"], [sat, before["saturate"]])

async def midisim(ctx, check, logs):
    """The on-screen Mixtrack Pro (mixtrack.html): the controller takes it as its MIDI device, its
    fader and buttons drive the decks, the LEDs come back to it, and closing it lets it go."""
    player, ctrl = await open_pages(ctx, logs)
    sim = await ctx.new_page()
    sim.on("pageerror", lambda e: logs.append(("sim", "pageerror", str(e)[:300])))
    await sim.set_viewport_size({"width": 1200, "height": 680})
    await sim.goto(BASE + "mixtrack.html")
    await ctrl.wait_for_function("window.vjMidi.state.sim === true", timeout=10000)
    pill = await ctrl.evaluate("document.querySelector('#midi-status').textContent")
    await sim.wait_for_function("document.getElementById('status').className === 'on'", timeout=5000)
    check("the simulator is taken as the controller's MIDI device", "simulator" in pill, pill)
    box = lambda cid: sim.evaluate("(id) => { const r = window.vjSim.els[id].getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }", cid)
    await ctrl.click(".tabs button[data-tab=gen]"); await ctrl.wait_for_selector("#results .card[data-key='gen:plasma']")
    await ctrl.evaluate("document.querySelector(\"#results .card[data-key='gen:plasma'] button[data-deck=A]\").click()"); await ctrl.wait_for_timeout(1000)
    x, y, w, h = await box("A.fader")
    await sim.mouse.move(x + w / 2, y + 2); await sim.mouse.down()
    for i in range(1, 11): await sim.mouse.move(x + w / 2, y + h * i / 10)
    await sim.mouse.up(); await ctrl.wait_for_timeout(800)
    op = float(await ctrl.evaluate("document.querySelector('.deck[data-deck=A] [data-param=opacity]').value"))
    check("dragging the simulator's channel fader A down takes deck A's opacity down", op < 0.1, op)
    lit = lambda cid: sim.evaluate("(id) => window.vjSim.els[id].classList.contains('lit')", cid)
    led0 = await lit("A.play")
    x, y, w, h = await box("A.play")
    await sim.mouse.click(x + w / 2, y + h / 2); await ctrl.wait_for_timeout(800)
    led1 = await lit("A.play")
    check("the simulator's play button pauses deck A and its LED follows", led0 is True and led1 is False, [led0, led1])
    await sim.mouse.click(x + w / 2, y + h / 2); await ctrl.wait_for_timeout(500)
    x, y, w, h = await box("A.scratch")
    await sim.mouse.click(x + w / 2, y + h / 2, button="right"); await ctrl.wait_for_timeout(300)
    shift = await ctrl.evaluate("window.vjMidi.state.shift.A")
    await sim.mouse.click(x + w / 2, y + h / 2); await ctrl.wait_for_timeout(300)
    unshift = await ctrl.evaluate("window.vjMidi.state.shift.A")
    check("a right-click latches the simulator's scratch button down (the shift layer) until clicked again", shift is True and unshift is False, [shift, unshift])
    await sim.close(); await ctrl.wait_for_timeout(500)
    gone = await ctrl.evaluate("[window.vjMidi.state.sim, document.querySelector('#midi-status').textContent]")
    check("closing the simulator lets it go", gone[0] is False and "simulator" not in gone[1], gone)

SCENARIOS = {"scenes": scenes, "autopilot": autopilot, "fit": fit, "sound": sound, "catalog": catalog, "setup": setup, "scrub": scrub, "picture": picture, "camera": camera, "smoke": smoke, "reload": reload, "crop": crop, "proxy": proxy, "youtube": youtube, "adapt": adapt, "stick": stick, "search": search, "unplug": unplug, "logging": logging, "mia": mia, "midi": midi, "flight": flight, "midisim": midisim, "lightshow": lightshow}

async def run(names, keep):
    from playwright.async_api import async_playwright
    check = Check(); logs = []
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True, channel="chrome", args=CHROME_ARGS)
        try:
            for name in names:
                print(f"[{name}]")
                ctx = await browser.new_context(viewport={"width": 1280, "height": 720})
                ctx.set_default_timeout(120000); ctx.set_default_navigation_timeout(120000)
                try:
                    await SCENARIOS[name](ctx, check, logs)
                except Exception as e:
                    check(f"{name} scenario completes", False, repr(e)[:200])
                finally:
                    await ctx.close()
        finally:
            await browser.close()
    problems = [l for l in logs if l[1] in ("error", "pageerror") and "proxy/info" not in l[2] and "404" not in l[2]]   # the proxy probe 404s on a static server, by design
    check("no console errors or page errors", not problems, problems[:3])
    return check.failed

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--clip"); ap.add_argument("--scenario", default="all"); ap.add_argument("--keep", action="store_true")
    a = ap.parse_args()
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from watchdog import take_lock
    if not take_lock(): sys.exit("another automated browser run of these tests is going on this machine; run the browser tests when it is done")
    clip = a.clip or find_clip()
    if not clip or not os.path.exists(clip):
        sys.exit("no test clip: plug in the stick (vj-elato/clips/destockd-index.json) or pass --clip <file.mp4>")
    shutil.rmtree(SITE, ignore_errors=True); os.makedirs(OUT, exist_ok=True)
    subprocess.run([sys.executable, os.path.join(ROOT, "tools", "make_portable.py"), SITE], check=True, stdout=subprocess.DEVNULL)
    site = os.path.join(SITE, "vj-elato")
    shutil.copy(clip, os.path.join(site, "test.mp4"))
    shutil.copy(clip, os.path.join(site, "clips", "stick-test.mp4"))      # seen by the server's library scan
    print(f"site: {site}\nclip: {clip}")
    names = list(SCENARIOS) if a.scenario == "all" else [a.scenario]
    failed = []
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from watchdog import Watchdog, builds_running, other_browsers
    if other_browsers(): sys.exit("another automated browser is running on this machine; run the browser tests when it is done")
    # VJ_BUILD_OK=1: the user has said the thing that looks like a build (an idle dev server) may stay up
    if os.environ.get("VJ_BUILD_OK") != "1" and builds_running(): sys.exit("a build or install is running on this machine; run the browser tests later")
    # the run carries its own hard limits: a deadline and a memory ceiling for the browser,
    # because a tool timeout would not stop it
    deadline = 420 * max(1, len(names)) if a.scenario != "all" else 1800
    with Watchdog(deadline_s=deadline, max_mb=1500, trace=os.environ.get("VJ_MEMTRACE") == "1") as dog:
        # smoke/reload/crop run against plain static hosting (as on GitHub Pages: no proxy),
        # the proxy scenario against the full local server
        for flags, group in ((["--no-proxy"], [n for n in names if n not in ("proxy", "youtube", "adapt", "stick", "search", "unplug", "logging")]),
                             (["--cache-gb", "1", "--unplug-flag", os.path.join(OUT, "unplugged.flag")], [n for n in names if n in ("proxy", "youtube", "stick", "search", "unplug", "logging", "mia")]),
                             (["--cache-gb", "1", "--fake-speed", "youtube=1.2"], [n for n in names if n == "adapt"])):
            if not group or dog.fired: continue
            srv = subprocess.Popen([sys.executable, os.path.join(ROOT, "tools", "serve.py"), str(PORT), site, "--no-browser", *flags], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                # wait until the server answers: on a cold disk Python takes longer to start than any fixed pause
                import urllib.request
                for _ in range(60):
                    try: urllib.request.urlopen(BASE + "index.html", timeout=1).read(); break
                    except Exception: time.sleep(0.25)
                print(f"server flags: {' '.join(flags)}")
                failed += asyncio.run(run(group, a.keep))
            finally:
                srv.terminate(); srv.wait(timeout=10); time.sleep(0.5)
        if dog.fired: failed.append(f"watchdog ({dog.fired})")
    if not a.keep: shutil.rmtree(SITE, ignore_errors=True)
    print("\n" + ("ALL PASSED" if not failed else f"FAILED: {', '.join(failed)}"))
    sys.exit(1 if failed else 0)

if __name__ == "__main__":
    main()
