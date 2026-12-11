# Tests

`e2e.py` drives the real pages in Google Chrome: it stages the site, serves it with
`tools/serve.py`, opens the player and the controller as two tabs and checks the things
that broke while the tool was built.

```
pip install playwright pillow
python tests/e2e.py                 # all scenarios
python tests/e2e.py --scenario reload
python tests/e2e.py --clip path/to/clip.mp4
```

Scenarios:

- **smoke** – cards render without overlapping, the tabs find each other, a local clip
  plays on WebGL, a Destockd stream falls back to the CSS layer, deck and master effects
  change the picture, the TV set slides, rolls and breaks up a paused picture, the VHS
  tape, its detail rim on its own, the camera smear on a brightened picture, the CRT tube with its tube types and colour fringes, and the feedback blur, vanishing point and key each change it, and a
  reset leaves it untouched, each of the 32 deck looks (palette, edges, halftone … displace), the three cross effects (the other deck pushes, cuts and tints this one, with its own effects on; greyed out while the other deck is empty or a stream), the Generators filter (built in, MilkDrop, ISF), MilkDrop (a card and a ready-made still per preset, a card on a deck that shows MilkDrop only changes the preset, its library is fetched only when picked, it draws and moves on the player, another preset is another picture, the controller does not load it, and a deck that loads something else lets it go), the transition mosh (a still picture carried along by the other deck's movement, holding still when that deck stops), bloom (the picture goes on pouring after the other deck has stopped) and melt (by the deck's own movement, usable beside a stream)
  changes it and leaves it untouched at zero, LED wall and halftone layer, strobe blinks, four taps set the tempo and the strobe tied to it blinks by the beat, the crossfader is linear, reset fx resets,
  the generators tab lists the seventeen generators and the thirteen made from ISF shaders with thumbnails, every ISF one draws and answers its first slider, a generator's settings show as rows (colour, switch, choice, point) that change the picture and sit in the knobs' list, a knob on a colour turns its hue, each draws a moving picture, a paused one holds still and
  answers its slider and a deck look, the text generator draws what is typed, the preview's CSS videos are cut off at
  the output pane, and a second player window is named on the pill.
- **many_streams.py** (its own script, `python tests/many_streams.py`) – six long videos play through the proxy until the
  browser stops reading ahead, then two more are asked for: they must become playable and the server must still answer
  at once. Needs ffmpeg: it makes a two-minute, 60 MB video for the run and deletes it afterwards (or pass `--big`).
  Also in smoke: random fx throws two to four effects, bypass shows the deck plain while the sliders stay, the master's bypass.
- **reload** – reloading the controller restores clips and settings, leaves the player
  playing and resumes the previews in sync; reloading the player resumes where it was.
- **crop** – the 4:3 bars button trims the pillarbox so cover differs from contain.
- **proxy** – a Destockd stream goes through the local proxy and plays on WebGL, fetch on play
  stores the whole clip in the cache, a second play comes from the cache, the toggle reaches the server,
  keep moves the cached clip into the clips folder (and it still plays), and a card's keep button downloads
  a clip that was not cached and turns the card local.
- **youtube** – a YouTube link resolves through yt-dlp and plays on WebGL (skipped without yt-dlp).
- **adapt** – with a faked 1.2 Mbps link the server picks a rendition below 720p.
- **stick** – the server lists the tool folder's `clips` (no folder picker), a clip without a sibling image gets a
  grabbed thumbnail, plays as a same-origin URL on WebGL, and the star writes the collections file.
- **search** – the YouTube tab searches through yt-dlp, a result plays through the proxy, and a
  resolve carries a SponsorBlock segment list, Random IMG searches a random `IMG_nnnn` and lists the results,
  each tab keeps its own search text and the results survive a visit to another tab, and the page's text cannot be selected while a text box's can.
