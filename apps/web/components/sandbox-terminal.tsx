'use client';

// THE sandbox terminal. One implementation, for every surface that opens a PTY.
//
// It is a port of the dashboard's TerminalPane, which is the version that has
// had the bugs beaten out of it. The admin panel carried its own copy and had
// none of the fixes — three of them, all live in production:
//
//   1. GRID FITTED TO THE CONTAINER. Admin loaded the xterm fit addon and called
//      fit(), sizing the grid to the pane (~128 columns in that modal). The
//      in-VM agent creates every PTY at a FIXED 80x24 (invm-agent's
//      pty.Setsize) and the terminal WebSocket is a raw byte pipe with no resize
//      frame, so the renderer was laying out a byte stream bash had formatted
//      for 80 columns as if it were 128. readline decides wrapping, row count
//      and cursor-up distance from ITS width, so once a prompt plus command ran
//      past 80 columns every later redraw landed on top of output already on
//      screen: "baseline: 200se", "bound: 200r:/#", whole result lines painted
//      over before they could be read. The dashboard found this DURING A
//      SECURITY CHECK — a swallowed line reads as a pass — and deleted the fit
//      addon for it. Admin kept it.
//
//   2. WEBSOCKET AIMED AT THE WRONG ORIGIN. Admin built the URL from
//      location.host. On www.platinum.dev that is the Vercel frontend, whose
//      /v1 rewrite proxies HTTP and CANNOT carry a WebSocket upgrade, so the
//      admin terminal could not connect in production at all.
//      browserWebSocketOrigin() exists for exactly this and points at the API
//      lane (api.platinum.dev), where the pt session cookie is still same-site.
//
//   3. A CONSTRUCTOR THAT THREW. `new FitAddon.FitAddon()` against a
//      module-scope `import { FitAddon }` (fixed separately, #804) — which the
//      fit addon's removal here now makes moot.
//
// So the grid is PINNED to the guest's geometry and the FONT flexes to fill the
// pane. Nothing is negotiated, nothing is typed into the user's shell, and a
// window resize can only rescale — the two ends cannot drift apart.
//
// Theme and auth arrive as PROPS rather than context: the dashboard and the
// admin panel each have their own theme context and their own auth model
// (cookie vs. an explicit admin token), and this component should not know
// which surface it is on.

import { useEffect, useRef, useState } from 'react';
import { browserWebSocketOrigin } from '@/lib/runtime-origin';

/** The guest PTY's fixed geometry. Not a default — it is what the other end formats for. */
export const PTY_COLS = 80;
export const PTY_ROWS = 24;

const TERM_FONT = 'JetBrains Mono, ui-monospace, Menlo, monospace';

export const XTERM_DARK = {
  background: '#0a0a0c', foreground: '#e8e8ec',
  cursor: '#e8e8ec', selectionBackground: '#e8e8ec44',
  black: '#27272a', red: '#f87171', green: '#34d399', yellow: '#fbbf24',
  blue: '#60a5fa', magenta: '#c4b5fd', cyan: '#67e8f9', white: '#e4e4e7',
};
// Light terminal — white surface, near-black text; ANSI palette darkened so every
// colour stays legible on white (the connected/disconnected banners are cyan/yellow).
export const XTERM_LIGHT = {
  background: '#ffffff', foreground: '#18181b',
  cursor: '#18181b', selectionBackground: '#3b82f633',
  black: '#18181b', red: '#c0392b', green: '#1a7f37', yellow: '#8a6d00',
  blue: '#0b5cad', magenta: '#8250df', cyan: '#0e7490', white: '#3f3f46',
};

