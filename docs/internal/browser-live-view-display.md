# Browser live view: stream the display

A headful browser's live view should stream its whole X display over RFB.
TigerVNC's `Xvnc` replaces `Xvfb` as the display server, noVNC draws it in the
page, and the control plane relays and filters the stream with the same live
links and handoff lock it uses for CDP today. Headless browsers keep the CDP
screencast.

Status (2026-12-04): implemented in PR #4018 (see "What the PR does
differently" at the end). The numbers below are the prototype's, on Dev. The
bench that produced them is `verify/live-view/`.

## The decision

| Question | Answer |
|---|---|
| What streams a headful browser | TigerVNC `Xvnc` 1.12 (Ubuntu jammy) as the display server, listening only on a Unix socket in the guest |
| What the viewer runs | noVNC (`@novnc/novnc`, MPL-2.0), unmodified |
| Transport | RFB inside the WebSocket the preview gateway already relays: no UDP, no TURN, no new port |
| Who may connect | a live link only, checked and filtered by the control plane (`liveRelay.ts`); a CDP URL's preview token is refused on the stream's path |
| Headless browsers | CDP screencast, as today |
| Why | Key to pixel 31 ms against 110 ms (medians of six runs). About 32 frames a second against 13 while a heavy page scrolls. The browser keeps most of its own pace: 32 fps against 40 with no viewer, where the screencast leaves it 13. Pixel-exact at rest. |
| What it costs | 18-45 Mbit/s (median 29) while a heavy page scrolls nonstop, where the screencast sends 15-21 for a third of the frames. About a third of a vCPU while the screen changes, nothing while it is still. One 1.1 MB package. |

## What hosted browsers use

Checked 2026-12-03/04 from each vendor's shipped code or docs.

| Vendor | Live view | Source |
|---|---|---|
| Browser Use Cloud | CDP `Page.startScreencast`, JPEG quality 80, up to 1920x1080, acked per frame, drawn as `data:` images. No VNC, no Rust. | `live.browser-use.com/_next/static/chunks/994-409eaf1c592bc17b.js`; `github.com/browser-use/sdk` `docs/cloud/browser/live-preview.mdx` |
| Browserbase | A patched Chrome DevTools frontend in screencast mode: CDP screencast, JPEG quality 100 (85 in high density) | `browserbase.com/devtools-fullscreen-compiled/assets/screencast-*.js` |
| Steel | Headful sessions: WebRTC, H.264, 20 fps (their docs; server not public). Open-source `steel-browser` and headless: CDP screencast, JPEG 75, acks paced to 30 fps | `steel.dev/docs/observability/live-view`; `steel-dev/steel-browser` `api/src/plugins/browser-socket/page-screencast.ts` |
| Kernel | neko v3 (Go, GStreamer, Pion), WebRTC, VP8 by default, media through a hosted TURN service over TLS on 443 | `kernel/kernel-images` `images/chromium-headful/neko.yaml`; `kernel.sh/docs/info/network-access.md` |
| Anchor | x11vnc and a customised noVNC (quality 6, compression 2); CDP screencast where there is no display | `live.anchorbrowser.io` `viewer-router.js`, `app/ui.js` |
| Hyperbrowser | noVNC `vnc.html` over WSS; server not visible | `app.hyperbrowser.ai` LiveView chunk; `hyperbrowserai/ui-components` `HyperbrowserVncViewer.tsx` |
| E2B Desktop, Anthropic's computer-use demo, Bytebot | Xvfb, x11vnc and noVNC behind websockify | `e2b-dev/E2B` `e2b_desktop/main.py`; `anthropics/claude-quickstarts` `computer-use-demo`; `bytebot-ai/bytebot` supervisord.conf |

The pinned headful image is Kernel's (`onkernel/chromium-headful`), so it
ships `neko`, `/etc/neko/neko.yaml` (default passwords `admin` and
`live-view-read-only`), `ffmpeg` and `xdotool`. Our supervisor replaces the
image's entrypoint and never starts neko.

## Measurements

### How

- **Where:** Dev (`api-dev`, eu-west), two headful browsers (2 vCPU,
  2 GiB, the managed US residential proxy), 2026-12-04 00:00-01:10 UTC.