- **unplug** – with the stick simulated absent (the server's `--unplug-flag`) the server reports it,
  stick requests answer 503 and the controller shows it; when it is back the library rescans and a
  playing stick clip is still playing.
- **camera** – with Chrome's fake capture device: the Cameras tab lists it, it plays live on WebGL, takes a deck look,
  pause freezes it, both decks show it at once, and a reloaded player opens it again.
- **picture** – a link to a picture in the URL tab loads as a still on WebGL, shows in the preview, takes a deck look,
  has no scrub bar, a reloaded player gets it back, and an animated GIF plays its frames and holds on pause.
- **scrub** – dragging the scrub bar keeps a picture on screen, playing or paused, and ends where the bar was let go.
- **scenes** – a look stored with Shift-click comes back whole on a click (effects, master, what follows the sound),
  opacity left alone; the scope switches; a moved slider unlights the slot; store and undo store; a name, Alt with a
  number, the scenes in the library folder and after a reload; clear.
- **autopilot** (also) – each kind of change asked for in turn with a tempo of 120: a fade starts on a bar line and
  lasts whole beats, a blend fade puts a mode on deck B and takes it off, a mosh fade holds the outgoing deck and lets
  go, a cut goes over at once on the bar line.
- **autopilot** – its pool without a library is generators of every kind and no test card; switched on it fills both
  decks, fades to and fro, throws effects and leaves the master alone; tapping the tempo leaves it running, a hand on a
  deck switches it off.
- **fit** – a corner pulled inwards warps the player's whole output, the grid shows, arrow keys nudge a corner and
  leave the crossfader alone, a corner dragged on the output reaches the controller, ellipse and trim cut the picture,
  and the fit survives reloads of both pages.
- **sound** – a slider set to follow the bass moves the player's picture while bass levels arrive and not in silence,
  the slider itself stays; one following the tempo pulses without sound; the right-click chooser; listening for real
  with Chrome's stand-in input. Following: steady beats set the tempo and the place of the beat, double stays double,
  uneven beats and silence leave it running, a tap takes over.
- **catalog** – a simulated Pioneer DDJ-400: only the list, that controller's file and the reference for its roles are
  fetched; fader and crossfader obey it; a knob that counts around 64 is recognised from what it sends.
- **setup** – the guided setup with a simulated controller built unlike the Mixtrack (other channel, a knob that
  counts around 64, one that counts backwards, faders the other way round): every control is learnt, a control already
  taken is refused, the file is saved, and the open controller page takes it up and obeys it.
- **flight** – the flight generator draws moving hills on the player, starts at a quarter of the size and draws full size from its resolution slider, its height, frequency, roughness and water sliders reshape the hills without wrecking the plane; its HUD draws green lines on the player at half light, none at 0, white ones at 1, and red ones with its hue turned; its controls slider, set to realistic, turns the mid knob into a roll rate, a realistic restart lines the plane up on a runway, and on it the plane rolls under power and lifts off with the stick pulled; while it is loaded, the deck's pitch fader, mid and bass
  knobs and jog wheel fly the plane and leave the deck's sliders alone, the treble knob and volume fader keep their jobs,
  and the pitch fader pulled towards you makes it climb; with another generator on the deck the knobs do their own jobs again.
- **midi** – synthetic messages from the Mixtrack Pro map: crossfader, soft takeover, toggles, momentary buttons,
  the shift layer, the jog wheel turning the picture past 180 degrees and on, the fill factor of a turned picture,
  and the browse knob walking the tabs, then one line of search box, collections and clips, opening the collections and a clip's buttons with press, BACK,
  LOAD A, a mouse click opening a clip, the collections list by mouse and keyboard (type a name, Enter, Escape); the tabs stay in one row and their arrows scroll them.
- **midisim** – the on-screen Mixtrack Pro (`mixtrack.html`): the controller takes it as its MIDI device; its channel
  fader takes deck A's opacity down, its play button pauses the deck and the LED follows, a right-click latches scratch
  (shift) until clicked again, and closing the page lets it go.
- **logging** – a load and a failed load from both pages and the server's own header land in the
  session file in the tool folder's `logs`, nothing is written above that folder, and there is no status chatter.

Why it is set up the way it is:

- **Installed Chrome, not Playwright's Chromium.** The bundled Chromium has no H.264
  decoder, so every Destockd and archive.org clip fails to load in it.
- **GPU flags.** Without `--use-angle=d3d11 --enable-gpu --ignore-gpu-blocklist` headless
  Chrome renders WebGL in software and crawls.
- **A server with byte ranges.** Python's `http.server` has none; a `<video>` served by it
  cannot seek, and the preview drift correction then looks broken.
- **The clip comes from the stick.** It is 12 MB and not worth committing; the test finds
  the first drive with `vj-elato/clips/destockd-index.json`, or takes `--clip`.

These cannot run on GitHub's runners (no GPU, no H.264 Chrome), which is why the Pages
workflow does not call them.

## Without a browser

`python tests/flaky_source.py` puts the server in front of a local video source that hangs up
after 150 kB of every answer. The proxy must still hand over the whole file and the whole of a
byte range, and the cache must store a complete copy (downloads pick up with a Range request
where the connection broke).
