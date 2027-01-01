'use client';

// One browser tab = a live iframe of a port running inside the sandbox. We expose the
// port (POST /expose → url with the ?t=<hmac-token> baked in) and embed it. The
// exposure is persisted server-side (survives stop/resume), so this tab restores on
// reload/other devices. Embedding requires the Caddy frame-ancestors change; until
// that ships (or if the user's own app sets X-Frame-Options), the iframe is blank and
// the always-present "Open ↗" is the fallback — no silent failure.

import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { api } from './lib';

type Props = { sandboxId: string; port: number; running: boolean; active: boolean };

export function BrowserTab({ sandboxId, port, running, active }: Props) {
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0); // reload key
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [slow, setSlow] = useState(false); // only show the "blank?" hint after a beat
  const attemptsRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setErr(null);
    if (!running) { setErr('stopped'); return; }
    // Idempotent: exposing an already-exposed port just returns its URL + a fresh token.
    api.post<{ url: string }>(`/v1/sandboxes/${sandboxId}/expose`, { port, public: false })
      .then((r) => { if (!cancelled) { attemptsRef.current = 0; setUrl(r.url); setErr(null); } })
      .catch((e: any) => {
        if (cancelled) return;
        setErr(e?.status === 409 ? 'stopped' : 'expose-failed');
        // A restored tab often races the resume window (poll says running, host not
        // serving yet) — a one-shot failure was permanent until manual ↻. Retry a few
        // times with backoff before settling on the error state.
        if (e?.status !== 409 && attemptsRef.current < 3) {
          const wait = 1000 * 2 ** attemptsRef.current;
          attemptsRef.current++;
          setTimeout(() => { if (!cancelled) setNonce((n) => n + 1); }, wait);
        }
      });
    return () => { cancelled = true; };
  }, [sandboxId, port, running, nonce]);

  // switching to a failed tab is intent — give it one fresh attempt
  useEffect(() => {
    if (active && err === 'expose-failed') { attemptsRef.current = 0; setErr(null); setNonce((n) => n + 1); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  useEffect(() => {
    if (loaded || err || !url) { setSlow(false); return; }
    const t = setTimeout(() => setSlow(true), 4000);
    return () => clearTimeout(t);
  }, [loaded, err, url, nonce]);

  const openExternal = () => { if (url) window.open(url, '_blank', 'noopener'); };
  const reload = () => { setLoaded(false); attemptsRef.current = 0; setNonce((n) => n + 1); };

  return (
    <div className="flex h-full w-full flex-col bg-[var(--tb-bg,#0a0a0c)]">
      {/* toolbar */}
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-2">
        <span className="text-[11px] font-mono text-[var(--tb-dim,#a1a1aa)]">localhost:{port}</span>
        <div className="flex-1" />
        <Button variant="ghost" size="sm" icon aria-label="reload" onClick={reload} title="reload">↻</Button>
        <Button variant="ghost" size="sm" icon aria-label="open in new tab" onClick={openExternal} title="open in new tab" disabled={!url}>↗</Button>
      </div>
      {/* body */}
      <div className="relative min-h-0 flex-1">
        {err === 'stopped' && (
          <Center>sandbox isn’t running — start it to preview <span className="font-mono text-[var(--tb-fg,#e4e4e7)]">:{port}</span></Center>
        )}
        {err === 'expose-failed' && <Center>couldn’t expose port {port}</Center>}
        {!err && !url && <Center>exposing :{port}…</Center>}
        {!err && url && (
          <>
            <iframe
              key={nonce}
              ref={iframeRef}
              src={url}
              onLoad={() => setLoaded(true)}
              // transparent until the page paints — a hardcoded white pane used to
              // flash into the dark workspace on every open
              className="h-full w-full border-0"
              style={{ background: loaded ? '#fff' : 'transparent' }}
              // Cross-origin (sbx vs app) → already isolated by SOP; keep it tight.
              sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-modals allow-downloads"
              allow="clipboard-read; clipboard-write; fullscreen"
            />
            {/* hint overlay if the framed app refuses embedding (blank iframe) — only
                after a grace period, or every slow dev server "blocks embedding" */}
            {!loaded && slow && (
              <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
                <div className="pointer-events-auto border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-2.5 py-1 text-[10px] text-[var(--tb-dim,#a1a1aa)]">
                  blank? this app may block embedding —{' '}
                  <button onClick={openExternal} className="link pointer-events-auto">open ↗</button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Center({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full w-full items-center justify-center px-6 text-center text-[12px] text-[var(--tb-mut,#6b6b72)]">{children}</div>;
}