// Cell box of one character per 1px of font-size, measured off a throwaway span.
// xterm derives its own cell box from the real font exactly this way (a span
// holding a 'W'), and both metrics scale linearly with font-size — so measuring
// once answers "what size makes an 80x24 grid fit this pane" in a single pass.
// Reading it back off xterm's rendered grid instead would need a frame per step,
// and the pane can be opened in a document that is not producing any.
const CELL_REF_PX = 20;
function refCell() {
  const probe = document.createElement('span');
  probe.textContent = 'W';
  probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;line-height:normal;font:${CELL_REF_PX}px ${TERM_FONT}`;
  document.body.appendChild(probe);
  const r = probe.getBoundingClientRect();
  probe.remove();
  if (!r.width || !r.height) return null;
  return { w: r.width / CELL_REF_PX, h: r.height / CELL_REF_PX };
}

/** Pin the grid to the guest geometry; scale the FONT to fill the pane. */
export function fitFixedGrid(term: any, host: HTMLElement | null) {
  if (!term || !host) return;
  // The grid is pinned FIRST and unconditionally: if the pane can't be measured
  // (not laid out yet, zero-size tab) we skip the cosmetic rescale, never the fix.
  try { term.resize(PTY_COLS, PTY_ROWS); } catch { return; }
  const cs = getComputedStyle(host);
  const availW = host.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const availH = host.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const cell = refCell();
  if (!cell || !(availW > 40 && availH > 40)) return;
  // The row box is a ceil() of the char height, so it can run up to a pixel per
  // row over what this arithmetic predicts — hold back that pixel, or the last
  // row lands under the fold on the panes where height is the binding limit.
  const size = Math.min((availW - 2) / (cell.w * PTY_COLS), (availH - PTY_ROWS) / (cell.h * PTY_ROWS));
  const next = Math.max(8, Math.min(20, Math.floor(size)));
  if (next === term.options.fontSize) return;
  try { term.options.fontSize = next; term.resize(PTY_COLS, PTY_ROWS); } catch {}
}

/** Load xterm from the CDN once. NO fit addon — see the note at the top. */
async function loadXtermCore(): Promise<void> {
  if ((window as any).Terminal) return;
  await new Promise<void>((res, rej) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'https://cdn.jsdelivr.net/npm/xterm@5.3.0/css/xterm.css';
    document.head.appendChild(css);
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/xterm@5.3.0/lib/xterm.js';
    s.onload = () => res();
    s.onerror = () => rej(new Error('failed to load xterm'));
    document.head.appendChild(s);
  });
}

export function SandboxTerminal({
  sandboxId,
  theme = 'dark',
  token,
  onStatus,
  className,
}: {
  sandboxId: string;
  theme?: 'light' | 'dark';
  /** Admin passes an explicit token; the dashboard relies on the pt session cookie. */
  token?: string;
  onStatus?: (s: string) => void;
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<any>(null);
  const [status, setStatus] = useState('connecting');

  // Live theme swap — recolours the OPEN terminal on toggle, no reconnect.
  useEffect(() => {
    if (termRef.current) {
      try { termRef.current.options.theme = theme === 'light' ? XTERM_LIGHT : XTERM_DARK; } catch {}
    }
  }, [theme]);

  useEffect(() => { onStatus?.(status); }, [status, onStatus]);

  useEffect(() => {
    if (!sandboxId || !containerRef.current) return;
    let term: any, ws: WebSocket | undefined;
    let cancelled = false;
    let onContainerClick: (() => void) | null = null;
    let onResize: (() => void) | null = null;
    const host = containerRef.current;

    (async () => {
      try {
        await loadXtermCore();
        if (cancelled) return;

        term = new (window as any).Terminal({
          fontFamily: TERM_FONT,
          fontSize: 13,
          theme: theme === 'light' ? XTERM_LIGHT : XTERM_DARK,
          cursorBlink: true,
          scrollback: 5000,
          convertEol: true,
          cols: PTY_COLS,
          rows: PTY_ROWS,
        });
        term.open(host);
        fitFixedGrid(term, host);
        termRef.current = term;

        // The API lane, never location.host — the Vercel /v1 rewrite is HTTP-only
        // and drops the upgrade. See browserWebSocketOrigin.
        const qs = token ? `?token=${encodeURIComponent(token)}` : '';
        ws = new WebSocket(`${browserWebSocketOrigin()}/v1/sandboxes/${sandboxId}/terminal${qs}`);
        ws.binaryType = 'arraybuffer';

        let firstFrame = true;
        ws.onopen = () => {
          setStatus('connected');
          // Second fit pass, for panes that mount before they have a size.
          // Cheap and idempotent: no-ops once the measured font size settles.
          fitFixedGrid(term, host);
          term.write('\x1b[36m✓ connected — ' + sandboxId + '\x1b[0m\r\n');
          term.focus();
        };
        ws.onmessage = (e: MessageEvent) => {
          let buf: Uint8Array = typeof e.data === 'string'
            ? new TextEncoder().encode(e.data)
            : new Uint8Array(e.data as ArrayBuffer);
          // The bridge may prefix the first frame with a length-delimited header;
          // strip it rather than painting it into the grid.
          if (firstFrame && buf.length >= 4) {
            const len = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0);
            if (len > 0 && len < 256 && buf.length >= 4 + len) buf = buf.subarray(4 + len);
            firstFrame = false;
          }
          if (buf.length) term.write(buf);
        };
        ws.onclose = (e: CloseEvent) => {
          setStatus(`closed · code ${e.code}${e.reason ? ` · ${e.reason}` : ''}`);
          try { term.write('\r\n\x1b[33m✗ disconnected\x1b[0m\r\n'); } catch {}
        };
        ws.onerror = () => setStatus('error');

        term.onData((d: string) => { if (ws && ws.readyState === 1) ws.send(d); });

        // Focus so keystrokes route through xterm.onData — without it the user
        // types into the page body and nothing reaches the WS.
        term.focus();
        onContainerClick = () => term.focus();
        host.addEventListener('click', onContainerClick);
        // A window resize only rescales the font; the 80x24 grid is fixed, so the
        // two ends can never drift apart the way a fitted grid would.
        onResize = () => { try { fitFixedGrid(term, host); } catch {} };
        window.addEventListener('resize', onResize);
      } catch (e: any) {
        setStatus('error: ' + (e?.message || e));
      }
    })();

    return () => {
      cancelled = true;
      try { ws && ws.close(); } catch {}
      try { term && term.dispose(); } catch {}
      termRef.current = null;
      if (onResize) window.removeEventListener('resize', onResize);
      if (onContainerClick) host.removeEventListener('click', onContainerClick);
    };
    // Keyed on the ID, never the object: callers re-derive the sandbox from a
    // poll, so a new reference arrives every tick and depending on it would
    // reconnect (and wipe) the terminal on each one.
  }, [sandboxId, token]);

  return <div ref={containerRef} className={className ?? 'w-full h-full'} />;
}