- **Viewer:** headless Chrome for Testing 159 (Playwright) on a PTXP box
  with a 15 ms ping to the sandbox edge.
- **Path:** every stream took the real path: preview host, control-plane
  gateway (`sandboxProxy.ts`), host edge, guest. The CDP rows used the
  browser's CDP URL: Dev ran 9ae94c605, which has no live links yet, so the
  live relay's per-message `JSON.parse` is not in these numbers.
- **Prototype servers in the guest:** started by exec and exposed through
  `POST /v1/sandboxes/:id/expose`. RFB went through `websockify`. For the
  `Xvnc` rows, the supervisor's `Xvfb` was swapped for the server under test
  on `:1`, and Chromium was restarted maximized under openbox
  (`verify/live-view/guest/swapx.sh`).
- **Bench:** `verify/live-view/run.mjs` drives one row: the agent side over
  the browser's CDP URL, the viewer in `www/` (noVNC 1.6.0, KasmVNC's own
  client, or the screencast and H.264 harness). `fetch-clients.sh` fetches
  both clients, checked by sha256. The guest scripts are in `guest/`.
- **Key to pixel:** 30 key presses through each stream's own input path:
  CDP `Input.dispatchKeyEvent`, an RFB `KeyEvent`, or `xdotool` for H.264.
  A 200x200 box flips between black and white on `keydown`. The time runs
  from the send to the first decoded frame where the box's centre flipped.
  KasmVNC's own client runs unmodified, so for it the clock starts at the
  viewer's `keydown` and the frame counter hooks the page's canvas draws.
- **Scroll:** the agent scrolls `bbc.com/news` 14 px per animation frame
  for 10 s over its own CDP connection.
  - *Page fps* is the page's own `requestAnimationFrame` rate: how fast
    Chromium renders.
  - *Viewer fps* counts the frames decoded.
  - *Mbit/s* counts the bytes received.
  - *CPU* comes from `/proc` over the same 10 s.
- **At rest:** a static text page. PSNR of the viewer's picture against a
  lossless capture of its own source: `Page.captureScreenshot` for CDP, an
  `x11grab` of `:1` for the display streams.

### Results

One browser, back to back (2026-12-04 00:29-00:52 UTC).

