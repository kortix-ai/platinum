'use client';

// One terminal tab = one INDEPENDENT bash -l shell in the sandbox (each WS spawns a
// fresh PTY host-side — confirmed). xterm.js over the raw-bytes terminal WS; cookie
// auth rides the .platinum.dev upgrade. Paste: text → straight to the PTY; image →
// upload via the files API, then paste the in-VM path (how Claude Code takes images).
// Backend PTY is fixed 80×24 today (resize needs a guest-agent change — noted).

import React, { useEffect, useRef, useState } from 'react';
import { wsBase, loadXterm, uploadPaste, IMG_EXT, registerTerm, unregisterTerm } from './lib';
import { getPrefs, usePrefs, XTERM_THEMES } from './prefs';

// Each terminal tab owns a stable tmux session name (pt-<key>). On connect we
// attach-or-create it, so the shell (and anything running in it, e.g. Claude Code)
// SURVIVES browser close / refresh / reconnect — the tmux server keeps it detached,
// and reopening /tabs reattaches to the same live session with full scrollback.
// Falls back to plain bash where tmux isn't installed (no persistence, still works).
type Props = { sandboxId: string; session: string; active: boolean };

export function TerminalTab({ sandboxId, session, active }: Props) {
  const prefs = usePrefs();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<any>(null);
  const fitRef = useRef<any>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<'connecting' | 'open' | 'closed'>('connecting');
  const [note, setNote] = useState<string | null>(null);
  const reconnectRef = useRef<{ tries: number; timer: any }>({ tries: 0, timer: null });
  const disposedRef = useRef(false);

  // ── write helpers ──────────────────────────────────────────────────────────
  const send = (data: string) => { const ws = wsRef.current; if (ws && ws.readyState === WebSocket.OPEN) ws.send(data); };

  const connect = () => {
    if (disposedRef.current) return;
    setStatus('connecting');
    const url = `${wsBase()}/v1/sandboxes/${sandboxId}/terminal`;
    let ws: WebSocket;
    try { ws = new WebSocket(url); } catch { scheduleReconnect(); return; }
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;
    ws.onopen = () => {
      reconnectRef.current.tries = 0; setStatus('open'); setNote(null);
      // Attach-or-create the persistent tmux session so the shell survives WS close.
      // `-A` = attach if it exists, else create; status bar off for max TUI space.
      // If tmux is missing, the `||` keeps us in the plain login shell.
      const s = session.replace(/[^A-Za-z0-9_-]/g, '');
      // attach-or-create + hide tmux's status bar in the SAME invocation (a separate
      // `tmux set` before any server exists doesn't stick → the green bar showed).
      ws.send(`command -v tmux >/dev/null 2>&1 && exec tmux new-session -A -s ${s} \\; set -g status off\n`);
      termRef.current?.focus();
    };
    ws.onmessage = (e: MessageEvent) => {
      const t = termRef.current; if (!t) return;
      if (typeof e.data === 'string') t.write(e.data);
      else t.write(new Uint8Array(e.data));
    };
    ws.onclose = () => { setStatus('closed'); if (!disposedRef.current) scheduleReconnect(); };
    ws.onerror = () => { try { ws.close(); } catch {} };
  };

  const scheduleReconnect = () => {
    const r = reconnectRef.current;
    if (disposedRef.current || r.timer) return;
    const delay = Math.min(8000, 500 * 2 ** r.tries);
    r.tries++;
    setNote(`disconnected — reconnecting…`);
    r.timer = setTimeout(() => { r.timer = null; connect(); }, delay);
  };

  // ── mount xterm + WS ─────────────────────────────────────────────────────────
  useEffect(() => {
    disposedRef.current = false;
    let ro: ResizeObserver | null = null;
    loadXterm().then(() => {
      if (disposedRef.current || !hostRef.current) return;
      const W = window as any;
      const pr = getPrefs();
      const term = new W.Terminal({
        fontFamily: 'JetBrains Mono, ui-monospace, monospace', fontSize: pr.fontSize, lineHeight: 1.1,
        theme: XTERM_THEMES[pr.theme], cursorBlink: true, scrollback: 8000, allowProposedApi: true,
        // The guest PTY is fixed 80×24; fitting the visible grid keeps the pane full
        // (matches the dashboard terminal). Real resize is a guest-agent follow-up.
      });
      const fit = new W.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(hostRef.current);
      try { fit.fit(); } catch {}
      termRef.current = term; fitRef.current = fit;

      // stdin → WS. (Paste is handled by the container's onPaste so we can route
      // images; xterm's own paste still works for plain text as a fallback.)
      term.onData((d: string) => send(d));

      ro = new ResizeObserver(() => { try { fitRef.current?.fit(); } catch {} });
      ro.observe(hostRef.current);

      connect();
    });
    return () => {
      disposedRef.current = true;
      const r = reconnectRef.current; if (r.timer) { clearTimeout(r.timer); r.timer = null; }
      try { ro?.disconnect(); } catch {}
      try { wsRef.current?.close(); } catch {}
      try { termRef.current?.dispose(); } catch {}
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sandboxId]);

  // refit + refocus when this tab becomes active (it was display:none while hidden)
  useEffect(() => {
    if (active) { setTimeout(() => { try { fitRef.current?.fit(); } catch {}; termRef.current?.focus(); }, 30); }
  }, [active]);

  // apply font-size / theme prefs live to the running terminal
  useEffect(() => {
    const t = termRef.current; if (!t) return;
    t.options.fontSize = prefs.fontSize;
    t.options.theme = XTERM_THEMES[prefs.theme];
    setTimeout(() => { try { fitRef.current?.fit(); } catch {} }, 20);
  }, [prefs]);

  // ── paste (text + image) ─────────────────────────────────────────────────────
  const onPaste = async (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    // image first
    for (const it of Array.from(items)) {
      if (it.kind === 'file' && it.type.startsWith('image/')) {
        e.preventDefault();
        const blob = it.getAsFile();
        if (!blob) return;
        await pasteImage(blob);
        return;
      }
    }
    // plain text → straight to PTY (xterm would also do this, but we want the same
    // path as the image branch and to keep focus on the terminal)
    const text = e.clipboardData.getData('text');
    if (text) { e.preventDefault(); send(text); }
  };

  const pasteImage = async (blob: Blob) => {
    const ext = IMG_EXT[blob.type] || 'png';
    setNote('uploading image…');
    try {
      const path = await uploadPaste(sandboxId, blob, ext);
      send(path + ' '); // paste the in-VM path; Claude Code reads the image from it
      setNote(null);
      termRef.current?.focus();
    } catch (err: any) {
      setNote(err?.status === 409 ? 'sandbox not running' : 'image upload failed');
      setTimeout(() => setNote(null), 2500);
    }
  };

  // Register an imperative handle (keyed by the tmux session) so the mobile key-bar
  // can drive this terminal when it's the active tab.
  useEffect(() => {
    registerTerm(session, { send, pasteImage, focus: () => termRef.current?.focus() });
    return () => unregisterTerm(session);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  return (
    <div className="relative h-full w-full" style={{ backgroundColor: XTERM_THEMES[prefs.theme].background }} onPaste={onPaste}>
      <div ref={hostRef} className="h-full w-full px-2 pt-2" />
      {(status !== 'open' || note) && (
        <div className="pointer-events-none absolute right-2 top-2 z-10 flex items-center gap-1.5 border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-2 py-1 text-[10px] uppercase tracking-wider text-[var(--tb-dim,#a1a1aa)]">
          <span className={'inline-block h-1.5 w-1.5 ' + (status === 'open' ? 'bg-emerald-400' : status === 'connecting' ? 'bg-amber-400' : 'bg-red-400')} />
          {note || (status === 'connecting' ? 'connecting…' : 'disconnected')}
        </div>
      )}
    </div>
  );
}
