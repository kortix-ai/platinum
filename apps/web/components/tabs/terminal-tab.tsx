'use client';

// One terminal tab = one INDEPENDENT bash -l shell in the sandbox (each WS spawns a
// fresh PTY host-side — confirmed). xterm.js over the raw-bytes terminal WS; cookie
// auth rides the .platinum.dev upgrade. Paste: text → straight to the PTY; image →
// upload via the files API, then paste the in-VM path (how Claude Code takes images).
//
// SIZING (why TUIs like Claude Code render correctly): the guest PTY is created 80×24,
// but we resize it to xterm's real fitted grid FROM THE GUEST SIDE — `stty` sets the
// login shell's winsize on connect, and inside tmux we pin `window-size manual` +
// `resize-window` so the window tracks the browser exactly. On live resize we push a
// new size over the side-channel exec API (keeps the raw WS stream clean). No
// host-agent / invm-agent change needed — the app sees the true window size + SIGWINCH.

import React, { useEffect, useRef, useState } from 'react';
import { sandboxWsBase, loadXterm, uploadPaste, exec, ensureEnhancedShell, hasTmuxSession, capturePane, clearPane, IMG_EXT, registerTerm, unregisterTerm, safeUser, tmuxAs } from './lib';
import { getPrefs, usePrefs, xtermTheme } from './prefs';

// Mouse-tracking DECSET/DECRST params. When an app (Claude Code does) enables mouse
// tracking, xterm hands click-drag to the APP and text selection dies — while we drop
// every outgoing mouse report anyway (settled: no tmux mouse mode, wheel = PgUp/PgDn).
// So the tracking modes are swallowed at the parser: xterm never enters tracking mode,
// click-drag is ALWAYS selection, and the app sees exactly what it saw before (no
// reports). 1004 (focus events) is deliberately NOT here — tmux uses it and it doesn't
// affect selection.
const MOUSE_MODES = new Set([9, 1000, 1001, 1002, 1003, 1005, 1006, 1015, 1016]);

// next/font only exposes JetBrains Mono through a CSS var — xterm's renderer needs a
// concrete font-family list or it silently falls back to the default mono.
function monoFamily(): string {
  let v = '';
  try { v = getComputedStyle(document.documentElement).getPropertyValue('--font-jetbrains').trim(); } catch {}
  return (v ? v + ', ' : '') + 'ui-monospace, Menlo, monospace';
}

// Each terminal tab owns a stable tmux session name (pt-<key>). On connect we
// attach-or-create it, so the shell (and anything running in it, e.g. Claude Code)
// SURVIVES browser close / refresh / reconnect — the tmux server keeps it detached,
// and reopening /tabs reattaches to the same live session with full scrollback.
// Falls back to plain bash where tmux isn't installed (no persistence, still works).
// `user`: run the session as this guest user (a Platinum Experience box's `dev`)
// instead of root. Its tmux server, login shell and dotfiles are that user's, so a
// session the CLI's `pt box attach` opened is the same session here. No ble.sh: the
// user's own shell config (on the shared home volume) is the shell.
type Props = { sandboxId: string; session: string; active: boolean; running: boolean; onStart: () => void; onSessionGone: (session: string) => void; user?: string };

