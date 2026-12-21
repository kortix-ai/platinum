'use client';
// Signing an agent profile in to a ChatGPT plan (/v1/secrets/profiles/:id/chatgpt).
// The API asks OpenAI for a code, this shows it and asks the API where it stands
// until the user has entered it. No token ever reaches the browser.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowSquareOut, Check, Copy, SignIn, X } from '@phosphor-icons/react';
import { Alert, Button, Dialog, DialogContent, Loader, Status, Tooltip } from '@/components/ui';

export type ChatgptLogin = { id: string; status: 'active' | 'signed_out'; secret_id: string; plan: string | null; email: string | null };
type Started = { id: string; user_code: string; verification_url: string; poll_interval_s: number; expires_at: string };

/** The right-hand side of a "ChatGPT plan" row: who is signed in, or the way in. */
export function ChatgptKey({ connected, login, canManage, onSignIn, onDisconnect }: {
  connected: boolean; login?: ChatgptLogin; canManage: boolean; onSignIn: () => void; onDisconnect: () => void;
}) {
  const lost = connected && login?.status !== 'active';
  return (
    <>
      {lost
        ? <Status tone="warn">signed out</Status>
        : connected && <span className="text-[12px] text-zinc-400">{[login?.email, login?.plan].filter(Boolean).join(' · ')}</span>}
      {canManage && (!connected || lost) && (
        <Button size="sm" onClick={onSignIn}><SignIn size={14} />{lost ? 'Sign in again' : 'Sign in'}</Button>
      )}
      {canManage && connected && (
        <Tooltip content="Disconnect">
          <Button variant="ghost" size="sm" icon aria-label="Disconnect" onClick={onDisconnect}><X size={14} /></Button>
        </Tooltip>
      )}
    </>
  );
}

export function ChatgptSignIn({ api, toast, profile, onClose, onDone }: any) {
  const [started, setStarted] = useState<Started | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const start = useCallback(async () => {
    setError(''); setStarted(null); setCopied(false);
    try {
      const s = await api.post(`/v1/secrets/profiles/${profile.id}/chatgpt`, {}, { quiet: true });
      if (alive.current) setStarted(s);
    } catch (e: any) { if (alive.current) setError(String(e?.body?.error || e?.message || e)); }
  }, [api, profile.id]);
  // Once per opening: every start is a new code at OpenAI, and React runs effects twice in development.
  const asked = useRef(false);
  useEffect(() => { if (!asked.current) { asked.current = true; start(); } }, [start]);

  useEffect(() => {
    if (!started) return;
    let stop = false, timer: any;
    const ask = async () => {
      try {
        const r = await api.post(`/v1/secrets/profiles/${profile.id}/chatgpt/${started.id}`, {}, { quiet: true });
        if (stop) return;
        if (r.status === 'active') { toast.success(`ChatGPT connected to ${profile.name}`); await onDone(); return; }
        if (r.status === 'failed') { setError(r.error || 'The sign-in did not finish.'); setStarted(null); return; }
      } catch (e: any) {
        if (stop) return;
        // 404: another tab finished it. Anything else (a dropped request) is asked again.
        if (e?.status === 404) { await onDone(); return; }
      }
      timer = setTimeout(ask, started.poll_interval_s * 1000 + 250);
    };
    timer = setTimeout(ask, started.poll_interval_s * 1000 + 250);
    return () => { stop = true; clearTimeout(timer); };
  }, [started]);

  const copy = async () => {
    try { await navigator.clipboard.writeText(started!.user_code); setCopied(true); } catch { /* it is on screen */ }
  };

  return (
    <Dialog open onOpenChange={o => { if (!o) onClose(); }}>
      <DialogContent title="Sign in with ChatGPT"
        description="Enter this code at OpenAI. Agents in your sandboxes then run on that ChatGPT plan, without the login entering them."
        actions={<>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          {error
            ? <Button variant="accent" onClick={start}>Get a new code</Button>
            : <Button variant="accent" disabled={!started}
                onClick={() => window.open(started!.verification_url, '_blank', 'noopener,noreferrer')}>
                Open OpenAI <ArrowSquareOut size={14} />
              </Button>}
        </>}>
        {error ? <Alert variant="destructive" title="Not signed in.">{error}</Alert> : (
          <div className="flex flex-col items-center gap-4 py-3">
            {started ? (
              <button type="button" onClick={copy} aria-label={copied ? 'Code copied' : 'Copy the code'}
                className="inline-flex items-center gap-3 font-mono text-[26px] tracking-[0.12em] text-zinc-100 cursor-pointer">
                {started.user_code}
                {copied ? <Check size={18} className="text-zinc-400" /> : <Copy size={18} className="text-zinc-500" />}
              </button>
            ) : <div className="h-[39px] grid place-items-center"><Loader label="Getting a code" /></div>}
            {started && <span className="inline-flex items-center gap-2 text-[12px] text-zinc-500"><Loader />Waiting for you to approve it</span>}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