| Stream | Key to pixel p50 / p90 (ms) | Page fps | Viewer fps | Frame gap p95 (ms) | Mbit/s | Stream CPU (% of one vCPU) | At rest, PSNR vs source |
|---|---|---|---|---|---|---|---|
| No viewer | | 32.4 | | | | | |
| CDP screencast, JPEG 72, up to 1600x1000 (today) | 108 / 115 | 14.1 | 14.7 | 219 | 18.3 | 19, inside Chromium | 18.2 dB (scaled down) |
| CDP screencast, JPEG 80, up to 1920x1080 (Browser Use's settings) | 110 / 114 | 13.9 | 14.1 | 276 | 28.3 | 36, inside Chromium | 32.5 dB |
| x11vnc on Xvfb, noVNC quality 6 | 37 / 39 | 37.6 | 14.4 | 149 | 13.1 | 33, plus 14 more in Xvfb | 36.7 dB |
| **TigerVNC Xvnc, noVNC quality 6** | **36 / 36** | **39.1** | **36.0** | **71** | 36.4 | 37 | **63.2 dB (pixel-exact)** |
| TigerVNC Xvnc, noVNC quality 4 | 33 / 35 | 37.6 | 41.8 | 66 | 29.9 | 37 | same picture as quality 6 |
| TigerVNC Xvnc, noVNC quality 2 | 33 / 34 | 33.5 | 39.1 | 74 | 27.5 | 36 | same picture as quality 6 |
| KasmVNC 1.5.2 and its own client | 61 / 66 | 30.3 | 16.2 | 167 | 18.1 | 48 | 43.3 dB |
| H.264: ffmpeg `x11grab`, x264 ultrafast, 1080p30, decoded by WebCodecs | 122 / 133 | 16.9 | 33 (repeats) | 83 | 0.86 | 82 | 30.8 dB |

Stream CPU is net of what the same process costs with no viewer (Xvfb used
7.9%). Idle traffic was 0 for every stream except the H.264 prototype, which
encodes 30 frames a second whatever happens. The at-rest column was measured
afterwards (00:40-01:05 UTC), on the second browser for the CDP and H.264
rows.

### Repeats

The three main rows, six runs each on two browsers (two VMs), the last four
interleaved, 2026-12-04 00:29-00:56 UTC. TigerVNC was the display server for
every CDP and no-viewer run in the interleaved sets.

| Stream | Key to pixel p50, ms | Page fps | Viewer fps | Mbit/s | Frame gap p95, ms |
|---|---|---|---|---|---|
| No viewer (5 runs) | | 39.7 (28.2-47.1) | | | |
| CDP screencast (today) | 110 (106-115) | 13.3 (10.6-17.9) | 13.6 (11.8-17.8) | 17.2 (14.6-21.1) | 220 (100-232) |
| TigerVNC Xvnc, quality 6 | 31 (27-36) | 32.4 (15.0-39.1) | 35.5 (19.7-37.3) | 29.4 (17.5-44.6) | 86 (71-175) |

Each cell is the median, with the range in brackets.

- The slowest TigerVNC run (15 page fps) began 4 s after Chromium restarted
  on the new display.
- Page fps varies with the host: the same page with no viewer ran at 28 to
  47 fps.
- A VNC update can carry part of a page frame, so the viewer can count more
  updates than the page drew. Compare the lower of the two columns.
- `Xtigervnc` used 27-59% of one vCPU with a viewer (median 44%), and 10% as
  a plain display server with none.

### What the numbers say

- **The screencast slows the browser itself.** With a screencast open,
  Chromium rendered 13 fps (median of six) instead of 40: every frame is
  read back and encoded inside its own compositor, on the same two vCPUs.
  Quality and size settings do not change that: quality 50 at 1280x800 also
  gave 15 fps (93 ms, 10.4 Mbit/s, on the second browser). A display stream
  reads the framebuffer the X server already holds, and the page kept most
  of its pace (32 fps).
- **TigerVNC keeps up with the page.** It is the X server, so it knows what
  changed without polling or copying. It encodes on change only, and its
  continuous updates and fences (both in noVNC) push frames without a
  request round trip. x11vnc polls a framebuffer it does not own: at the
  same quality it delivered 14 fps.
- **It is pixel-exact at rest.** TigerVNC follows lossy updates with a
  lossless refresh (`EncodeManager::writeLosslessRefresh`), so the quality
  level only changes what a moving picture looks like. At rest the picture
  was the same at every level tried. Lowering the level from 6 to 2 saved
  a quarter of the bandwidth while scrolling.
- **H.264 wins only on bandwidth.** Software x264 at 1080p30 took 80% of a
  vCPU, which halved the page's own rate, and latency went to 122 ms. It
  would be the choice with hardware encoding or a much thinner pipe.
- **KasmVNC is built for this, but costs more here.** Key to pixel was
  61 ms (its client draws on animation frames), its encoder took 48% of a
  vCPU, and its protocol "has broken from the RFB specification", so it
  needs its own 3.5 MB client. Its H.264 mode did not engage in two
  configurations. Its server also waits 10 s per STUN server at start
  unless `-publicIP` is set, because our UDP is blocked.

## Headless browsers

A headless Chromium has no display, so its live view stays a CDP
screencast. Every setting measured lands at 14-15 fps and slows the page the
same way. A live view that matters, such as a handoff for a login or a
CAPTCHA, should run on a headful browser: same size, same price, and it
starts from a warm image too. A running browser cannot change kind, so the
choice belongs at create.

## Security

### What a raw display would give away

The display carries real keyboard and mouse events, so it reaches whatever
Chromium's own UI reaches, not only the page. On a Dev headful browser with
no extra policy, these went through `xdotool`, as a VNC control link's
events would:

| Input | Result |
|---|---|
| F12 | DevTools opened (`devtools://devtools/bundled/...`) |
| Ctrl+L, `chrome://settings/passwords`, Enter | loaded |
| Ctrl+L, `file:///var/lib/platinum-browser/`, Enter | the profile directory was listed |
| Ctrl+O | a native "Open File" dialog opened |

A control link must not read cookies, open `file://`, or reach Chromium's
own pages (`docs/browsers.md`, Live view), so the stream needs four guards.

### The guards

1. **Chromium policy** for every browser that streams its display, written
   by the supervisor before Chromium starts, as the restricted policy is.
   This is the policy tested:

   ```json
   {
     "URLBlocklist": ["chrome://*", "devtools://*", "file://*", "view-source:*", "chrome-untrusted://*"],
     "URLAllowlist": ["chrome://newtab", "chrome://new-tab-page", "chrome://top-chrome"],
     "AllowFileSelectionDialogs": false
   }
   ```

   The shipped one also blocks Chromium's DevTools port on any host
   (`*:9222`), as `restrictedPolicy` does, and drops the new tab page from
   the allowlist once #3962 opens new tabs on `about:blank`.

   The same browser with the tested policy:
   - F12 and Ctrl+Shift+I opened nothing.
   - Both typed URLs were blocked.
   - Ctrl+O opened no dialog.
   - A CDP client still attached, navigated, evaluated and read cookies.
   - CDP navigation to `chrome://settings` answered
     `ERR_BLOCKED_BY_ADMINISTRATOR`.

   `DeveloperToolsAvailability: 2` does not work here: with it,
   `Target.attachToTarget` answered "Not allowed", which breaks every CDP
   client.

2. **The guest.**
   - `Xvnc` listens on a Unix socket in the supervisor's run directory and
     on no TCP port (`-rfbport -1 -rfbunixpath ... -rfbunixmode 0600`).
   - `-SecurityTypes None`: the socket is the boundary.
   - `-SendCutText 0 -AcceptCutText 0`: the clipboard neither leaves nor
     enters.
   - `-AcceptSetDesktopSize 0`: the screen, and so the fingerprint, stays
     1920x1080.
   - `-AlwaysShared`: one viewer cannot disconnect another.
   - The template removes `xterm` and `x-terminal-emulator`, which the image
     ships.
   - openbox gets a rule that keeps every window maximized, and loses the
     image's Alt+drag move and resize bindings. The image's `rc.xml`
     already leaves the root window unbound, so there is no root menu.

3. **The control plane** (`liveRelay.ts`, a new `rfbScope.ts`). A live
   token's upgrade on the stream's path passes the same checks as a CDP live
   link: signature, expiry, browser and org, generation, revocation, and the
   handoff. A preview token on that path is refused, so an agent with a CDP
   URL cannot drive the screen while a person holds a handoff. Every client
   byte goes through an RFB parser before the guest sees it:
   - **Handshake:** version 3.8 only, security type None only, and the
     client's shared flag forced to 1.
   - **Allowed in every mode:** `SetPixelFormat`, `SetEncodings` (without
     the QEMU key (-258) and extended clipboard pseudo-encodings),
     `FramebufferUpdateRequest`, `EnableContinuousUpdates`, `ClientFence`.
   - **view:** `KeyEvent` and `PointerEvent` dropped.
   - **control:** pointer presses only inside the page's rectangle, which
     the guest bridge reports. The back and forward buttons are cleared:
     mask bit 7, and the extended-buttons pseudo-encoding (-316) is stripped
     from `SetEncodings`. Keys are allowed with Ctrl only for A, C, V, X, Y,
     Z, F and editing keys. F1-F12, Alt, Super, Meta and Menu are dropped.
   - **drive** (if #4005 lands): the whole browser UI, under the policy.
   - **Never forwarded:** `ClientCutText`, `SetDesktopSize`, and QEMU
     messages. Any other message type closes the socket.

   Parsing is on a byte stream that may split or merge messages across
   WebSocket frames. Revocation and the end of a handoff close the socket
   through the poll that already closes CDP live links.

4. **The host edge:** unchanged. As for CDP, a token sent straight to a
   host skips the control plane unless `EDGE_PEER_GATE=enforce`. The
   stream's path has the same exposure as the CDP port, no more.

## Plan

| Step | Where | What |
|---|---|---|
| 1. Template | `browsers/image.ts` `HEADFUL_RECIPE` | Become a spec build like the headless recipe in #3968. One step extracts `Xtigervnc` from the jammy-updates `tigervnc-standalone-server_1.12.0+dfsg-4ubuntu0.22.04.1_amd64.deb` (1,138,372 bytes, sha256 `1a232f6a8b584a46dd9e86e0576a659f63d07fdcb0324118165a7fccbaecad01`), fetched from snapshot.ubuntu.com as #3968 pins its fonts, and removes the terminals. Every shared library `Xtigervnc` needs is already in the image: apt's plan on a fresh guest added only perl, for the `tigervncserver` wrapper we do not need. |
| 2. Supervisor | `image.ts` `HEADFUL_DISPLAY`, a policy writer beside `WRITE_RESTRICTED_POLICY` | Same loop, same user: `Xtigervnc :1 -geometry 1920x1080 -depth 24 -dpi 96 -ac -nolisten tcp` plus the guest flags above, in place of `Xvfb`. The capture hold is unchanged, because the display starts before it. Write the policy, the openbox rule and its bindings. |
| 3. Guest bridge | `guest/cdp-proxy.cjs` | An upgrade on `/.pt/screen`: the WebSocket handshake, then frames to and from the Unix socket. Its CDP session reports the page's rectangle on screen as text frames, which the control plane consumes. Everything else is unchanged. |
| 4. Control plane | `liveRelay.ts`, new `rfbScope.ts`, `sandboxProxy.ts` | The upgrade, the refusal of preview tokens, the parser and the mode rules above. Unit tests feed split and merged messages, every type, unknown types, and each mode's rules. Relay tests cover each refusal, and the closes on revoke and on the end of a handoff. |
| 5. Web | `apps/web` `/live` page and #4006's `BrowserView` | A `ScreenView` with noVNC's `RFB` for a headful browser: `shared`, `viewOnly` by mode, `scaleViewport`, quality 6, compression 2, local cursor, keyboard on "Take control". The CDP live connection stays for `Platinum.*` (handoff state, `completeHandoff`) and tab titles. |
| 6. API and SDK | `browsers/live.ts`, SDKs, `docs/browsers.md` | `POST /live-url` adds `screen_url` (same token, path `/.pt/screen`) for a headful browser. The live page uses it on its own. The TS and Python types and the CLI print it. "Build your own viewer" gains RFB, and the "page content only" note becomes headless-only. |
| 7. Dynamic test | `verify/giga/checks_browsers.py` `browsers.live_display` (light) | On a headful browser: a view link's RFB handshake and a first update; a view link's `KeyEvent` does not flip a probe page; a control link's does, within 200 ms; a preview token on `/.pt/screen` gets a 404. |
| 8. Rollout | flag `PT_BROWSER_DISPLAY_STREAM`, then default | Dev first, with a fingerprint parity check of `Xvnc` against `Xvfb` (screen, `colorDepth`, `devicePixelRatio`, fonts, WebGL strings), then the lane's gate. |

## Open questions

- **Bandwidth.** 18-45 Mbit/s is the worst case: a heavy page scrolling
  nonstop. TigerVNC's congestion control lowers the frame rate on a slower
  link rather than queueing. An embedded view could also cap `FrameRate`
  at 30. Egress per viewer-hour of real sessions is not measured yet.
- **Several viewers.** TigerVNC encodes for each connection (each
  `VNCSConnectionST` holds its own `EncodeManager` and `Congestion`), so
  each viewer adds roughly one stream's CPU. Keep a small cap per browser
  (3) until it is measured.
- **The `--no-sandbox` infobar.** It now shows in the stream (and takes 50 px
  of every headful viewport today).
- **neko in the image.** Our supervisor never starts it. The template step
  could delete it with the terminals.

## What the PR does differently

Each point has a measured or structural reason.

- **The guest bridge is its own file, preloaded.** `guest/screen.cjs` loads
  into the CDP proxy's process through `NODE_OPTIONS=--require` in the
  headful supervisor only. `cdp-proxy.cjs` is unchanged, so the headless
  template, its name and its entrypoint stay as they are. The headless
  entrypoint had 435 characters left under the 16,384 cap (bun 1.3.14).
  The proxy's command line is unchanged too, so the watch still kills it by
  name.
- **The bridge, the policy and the openbox config ship in the image.** The
  headful recipe is a spec build: one `run` step for Xtigervnc and three
  `copy` steps. The entrypoint grew by the Xvnc command line only: 15,934
  characters under bun 1.4.2. The deb comes from the snapshot first and
  Ubuntu's archive second. The snapshot answered 500, 502 and 503 between
  successes on Dev. The sha256 pins the bytes either way.
- **The policy is static and named `pt-screen.json`.** Chromium takes a
  policy set in two files from the last file name in byte order (measured:
  `pt-screen.json` won over `pt-restricted-cdp.json`). Its block list holds
  the restricted policy's and more. Its allow list is the restricted
  policy's (`chrome://top-chrome` only). The new tab page still loads,
  because the image's `NewTabPageLocation` is a web page. It also blocks
  `javascript://*`: on Dev a typed `javascript:` URL ran without it and did
  not run with it.
- **The page rectangle** (first version) came from a CDP connection of the
  bridge's own. The review removed it (next section).
- **The control plane follows the server's stream too.** It cuts
  `SetEncodings` to what it can parse (Raw, CopyRect, RRE, Tight, ZRLE and
  the pseudo encodings without clipboard, QEMU, XVP or extended buttons). It
  then parses every server message, so `ServerCutText` is dropped in every
  mode, not only by Xvnc's `-SendCutText 0`. Through the real Dev gateway it
  followed 107,703,932 bytes of Xtigervnc output in 24,267 WebSocket frames
  without losing sync.
- **No rollout flag.** The stream opens only for a live link on a headful
  browser of the new template. Everything else, and any stream that does
  not connect within 15 seconds, gets the CDP screencast.
- **The dynamic check** `browsers.live_display` (step 7,
  `verify/giga/checks_browsers_display.py`) checks the handshake and a first
  update, a view link's key, a control link's key, and the refusal of the
  CDP URL on the path. It leaves the 200 ms bound out: it records the time
  as a metric and fails at 5 s. Its RFB client ran against a Dev guest with
  the bridge put in by hand. The lane runs the whole check on the PR's head.

## After the adversarial review (2026-12-04)

A review on Xvnc 1.12 and Chromium 131 drove this PR's filter and found what a keysym filter
cannot do. The PR changed as follows.

- **A control link's stream carries pixels only.** Tab from the page reached the omnibox and
  navigated. A right click opened Chromium's context menu. Xvnc has one keyboard for every
  stream, so Ctrl on one stream and `t` on another opened a tab, and Ctrl with the wheel
  changed devicePixelRatio from 1 to 1.25 and kept that zoom in the profile. The filter now
  drops every key and pointer event of a view or control stream. The live page sends a control
  link's input over its CDP link (`Input.dispatch*`), which Chromium delivers to the page only.
  It maps the person's mouse onto the page: the bottom rows of the display, as tall as the
  page's viewport (`Page.getLayoutMetrics`). A wrong height only misplaces a click on the page.
- **The page rectangle is gone.** Nothing decides on it any more, so the guest no longer
  measures it and the bridge opens no CDP connection of its own. The review showed it could be
  fooled (`Emulation.setDeviceMetricsOverride` stretched it over the tab strip).
- **Drive links (#4016) keep RFB input, with rules.** One stream of a browser owns the input:
  the guest bridge reads every stream's client messages and drops the key and pointer events of
  the others. The owner keeps it until it closes, or until it holds nothing down and has been
  idle for 5 s. Ctrl with the wheel and with `+ = - 0` (zoom), Ctrl+Shift+Q and W, and Alt+F4
  are dropped. When #4016 and this PR are both on main, a drive stream's input must wait in
  `holdInput` exactly as the same link's CDP input does: held until the handoff's input opens,
  and refused if the handoff ended first. Whichever PR merges second wires it.
- **The policy closes more of the UI.** The password manager, extension installs (the image
  ships and loads none), incognito, guest mode, added profiles and printing are off. On Dev
  each policy read "OK" in `chrome://policy`, and these still worked: CDP attach, navigation,
  script and cookies, the new tab page, the PDF viewer and `Page.printToPDF`. `window.print()`
  returns at once instead of freezing its page behind a blocked preview.
- **Popups keep their size.** openbox maximizes only windows of role `browser`. On Dev a
  `window.open` popup asked for 500 wide read `outerWidth` 500, and `resizeTo` worked.
- **At most three streams per browser.** A fourth answers 429. The same change fixed a leak:
  the guest's HTTP sockets are half-open, so a client that hung up never closed its display
  connection.
- **Tight's 3-byte pixel** also needs every colour shift on a byte boundary.
- **Restricted headful browsers:** the stream's path at a host's edge skips the in-guest
  restricted filter, which reads CDP only, wherever `EDGE_PEER_GATE` is not enforced.

## After the second review (2026-12-04)

- **Xvnc never blacklists the bridge.** Every viewer reaches Xvnc through the guest bridge, so
  Xvnc sees one Unix-socket peer. After about five viewers closed before the handshake (a drawer
  closed, a network dropped), Xvnc refused that peer for a doubling while, and every live view
  fell back to the screencast for good. Xvnc now runs with `-BlacklistTimeout 0`.
  `guest/screen.xvnc.e2e.test.ts` runs the real Xtigervnc with the supervisor's own command line:
  after 12 aborted viewers the next is offered None. Without the flag it is refused.
- **A control link's CDP keys reach Chromium's shortcuts.** This is on main and in production
  too. Chromium runs a key the page does not handle as a browser shortcut, in headless Chromium
  as well: Chrome for Testing 159 opened a tab on Ctrl+T, and Ctrl+= zoomed to a
  devicePixelRatio of 1.1. `liveScope.ts` now judges each control link key event by itself:
  - no Alt or Meta, and no function, browser, media, OS or menu key;
  - with Ctrl held, A C V X Y Z F and the editing keys;
  - with Ctrl and Shift held, Z, V and the editing keys but Delete;
  - Ctrl with PageUp or PageDown is refused: it switches tabs;
  - Ctrl with the wheel is refused: it zooms.

  #4016 rewrites `liveScope.ts` for drive links; its merge must keep this control filter.
- **A stream's place is freed when its client hangs up early.** A request and its FIN can
  arrive in one read, before the display connection is up. The place now frees at once.
- **Drive links' no-zoom and no-quit rules are best effort.** The rules stop the wheel and the
  keys. The app menu's Zoom buttons, its Exit, and the last window's close button can still be
  clicked. A zoom does not outlive its Chromium: before each start of a headful Chromium, the
  supervisor clears the profile's zoom levels (`guest/unzoom.cjs`, run as the browser user).

## After the final review (2026-12-04)

- **A control link's keys are an allowlist in every case, not only with Ctrl.** A 4x255 scan on
  Chromium 131 found that keys with no modifier reach shortcuts too: virtual key 235 ("New")
  opened a tab, 236 ("Close") closed one and, on the last tab, quit Chromium, and Shift+Escape
  opened the Task Manager. Without Ctrl, only the keys a person types with go on: letters,
  digits, punctuation, Space, Enter, Tab, Escape without Shift, the editing and navigation keys,
  the numpad, Shift, Ctrl, CapsLock and NumLock, and accent and IME keys. The list does not
  depend on which keys a Chromium version maps to shortcuts. The e2e checks 235, 236 and
  Shift+Escape on Chrome for Testing 159.
- `unzoom.cjs` writes the profile's new Preferences beside it and renames it over it, keeping
  its mode.

## After #4016 merged (2026-12-05)

- **The stream is off by default.** `flags.browser_display_stream` (default off), per org
  `limits.org_overrides[org].browserDisplayStream` (true or false wins over the flag). Off, a
  live link answers `screen_url: null`, the stream's path refuses every live link (verdict
  `live-screen-off`), and every view keeps the CDP screencast, so the dashboard and the live page
  look as before. The template change is not gated: every headful browser draws on Xtigervnc
  instead of Xvfb, with the same fingerprint (verified on Dev), and its RFB socket is a 0600 Unix
  socket in the guest that only the CDP proxy's bridge reaches. Turning the flag off is the
  rollback for the feature; reverting the template is a template rebuild.
- **Decided: a drive link has no display stream** (coordinator, 2026-12-05). A drive link can send a
  tab to a private address (a public page redirects there), and its CDP view then shows that tab
  nothing (`liveScope.ts driveTarget`). Its stream's keys reached the address bar, which opens any
  address the managed policy allows, and its pixels showed whatever tab is in front, so both went
  past the drive scope. Now `live.ts screenFor`: a drive link's `screen_url` is null, its token is
  refused on the stream's path (`live-screen-drive`), and `Platinum.getLiveInfo` says `screen:
  false`. The relay opens every stream as view or control (pixels only), so a stream opened for a
  drive link by any other way still sends no key or pointer event. `rfbScope.ts`'s drive mode is
  unused. A view or control link keeps its stream: it cannot move a tab, and its CDP view shows
  any page (`liveTarget`), as the display does.
- **The dashboard pairs a view link for the pixels.** Its full-size view (`BrowserView.tsx`) mints
  a view link beside its drive link for a headful browser (`browser-parts.tsx mintDrive`) and
  draws that link's stream; the person's input stays on the drive link's CDP socket, where the
  drive scope, the key filter and a handoff's input hold judge it. It stops drawing the stream
  while the tab it shows is one the drive link hides, or the New Tab. That is best effort: the
  display shows whatever window is in front, and that can change before the view knows (the agent
  switches tabs, a page opens a popup during a handoff, the shown tab closes). It is not a
  boundary: the person is an org member, who can mint any link.
- **A drive link's CDP keys are a control link's.** Through CDP, Chromium runs a key the page
  does not handle as a browser shortcut (Ctrl+Shift+Q quits, Ctrl+= zooms). A drive link opens
  and closes tabs through `Target.*`, so its `Input.dispatchKeyEvent` and
  `Input.dispatchMouseEvent` get the control filter too (`controlKeyAllowed`,
  `controlMouseAllowed`). #4016's drive e2e passes with it.

## After the review of the merge delta (2026-12-05)

- **A flood never holds the control plane's event loop.** The RFB filter parses every message
  synchronously: one 8 MiB message of PointerEvents took 490 ms, and 1 MiB of Bells from the guest
  574 ms. Now each direction has a budget a second (`RFB_LIMITS`): a viewer 2,000 messages and
  256 KiB, the display 250,000 parser steps and 128 MiB. Over it, the stream closes (1008). The
  relay refuses a viewer's WebSocket message over 64 KiB (1009). The display's side is parsed
  4,000 steps per call (`RFB_SLICE_STEPS`, 1 to 7 ms) and goes on at the next turn of the event
  loop, in order; over 8 MiB unparsed closes the stream. Measured locally with the review's
  scripts: the 8 MiB viewer floods now close at once (0 ms; 433-561 ms before); one 64 KiB message
  of PointerEvents costs 0.9 ms; 1 MiB of Bells, 676 ms in one call before, is now 63 calls of at
  most 6.8 ms (median 1.3 ms) and closes at the budget after about 100 ms of parsing in all.
  The display's budget is set from real traffic: Xvnc drawing 300 moving squares and a scrolled
  3,000-line page took up to 117,168 steps and 5.7 MB in a second, and 65 ms of parsing.
- **The display takes no input.** Xtigervnc runs with `-AcceptKeyEvents 0 -AcceptPointerEvents 0`.
  A token sent straight to a host's edge (no `EDGE_PEER_GATE=enforce`) reaches the bridge without
  the control plane; on a restricted browser its input would have reached Chromium's own UI outside
  the CDP filter and the handoff hold. The bridge no longer reads RFB or keeps an input owner: it
  passes bytes both ways.
- **Switching the stream off closes open streams.** Every poll (`POLL_MS`), the relay closes the
  streams of an org whose display streaming is off now (`closeStreamsOff`).
- **The fingerprint's pointer is pinned.** On Xtigervnc, Chromium reads pointer and hover "none"
  without `--blink-settings=primaryHoverType=2,...,availablePointerTypes=4`; `image.test.ts` now
  fails if the headful flags lose it.
