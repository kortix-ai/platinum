'use client';

// "Copy for your agent": mints an agent link (POST /v1/ptxp/agent-link, the
// session cookie) and copies one sentence any coding agent can act on with no
// sign-in of its own: "Move this project to PTXP: <origin>/ptxp/move.md?k=…".
// The link opens the move runbook, the installer and ptxp downloads for a day,
// for this org only (apps/api/src/ptxpAgentLink.ts); it is not a Platinum key.
import React, { useState } from 'react';

export function agentSentence(origin: string, token: string): string {
  return `Move this project to PTXP: ${origin}/ptxp/move.md?k=${token}`;
}

export function AgentLinkButton({ className }: { className?: string }) {
  const [state, setState] = useState<'idle' | 'busy' | 'copied' | 'shown' | 'error'>('idle');
  const [text, setText] = useState('');
  const go = async () => {
    setState('busy');
    try {
      const r = await fetch('/v1/ptxp/agent-link', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!r.ok) throw new Error(String(r.status));
      const { token } = (await r.json()) as { token: string };
      const s = agentSentence(window.location.origin, token);
      setText(s);
      try { await navigator.clipboard.writeText(s); setState('copied'); } catch { setState('shown'); }
    } catch {
      setState('error');
    }
  };
  return (
    <span className={`inline-flex flex-col gap-1 ${className ?? ''}`}>
      <button type="button" onClick={go} disabled={state === 'busy'}
        className="inline-flex h-8 items-center border border-[var(--x-accent)] px-3 text-[11px] uppercase tracking-[0.16em] text-[var(--x-accent)] hover:bg-[var(--x-accent)] hover:text-[var(--x-bg)] disabled:opacity-60"
        title="A link your coding agent can open: the move runbook, valid for a day, for your organization only">
        {state === 'busy' ? 'Making a link…' : state === 'copied' ? 'Copied: paste it into your agent' : 'Copy for your agent'}
      </button>
      {state === 'shown' && <code className="max-w-[28rem] select-all break-all text-[11px] text-[var(--x-dim)]">{text}</code>}
      {state === 'error' && <span className="text-[11px] text-[var(--x-mut)]">Could not make a link. Sign in again and retry.</span>}
    </span>
  );
}