// tmux switches the terminal to its alternate screen buffer when a client attaches
// (create OR reattach). We use that as the "screen is ready, reveal it" signal.
const ALT_SCREEN = '\x1b[?1049h';
const ALT_BYTES = [0x1b, 0x5b, 0x3f, 0x31, 0x30, 0x34, 0x39, 0x68];
// Drop ALL mouse reports. We do NOT use tmux mouse mode — the wheel-scroll it gives drops
// you into tmux copy-mode, which TRAPS typing ("[21/21] (goto line)…" — the user's input
// went to copy-mode, not the shell). Instead we scroll with Page Up/Down (below). Dropping
// also stops a leaked mouse mode from spewing "35;x;yM…" into the shell.
const isMouseReport = (d: string) => d.charCodeAt(0) === 0x1b && d[1] === '[' && (d[2] === '<' || d[2] === 'M');
// Page scroll keys — Claude Code / less / man / vim scroll their OWN view with these (no
// tmux copy-mode, so typing is never trapped). Desktop wheel + mobile swipe both send them.
const PGUP = '\x1b[5~', PGDN = '\x1b[6~';
function indexOfBytes(hay: Uint8Array, needle: number[]): number {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

// Lucide "Eraser" (MIT), inline — the workspace bundles no icon library.
function EraserIcon() {
  return (
    <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 21H8a2 2 0 0 1-1.42-.587l-3.994-3.999a2 2 0 0 1 0-2.828l10-10a2 2 0 0 1 2.829 0l5.999 6a2 2 0 0 1 0 2.828L12.834 21" />
      <path d="m5.082 11.09 8.828 8.828" />
    </svg>
  );
}

const CORNER_BTN = 'border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-2 py-1 text-[10px] uppercase tracking-wider text-[var(--tb-mut,#6b6b72)] hover:text-[var(--tb-fg,#e4e4e7)]';

export function TerminalTab({ sandboxId, session, active, running, onStart, onSessionGone, user }: Props) {
  const asUser = safeUser(user);
  const tmux = tmuxAs(asUser);
  const prefs = usePrefs();
  const runningRef = useRef(running);
  runningRef.current = running;
  const [gone, setGone] = useState(false); // session was killed on another device
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<any>(null);
  const fitRef = useRef<any>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<'connecting' | 'open' | 'closed'>('connecting');
  const [note, setNote] = useState<string | null>(null);
  const reconnectRef = useRef<{ tries: number; timer: any }>({ tries: 0, timer: null });
  const disposedRef = useRef(false);
  const sessRef = useRef<string>('');           // sanitized tmux session name
  const enhancedRef = useRef<string>('');       // absolute ble.sh rcfile path when ready
  const sizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });
  const resizeTimer = useRef<any>(null);
  // Keep the pane covered by a clean loader until tmux takes the terminal into its
  // alternate screen (ESC[?1049h). That hides ALL the connect noise — the login
  // shell echoing our init line, the prompt, tmux starting — so the user only ever
  // sees the finished screen. Falls open after a short timeout (e.g. no tmux).
  const [ready, setReady] = useState(false);
  const [textView, setTextView] = useState<string | null>(null); // selectable scrollback overlay
  const [copied, setCopied] = useState<string | null>(null);     // overlay-local copy feedback
  const textRef = useRef<HTMLPreElement | null>(null);
  const textViewRef = useRef<string | null>(null);               // handle-registry closures are stale — read via ref
  textViewRef.current = textView;
  const openingText = useRef(false);
  const readyRef = useRef(false);
  const readyTimer = useRef<any>(null);
  const markReady = () => {
    if (readyRef.current) return;
    readyRef.current = true; setReady(true);
    if (readyTimer.current) { clearTimeout(readyTimer.current); readyTimer.current = null; }
  };

  // ── write helpers ──────────────────────────────────────────────────────────
  const send = (data: string) => { const ws = wsRef.current; if (ws && ws.readyState === WebSocket.OPEN) ws.send(data); };

  // Is the pane actually on-screen? A hidden tab is display:none → 0×0, and fitting
  // then collapses the grid to ~2 cols and reflows whatever's running (Claude Code)
  // into a sliver. Only ever size when we can measure real pixels.
  const visible = () => { const h = hostRef.current; return !!h && h.offsetWidth >= 24 && h.offsetHeight >= 24; };

  // Fit xterm, and on a real size change push the new grid to tmux via `resize-window`
  // over the side-channel exec — SMOOTH (no WS bounce → no loader flash on every mobile
  // keyboard show/hide). The old double-prompt this caused is gone now that ble.sh is
  // default (it redraws the prompt cleanly on resize; Claude Code reflows natively).
  // Never runs while hidden (a 0×0 tab would resize the window to a sliver).
  const applySize = () => {
    const term = termRef.current, s = sessRef.current;
    if (!term || !visible()) return;
    try { fitRef.current?.fit(); } catch {}
    const cols = Math.max(2, term.cols | 0), rows = Math.max(2, term.rows | 0);
    if (cols === sizeRef.current.cols && rows === sizeRef.current.rows) return;
    sizeRef.current = { cols, rows };
    if (s) exec(sandboxId, `${tmux} resize-window -t ${s} -x ${cols} -y ${rows} 2>/dev/null; true`).catch(() => {});
  };
  const scheduleResize = () => {
    if (resizeTimer.current) clearTimeout(resizeTimer.current);
    resizeTimer.current = setTimeout(() => { resizeTimer.current = null; applySize(); }, 180);
  };

  const connect = async () => {
    if (disposedRef.current) return;
    // Don't hammer a stopped box — the running-effect below reconnects on start.
    if (!runningRef.current) { setStatus('closed'); return; }
    // RE-attach only: if another device ✕-killed this session, `new-session -A` would
    // resurrect it as an empty impostor shell — probe first. exec failure = unknown →
    // proceed (never brick on a flaky probe); a definite "no" ends this tab.
    if (reconnectRef.current.tries > 0 && sessRef.current) {
      const exists = await hasTmuxSession(sandboxId, sessRef.current, asUser);
      if (disposedRef.current) return;
      if (exists === false) { setGone(true); setStatus('closed'); return; }
    }
    setStatus('connecting');
    let ws: WebSocket;
    try {
      const base = await sandboxWsBase(sandboxId);
      if (disposedRef.current || !runningRef.current) return;
      ws = new WebSocket(`${base}/v1/sandboxes/${sandboxId}/terminal`);
    } catch { scheduleReconnect(); return; }
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;
    ws.onopen = () => {
      // RECONNECT: wipe the pane before the new session writes a byte.
      // The xterm is still parked on tmux's ALTERNATE screen from the previous
      // attach, showing the running TUI. The fresh PTY opens with a login shell
      // that prints its prompt and echoes our init line — straight into that alt
      // buffer, so a `root@box:/#` prompt appears painted through the middle of
      // Claude Code, and only a manual refresh cleared it. reset() (RIS) drops us
      // back to a clean primary buffer, so the init noise lands on blank screen
      // and tmux's attach redraws the real pane over it.
      // Safe on scrollback: history lives in the tmux session server-side, and
      // attach repaints the whole window.
      if (reconnectRef.current.tries > 0) { try { termRef.current?.reset(); } catch {} }
      reconnectRef.current.tries = 0; setStatus('open'); setNote(null);
      // cover the pane until tmux's alt-screen arrives (hides the init echo). Fall
      // open after 1.8s so a tmux-less box (or a missed sequence) still reveals.
      readyRef.current = false; setReady(false);
      if (readyTimer.current) clearTimeout(readyTimer.current);
      readyTimer.current = setTimeout(markReady, 1800);
      // size to the real pane BEFORE launching anything, so the shell (and tmux, and
      // whatever runs in it) is born at the browser's dimensions — no 80×24 default.
      // Only trust a fit while visible; a background tab is 0×0 and would size to 80×24
      // (fine) then get corrected by the active-effect / observer once shown.
      const vis = visible();
      if (vis) { try { fitRef.current?.fit(); } catch {} }
      const term = termRef.current;
      const cols = vis ? Math.max(2, (term?.cols | 0) || 80) : 80;
      const rows = vis ? Math.max(2, (term?.rows | 0) || 24) : 24;
      sizeRef.current = { cols, rows };
      const s = session.replace(/[^A-Za-z0-9_-]/g, '');
      sessRef.current = s;
      // stty sizes the login-shell PTY to our grid BEFORE tmux starts, so tmux (default
      // window-size = latest client) sizes the window to exactly this — no `window-size
      // manual` + `resize-window` (that froze the window narrow + redrew bash's prompt →
      // double prompt). `-A` = attach-or-create; NO `-D` (that detached the OTHER client,
      // so two live views — mobile PWA + desktop — endlessly ping-ponged detach↔reattach).
      // NO `mouse on` either — tmux's wheel-scroll drops you into copy-mode which TRAPS
      // typing; we scroll with PgUp/PgDn instead. Enhanced shell launches bash with the
      // ble.sh rcfile as the session program (new sessions only; reattach keeps its shell).
      const shell = enhancedRef.current ? ` bash --rcfile ${enhancedRef.current}` : '';
      ws.send(
        // TERM=xterm-256color: matches xterm.js (correct 256-colour + capabilities for
        // Claude Code) AND makes tmux emit its alt-screen enter (our reveal signal).
        // window-size manual + resize-window pin the window to OUR grid so live
        // resize-window (below) sticks.
        //
        // `set -w`, NOT `set -g`, and that one character is load-bearing: with
        // window-size manual set GLOBALLY, tmux 3.3a SEGFAULTS the whole server
        // the moment a second session is created — i.e. every time you opened a
        // second tab, taking every other tab down with it ("[server exited
        // unexpectedly]"). Reproduced deterministically on the box: three plain
        // sessions are fine, `set -g status off` is fine, and `set -g
        // window-size manual` + a second new-session crashes every time.
        // Window-scoped gives identical sizing behaviour (verified: resize-window
        // still applies, 3 concurrent sessions, no crash).
        `export TERM=xterm-256color; stty cols ${cols} rows ${rows} 2>/dev/null; ` +
        `if command -v tmux >/dev/null 2>&1; then ` +
        (asUser
          // the CLI's exact launch: a login shell for the user, tmux on the user's server
          ? `exec su - ${asUser} -c "tmux new-session -A -s ${s} \\; set -g status off \\; set -w window-size manual \\; resize-window -x ${cols} -y ${rows}"; else exec su - ${asUser}; `
          : `exec tmux new-session -A -s ${s}${shell} \\; set -g status off \\; set -w window-size manual \\; resize-window -x ${cols} -y ${rows}; `) +
        `fi\n`
      );
      // Force the window to our grid once tmux is up (the in-chain resize doesn't always
      // stick on tmux 3.3a; a standalone resize-window does, and window-size manual makes
      // it authoritative). Guarded to visible so a background tab can't shrink it.
      setTimeout(() => {
        const t = termRef.current, sn = sessRef.current;
        if (disposedRef.current || !t || !sn || !visible()) return;
        const c = Math.max(2, (t.cols | 0) || 80), r = Math.max(2, (t.rows | 0) || 24);
        exec(sandboxId, `${tmux} resize-window -t ${sn} -x ${c} -y ${r} 2>/dev/null; true`).catch(() => {});
      }, 500);
      termRef.current?.focus();
    };
    ws.onmessage = (e: MessageEvent) => {
      const t = termRef.current; if (!t) return;
      if (typeof e.data === 'string') { t.write(e.data); if (!readyRef.current && e.data.indexOf(ALT_SCREEN) >= 0) markReady(); }
      else {
        const u = new Uint8Array(e.data); t.write(u);
        if (!readyRef.current && indexOfBytes(u, ALT_BYTES) >= 0) markReady();
      }
    };
    ws.onclose = () => { setStatus('closed'); if (!disposedRef.current) scheduleReconnect(); };
    ws.onerror = () => { try { ws.close(); } catch {} };
  };

  const scheduleReconnect = () => {
    const r = reconnectRef.current;
    if (disposedRef.current || r.timer) return;
    r.tries++;
    // Box not running: don't loop against a wall — the running-effect reconnects when
    // it comes back. The overlay below explains and offers start.
    if (!runningRef.current) { setStatus('closed'); return; }
    const delay = Math.min(8000, 500 * 2 ** r.tries);
    setNote(`disconnected — reconnecting…`);
    r.timer = setTimeout(() => { r.timer = null; connect(); }, delay);
  };

  // Box came back (or first became) running while this tab sat disconnected → reconnect.
  useEffect(() => {
    if (running && !gone && !disposedRef.current && status === 'closed' && !reconnectRef.current.timer) connect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);

  // ── mount xterm + WS ─────────────────────────────────────────────────────────
  useEffect(() => {
    disposedRef.current = false;
    let ro: ResizeObserver | null = null;
    let pasteEl: HTMLElement | null = null;
    // Robust image capture: Cmd/Ctrl+V paste AND drag-and-drop, both in the CAPTURE phase
    // (xterm's hidden textarea eats the paste otherwise — that's why it silently did
    // nothing). Checks BOTH DataTransfer.items and .files (browsers differ). Upload →
    // type the in-VM path so Claude Code attaches it. Text falls through to xterm's paste.
    const firstImage = (items?: DataTransferItemList | null, files?: FileList | null): File | null => {
      if (items) for (const it of Array.from(items)) if (it.kind === 'file' && it.type.startsWith('image/')) { const f = it.getAsFile(); if (f) return f; }
      if (files) for (const f of Array.from(files)) if (f.type.startsWith('image/')) return f;
      return null;
    };
    const onPasteNative = (e: ClipboardEvent) => {
      const img = firstImage(e.clipboardData?.items, e.clipboardData?.files);
      if (img) { e.preventDefault(); e.stopPropagation(); pasteImage(img); }
    };
    const onDropNative = (e: DragEvent) => {
      const img = firstImage(e.dataTransfer?.items, e.dataTransfer?.files);
      if (img) { e.preventDefault(); e.stopPropagation(); pasteImage(img); }
    };
    const onDragOver = (e: DragEvent) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); };
    // Scroll = Page Up/Down (the app's own scroll — never tmux copy-mode). Desktop wheel
    // and mobile swipe both send PgUp/PgDn; we own the gesture so the browser can't scroll
    // the page or pull-to-refresh.
    // Desktop wheel needs one more thing than touch does. xterm's OWN alternate-scroll
    // emulation (Terminal._bindMouse) turns a wheel event into ↑/↓ ARROW KEYS whenever the
    // buffer has no scrollback — which is always true under tmux, because tmux lives on the
    // alternate screen. Its listener sits on .xterm, a CHILD of this host, so a bubble-phase
    // handler here ran second: the app got arrows first, then our PgUp/PgDn. Mobile never
    // emits `wheel`, which is exactly why scrolling worked there and misbehaved on the web.
    // So we take the gesture in the CAPTURE phase and stop it before xterm can see it.
    const PAGE_PX = 100, MAX_PAGES = 3;
    let wheelAcc = 0;
    const onWheel = (e: WheelEvent) => {
      // No tmux (plain shell on the normal buffer): xterm's own scrollback IS the right
      // behaviour, so leave the event alone and let it through.
      if (termRef.current?.buffer?.active?.type !== 'alternate') return;
      e.preventDefault(); e.stopPropagation();
      // deltaMode: 0 = pixels (trackpads), 1 = LINES (a real mouse wheel reports ~3 per
      // notch), 2 = pages. Unnormalised, a mouse needed ~17 notches to move one page.
      const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * PAGE_PX : e.deltaY;
      wheelAcc += px;
      let pages = 0;
      while (Math.abs(wheelAcc) >= PAGE_PX && pages < MAX_PAGES) {
        send(wheelAcc < 0 ? PGUP : PGDN);
        wheelAcc += wheelAcc < 0 ? PAGE_PX : -PAGE_PX;
        pages++;
      }
      // Trackpad inertia can deliver a huge delta in one event; drop the remainder rather
      // than queueing a burst of pages the user never asked for.
      if (pages === MAX_PAGES) wheelAcc = 0;
    };
    let touchY = 0;
    const onTouchStart = (e: TouchEvent) => { if (e.touches.length === 1) touchY = e.touches[0].clientY; };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      e.preventDefault();
      const y = e.touches[0].clientY, dy = y - touchY, STEP = 40;
      if (Math.abs(dy) < STEP) return;
      touchY = y;
      const seq = dy > 0 ? PGUP : PGDN; // swipe down = page up (older)
      for (let i = 0; i < Math.min(3, Math.floor(Math.abs(dy) / STEP)); i++) send(seq);
    };
    loadXterm().then(() => {
      if (disposedRef.current || !hostRef.current) return;
      const W = window as any;
      const pr = getPrefs();
      const term = new W.Terminal({
        fontFamily: monoFamily(), fontSize: pr.fontSize,
        // 1.0 = glyph cells tile with no vertical gap, so Claude Code's block-art logo
        // and box-drawing borders join cleanly (1.1 left seams between rows).
        lineHeight: 1.0,
        theme: xtermTheme(pr.termScheme, pr.theme), cursorBlink: true, scrollback: 10000, allowProposedApi: true,
      });
      const fit = new W.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(hostRef.current);
      // crisp GPU renderer where available; harmless no-op otherwise
      try {
        if (W.WebglAddon) {
          const gl = new W.WebglAddon.WebglAddon();
          gl.onContextLoss?.(() => { try { gl.dispose(); } catch {} });
          term.loadAddon(gl);
        }
      } catch {}
      try { fit.fit(); } catch {}
      termRef.current = term; fitRef.current = fit;

      // Selection must ALWAYS work — swallow app mouse-tracking mode switches (see
      // MOUSE_MODES). A mixed CSI (mouse + non-mouse params in one sequence) is split:
      // the non-mouse remainder is re-injected via term.write (parser queues it), so
      // e.g. ESC[?1049;1000h still enters the alt screen without arming tracking.
      try {
        const mkSwallow = (final: 'h' | 'l') => (params: any) => {
          const ps: number[] = Array.from(params, (p: any) => (Array.isArray(p) ? p[0] : p));
          if (ps.length === 0 || !ps.some((p) => MOUSE_MODES.has(p))) return false;
          const rest = ps.filter((p) => !MOUSE_MODES.has(p));
          if (rest.length) term.write(`\x1b[?${rest.join(';')}${final}`);
          return true;
        };
        term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, mkSwallow('h'));
        term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, mkSwallow('l'));
      } catch {}

      // stdin → WS. Drop mouse reports (leaked mouse mode would spew "35;x;yM…"). And
      // intercept Ctrl+V (0x16): Claude Code tells you to "use ctrl+v", but in a web
      // terminal that's just a control byte — so instead we read the image straight from
      // the clipboard (async Clipboard API) and drop its uploaded path in. THIS is what
      // makes "ctrl+v" actually paste an image here.
      term.onData((d: string) => {
        if (isMouseReport(d)) return;
        if (d === '\x16') { pasteFromClipboard(); return; }
        send(d);
      });

      ro = new ResizeObserver(() => scheduleResize());
      ro.observe(hostRef.current);

      // capture-phase so we beat xterm's textarea to image pastes + drops
      pasteEl = hostRef.current;
      pasteEl.addEventListener('paste', onPasteNative, true);
      pasteEl.addEventListener('drop', onDropNative, true);
      pasteEl.addEventListener('dragover', onDragOver, true);
      pasteEl.addEventListener('touchstart', onTouchStart, { passive: true });
      pasteEl.addEventListener('touchmove', onTouchMove, { passive: false });
      // capture:true — must beat xterm's own wheel listener on .xterm (see onWheel).
      pasteEl.addEventListener('wheel', onWheel, { passive: false, capture: true });

      // Whatever happens to the connection, never leave the loader dots spinning
      // forever — a tab mounted against a stopped box never reaches onopen (where the
      // 1.8s fallback used to be armed), so arm a mount-level fallback too.
      if (readyTimer.current) clearTimeout(readyTimer.current);
      readyTimer.current = setTimeout(markReady, 4000);

      // enhanced shell: provision ble.sh (idempotent) BEFORE connecting so the launch
      // can use it. Best-effort — falls back to plain bash if not ready / unsupported.
      const boot = async () => {
        // Unconditional: this used to be gated on a `enhancedShell` pref whose toggle
        // was later removed, so a browser that had stored `false` could never get the
        // enhanced shell back — it silently connected plain bash forever.
        // silent when ble.sh is already there (cached/fast); only surface a note if we
        // fall back to plain bash while it installs in the background.
        if (asUser) { connect(); return; }
        try { enhancedRef.current = await ensureEnhancedShell(sandboxId); } catch { enhancedRef.current = ''; }
        if (!enhancedRef.current && !disposedRef.current) { setNote('setting up shell…'); setTimeout(() => setNote(null), 2500); }
        if (!disposedRef.current) connect();
      };
      boot();
    });
    return () => {
      disposedRef.current = true;
      const r = reconnectRef.current; if (r.timer) { clearTimeout(r.timer); r.timer = null; }
      if (resizeTimer.current) { clearTimeout(resizeTimer.current); resizeTimer.current = null; }
      if (readyTimer.current) { clearTimeout(readyTimer.current); readyTimer.current = null; }
      try { ro?.disconnect(); } catch {}
      try { pasteEl?.removeEventListener('paste', onPasteNative, true); } catch {}
      try { pasteEl?.removeEventListener('drop', onDropNative, true); } catch {}
      try { pasteEl?.removeEventListener('dragover', onDragOver, true); } catch {}
      try { pasteEl?.removeEventListener('touchstart', onTouchStart); } catch {}
      try { pasteEl?.removeEventListener('touchmove', onTouchMove); } catch {}
      try { pasteEl?.removeEventListener('wheel', onWheel, true); } catch {}
      try { wsRef.current?.close(); } catch {}
      try { termRef.current?.dispose(); } catch {}
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sandboxId]);

  // refit + resize + refocus when this tab becomes active (it was display:none while
  // hidden, so xterm couldn't measure — remeasure now and push the size to the box).
  useEffect(() => {
    if (active) setTimeout(() => { applySize(); termRef.current?.focus(); }, 40);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // apply font-size / theme prefs live, then re-fit (font change → new grid → resize)
  useEffect(() => {
    const t = termRef.current; if (!t) return;
    t.options.fontSize = prefs.fontSize;
    t.options.theme = xtermTheme(prefs.termScheme, prefs.theme);
    setTimeout(() => applySize(), 20);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefs]);

  // ── image attach (paste / drop / button) ─────────────────────────────────────
  // A headless sandbox has NO clipboard tool, and Claude Code can't show the native
  // [Image] block over a terminal (OSC-52 image paste is "not planned"). So we upload the
  // image into the box and drop its PATH into the prompt as plain text — Claude Code opens
  // it with its Read tool. Type your ask around the path, or just Enter to have it look.
  // Ctrl+V path: pull an image out of the clipboard via the async API (needs the user
  // gesture we're inside of). Falls back to a hint if the clipboard has no image or the
  // browser blocks the read (then the ▧ button / drag-drop still work).
  const pasteFromClipboard = async () => {
    try {
      const items = await (navigator as any).clipboard?.read?.();
      for (const it of items || []) {
        const type = (it.types as string[]).find((t) => t.startsWith('image/'));
        if (type) { const blob = await it.getType(type); await pasteImage(blob); return; }
      }
      setNote('no image in clipboard — copy one, or use ▧'); setTimeout(() => setNote(null), 2600);
    } catch {
      setNote('clipboard blocked — use ▧ or drag an image in'); setTimeout(() => setNote(null), 2600);
    }
  };

  // Copy to the system clipboard: the current selection if there is one (desktop mouse-
  // select), else the visible screen — mobile can't natively select the WebGL canvas, so
  // "copy the screen and trim" is the reliable path there.
  const copyOut = async () => {
    // scrollback overlay open → copy ITS selection (or all of it), not the hidden
    // terminal screen behind it (the keybar 'copy' next to 'sel' hit this)
    const tv = textViewRef.current;
    if (tv !== null) {
      const sel = (window.getSelection()?.toString() || '').trim();
      const out = sel || tv;
      try { await navigator.clipboard.writeText(out); setCopied(sel ? 'selection copied ✓' : 'copied all ✓'); }
      catch { setCopied('clipboard blocked'); }
      setTimeout(() => setCopied(null), 1500);
      return;
    }
    const t = termRef.current; if (!t) return;
    let text = (t.getSelection?.() || '').trim();
    if (!text) {
      const buf = t.buffer?.active;
      if (buf) {
        const rows: string[] = [];
        for (let i = 0; i < t.rows; i++) { const ln = buf.getLine(buf.viewportY + i); if (ln) rows.push(ln.translateToString(true)); }
        text = rows.join('\n').replace(/\s+$/, '');
      }
    }
    if (!text) { setNote('nothing to copy'); setTimeout(() => setNote(null), 1500); return; }
    try { await navigator.clipboard.writeText(text); setNote('copied ✓'); }
    catch { setNote('clipboard blocked'); }
    setTimeout(() => setNote(null), 1500);
  };

  // The text view: tmux's full scrollback (or xterm's buffer as fallback) rendered as
  // a native <pre> — real browser selection on desktop AND mobile, and the only way to
  // read history past the alt screen at a shell prompt without tmux copy-mode.
  const openText = async () => {
    if (openingText.current) return; // one capture at a time — repeat taps piled up execs
    openingText.current = true;
    setNote('loading scrollback…');
    try {
      let text: string | null = null;
      if (sessRef.current) text = await capturePane(sandboxId, sessRef.current, asUser);
      if (text === null) {
        const t = termRef.current, buf = t?.buffer?.active;
        if (buf) {
          const rows: string[] = [];
          for (let i = 0; i < buf.length; i++) { const ln = buf.getLine(i); if (ln) rows.push(ln.translateToString(true)); }
          text = rows.join('\n');
        }
      }
      if (!disposedRef.current) setTextView((text ?? '').replace(/\s+$/, '') || '(empty)');
    } finally {
      openingText.current = false;
      setNote(null);
    }
  };
  // open at the BOTTOM (the newest output is what you came to copy) and take FOCUS —
  // otherwise the advertised Esc-close either does nothing or, worse, the Esc goes to
  // the hidden PTY and interrupts a running Claude turn.
  useEffect(() => {
    if (textView !== null && textRef.current) {
      textRef.current.scrollTop = textRef.current.scrollHeight;
      textRef.current.focus();
    }
  }, [textView]);

  // Clear = screen + scrollback, prompt kept (Cmd+K in a desktop terminal). Under tmux
  // the screen and its history live in the box, so the clear happens there; a plain
  // shell (no tmux) has only xterm's own buffer to drop.
  const clearTerm = () => {
    const t = termRef.current; if (!t) return;
    if (sessRef.current && t.buffer?.active?.type === 'alternate') clearPane(sandboxId, sessRef.current, asUser);
    else { try { t.clear(); } catch {} }
    t.focus();
  };

  const pasteImage = async (blob: Blob) => {
    const ext = IMG_EXT[blob.type] || 'png';
    setNote('uploading image…');
    try {
      const path = await uploadPaste(sandboxId, blob, ext);
      send(path + ' ');
      setNote('image added — Enter, or ask about it');
      termRef.current?.focus();
      setTimeout(() => setNote(null), 3000);
    } catch (err: any) {
      setNote(err?.status === 409 ? 'sandbox not running' : 'image upload failed');
      setTimeout(() => setNote(null), 2500);
    }
  };

  // Register an imperative handle (keyed by the tmux session) so the mobile key-bar
  // can drive this terminal when it's the active tab.
  useEffect(() => {
    registerTerm(session, {
      send,
      // paste MUST go through xterm — it wraps in bracketed-paste markers when the app
      // has the mode on (Claude Code does), so a multi-line clipboard doesn't submit
      // the prompt at the first newline.
      paste: (s: string) => { try { termRef.current?.paste(s); } catch { send(s); } },
      pasteImage, copy: copyOut, focus: () => termRef.current?.focus(), openText, clear: clearTerm,
    });
    return () => unregisterTerm(session);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  return (
    <div className="relative h-full w-full" style={{ backgroundColor: xtermTheme(prefs.termScheme, prefs.theme).background }}>
      <div ref={hostRef} className="h-full w-full px-2 pb-1.5 pt-2" style={{ touchAction: 'none' }} />
      {/* clean loader over the connect/setup noise until the screen is ready */}
      {!ready && (
        <div className="absolute inset-0 z-10 flex items-center justify-center" style={{ backgroundColor: xtermTheme(prefs.termScheme, prefs.theme).background }}>
          <div className="flex gap-1.5">
            {[0, 1, 2].map((i) => (
              <span key={i} className="h-1.5 w-1.5 animate-pulse rounded-full"
                style={{ backgroundColor: xtermTheme(prefs.termScheme, prefs.theme).foreground, opacity: 0.55, animationDelay: `${i * 160}ms`, animationDuration: '1s' }} />
            ))}
          </div>
        </div>
      )}
      {/* another device ✕-killed this session — dead end, offer a clean exit */}
      {gone && (
        <div className="absolute inset-0 z-40 flex items-center justify-center" style={{ backgroundColor: xtermTheme(prefs.termScheme, prefs.theme).background }}>
          <div className="border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-5 py-4 text-center">
            <div className="text-[12px] text-[var(--tb-fg,#e4e4e7)]">session ended on another device</div>
            <button onClick={() => onSessionGone(session)} className="btn-secondary mt-3 h-8 px-3 text-[12px]">Close tab</button>
          </div>
        </div>
      )}
      {/* box down — explain instead of an eternal "reconnecting…". A floating card,
          NOT a full cover: the frozen screen stays readable (coming back to read what
          Claude finished before auto-stop must not require resuming billing). */}
      {!gone && !running && (
        <div className="pointer-events-none absolute inset-x-0 top-6 z-40 flex justify-center">
          <div className="pointer-events-auto border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-4 py-3 text-center shadow-lg">
            <div className="text-[12px] text-[var(--tb-fg,#e4e4e7)]">sandbox isn’t running</div>
            <div className="mt-0.5 text-[11px] text-[var(--tb-mut,#6b6b72)]">the screen below is frozen — it reconnects on start</div>
            <button onClick={onStart} className="btn-secondary mt-2 h-8 px-3 text-[12px]">▶ Start sandbox</button>
          </div>
        </div>
      )}
      {ready && !gone && running && (status !== 'open' || note) && (
        <div className="pointer-events-none absolute right-2 top-2 z-10 flex items-center gap-1.5 border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-2 py-1 text-[10px] uppercase tracking-wider text-[var(--tb-dim,#a1a1aa)]">
          <span className={'inline-block h-1.5 w-1.5 ' + (status === 'open' ? 'bg-emerald-400' : status === 'connecting' ? 'bg-amber-400' : 'bg-red-400')} />
          {note || (status === 'connecting' ? 'connecting…' : 'disconnected')}
        </div>
      )}
      {/* two quiet corner affordances: clear, and the selectable scrollback (image
          attach is DnD/⌘V on desktop and the keybar on mobile) */}
      {ready && textView === null && (
        <div className="absolute bottom-2 right-2 z-10 flex gap-1 opacity-40 transition-opacity hover:opacity-100">
          {status === 'open' && (
            <button onClick={clearTerm} title="Clear terminal — screen and scrollback (⌥K)" className={CORNER_BTN + ' flex items-center gap-1'}><EraserIcon /> clear</button>
          )}
          <button onClick={openText} title="Scrollback as selectable text — read history, select & copy" className={CORNER_BTN}>⌗ text</button>
        </div>
      )}
      {/* text view — native selection on any device; ESC or ✕ closes. Takes FOCUS on
          open so keystrokes (and Esc) can't leak into the live PTY underneath. */}
      {textView !== null && (
        <div className="absolute inset-0 z-30 flex flex-col bg-[var(--tb-panel,#101013)]"
          onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setTextView(null); termRef.current?.focus(); } }}>
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--tb-border,#212126)] px-3">
            <span className="text-[10px] uppercase tracking-wider text-[var(--tb-dim,#a1a1aa)]">scrollback — select &amp; copy</span>
            <div className="flex-1" />
            <button className="icon-btn w-auto px-2 text-[10px] uppercase tracking-wider" title="copy everything"
              onClick={() => { navigator.clipboard.writeText(textView).then(() => setCopied('copied ✓')).catch(() => setCopied('clipboard blocked')); setTimeout(() => setCopied(null), 1500); }}>
              {copied || '⎘ copy all'}
            </button>
            <button className="icon-btn" title="close (Esc)" onClick={() => { setTextView(null); termRef.current?.focus(); }}>✕</button>
          </div>
          <pre ref={textRef} tabIndex={0}
            className="min-h-0 flex-1 select-text overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-[12px] leading-[1.35] text-[var(--tb-fg,#e4e4e7)] focus:outline-none"
            style={{ userSelect: 'text', WebkitUserSelect: 'text', touchAction: 'auto' }}>{textView}</pre>
        </div>
      )}
    </div>
  );
}
