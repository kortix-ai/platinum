// @ts-nocheck — extracted from the htm admin panel.
'use client';
import React, { useEffect, useRef, useState } from 'react';
import htm from 'htm';
import { Terminal as TerminalIcon, X } from '@phosphor-icons/react';
import { Terminal } from 'xterm';
import { FitAddon } from 'xterm-addon-fit';
import 'xterm/css/xterm.css';

// Preserve the adapter for legacy terminal consumers after loading.
if (typeof window !== 'undefined') {
  (window as any).Terminal = Terminal;
  (window as any).FitAddon = { FitAddon };
}
const html = htm.bind(React.createElement as any) as any;

const TerminalModal = ({ sandbox, token, onClose }) => {
  const [status, setStatus] = useState('connecting…');
  const containerRef = useRef(null);
  useEffect(() => {
    const term = new Terminal({
      cursorBlink: true, fontSize: 13, fontFamily: 'Obel Mono,ui-monospace,Menlo,monospace',
      theme: { background: '#000', foreground: '#e8e8ec', cursor: '#e8e8ec' }, convertEol: true,
    });
    // Named class export, not the CDN namespace.
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    fit.fit();
    const onResize = () => { try { fit.fit(); } catch {} };
    window.addEventListener('resize', onResize);

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/v1/sandboxes/${sandbox.id}/terminal?token=${encodeURIComponent(token)}`;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    let firstFrame = true;
    ws.onopen = () => { setStatus(`connected · ${sandbox.internalIp}`); term.focus(); };
    ws.onmessage = (e) => {
      let buf = typeof e.data === 'string' ? new TextEncoder().encode(e.data) : new Uint8Array(e.data);
      if (firstFrame && buf.length >= 4) {
        const len = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0);
        if (len > 0 && len < 256 && buf.length >= 4 + len) buf = buf.subarray(4 + len);
        firstFrame = false;
      }
      if (buf.length) term.write(buf);
    };
    ws.onclose = (e) => setStatus(`closed · code ${e.code}${e.reason ? ` · ${e.reason}` : ''}`);
    ws.onerror = () => setStatus('error');
    const dispose = term.onData((d) => { if (ws.readyState === 1) ws.send(d); });

    return () => {
      window.removeEventListener('resize', onResize);
      try { dispose.dispose(); } catch {}
      try { ws.close(); } catch {}
      try { term.dispose(); } catch {}
    };
  }, [sandbox.id, sandbox.internalIp, token]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return html`
    <div class="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-2 sm:p-4"
      onClick=${(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="w-full max-w-4xl max-h-full bg-zinc-950 border border-zinc-800 flex flex-col overflow-hidden">
        <div class="flex items-center justify-between px-3 py-2 border-b border-zinc-800 shrink-0">
          <div class="flex items-center gap-2 min-w-0">
            <${TerminalIcon} className="w-3.5 h-3.5 text-zinc-200 flex-shrink-0" strokeWidth=${1.5} />
            <div class="min-w-0">
              <div class="text-xs text-zinc-200 truncate">${sandbox.id}</div>
              <div class="text-[10px] text-zinc-500 truncate">${status}</div>
            </div>
          </div>
          <button onClick=${onClose} class="w-7 h-7 inline-flex items-center justify-center text-zinc-500 hover:text-zinc-100">
            <${X} className="w-3.5 h-3.5" strokeWidth=${1.5} />
          </button>
        </div>
        <!-- min-h-0 + overflow-hidden so a short viewport takes rows off the
             terminal rather than pushing the footer (and its close hint) off
             the bottom of the shell. -->
        <div class="bg-black p-2 min-h-0 overflow-hidden"><div ref=${containerRef} class="admin-term w-full"></div></div>
        <div class="px-3 py-1.5 border-t border-zinc-800 text-[10px] text-zinc-600 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 shrink-0">
          <span>type to interact · <kbd class="px-1 bg-zinc-900 border border-zinc-800">esc</kbd> to close</span>
          <span>${sandbox.cpu}c · ${(sandbox.ramMb/1024).toFixed(1)} gb</span>
        </div>
      </div>
    </div>`;
};

export default TerminalModal;
