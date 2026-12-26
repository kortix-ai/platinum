'use client';

// The /deploy page's one island. Signed out: create an account or sign in, and come back here (?next=). Signed in:
// one field per key, then Deploy runs plan.ts deploy() with the session: keys → build → start → link. Nothing is
// created and nothing costs money before that click.

import { useEffect, useState } from 'react';
import { Button, Field, Input } from '@/components/ui';
import { DeployError, deploy, type DeployPlan, type Started, type Step } from './plan';

type Me = { user?: { email?: string } | null } | null;
type View =
  | { kind: 'loading' } | { kind: 'signed-out' } | { kind: 'ready'; email: string }
  | { kind: 'running'; step: Step } | { kind: 'done'; started: Started } | { kind: 'failed'; error: string; sandboxId?: string; email: string };

const STEPS: [Step, string][] = [
  ['keys', 'Storing your keys as secrets'],
  ['build', 'Preparing the image (the first time takes 1 to 3 minutes)'],
  ['start', 'Starting the sandbox'],
  ['link', 'Opening a private link'],
];

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(path, {
    method, credentials: 'include',
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

export default function DeployClient({ plan, here }: { plan: DeployPlan; here: string }) {
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    fetch('/v1/auth/me', { credentials: 'include' })
      .then(async (r) => (r.ok ? ((await r.json().catch(() => null)) as Me) : null))
      .then((me) => setView(me?.user ? { kind: 'ready', email: me.user.email ?? '' } : { kind: 'signed-out' }))
      .catch(() => setView({ kind: 'signed-out' }));
  }, []);

  const email = view.kind === 'ready' || view.kind === 'failed' ? view.email : '';
  const missing = plan.secrets.filter((s) => !s.optional && !keys[s.env]?.trim()).map((s) => s.env);

  const start = async () => {
    setView({ kind: 'running', step: 'keys' });
    try {
      const started = await deploy(plan, keys, api, (step) => setView({ kind: 'running', step }));
      setKeys({});
      setView({ kind: 'done', started });
    } catch (e) {
      const d = e instanceof DeployError ? e : null;
      setView({
        kind: 'failed', email, sandboxId: d?.sandboxId,
        error: d?.code === 'insufficient_credits' ? 'Your account has no credit. Verify your email in the dashboard for free credit, or add credit, then deploy again.'
          : d?.code === 'org_template_quota_exceeded' ? 'Your organization has as many templates as it may keep. Delete one in the dashboard, then deploy again.'
          : (e as Error).message,
      });
    }
  };

  const next = encodeURIComponent(here);
  if (view.kind === 'loading') return <div className="pt-dp-act" aria-busy="true" />;
  if (view.kind === 'signed-out') {
    return (
      <div className="pt-dp-act">
        <p className="pt-dp-help">It runs in your own Platinum account. Sign in to continue; you come back to this page.</p>
        <div className="pt-dp-row">
          <a className="pt-btn-primary" href={`/dashboard?next=${next}#signup`}>Create an account</a>
          <a className="pt-btn-secondary" href={`/dashboard?next=${next}#login`}>Sign in</a>
        </div>
      </div>
    );
  }
  if (view.kind === 'running') {
    const at = STEPS.findIndex(([s]) => s === view.step);
    return (
      <ol className="pt-dp-act pt-dp-steps" aria-live="polite">
        {STEPS.map(([s, label], i) => (
          <li key={s} data-state={i < at ? 'done' : i === at ? 'now' : 'next'}><span className="pt-dp-sq" aria-hidden />{label}</li>
        ))}
      </ol>
    );
  }
  if (view.kind === 'done') {
    const { started } = view;
    return (
      <div className="pt-dp-act" role="status">
        <p className="pt-dp-title"><span className="pt-dp-sq" data-state="done" aria-hidden />{plan.repo} is running as {started.name}.</p>
        {started.residential === 'skipped' ? (
          <p className="pt-dp-help">It started without the residential IP: that needs bought credit. Turn it on later in the sandbox&apos;s Network tab.</p>
        ) : null}
        <div className="pt-dp-row">
          <a className="pt-btn-primary" href={started.url} target="_blank" rel="noopener noreferrer">Open {plan.name}</a>
          <button type="button" className="pt-btn-secondary" onClick={() => navigator.clipboard?.writeText(started.url).then(() => setCopied(true), () => {})}>
            {copied ? 'Link copied' : 'Copy the link'}
          </button>
        </div>
        <p className="pt-dp-help">The link is private: anyone who has it can open the app, so keep it to yourself.{plan.sleep_after_minutes ? ` It sleeps after ${plan.sleep_after_minutes} idle minutes and wakes when the link is opened.` : ''} Manage it under <a href="/dashboard#sandboxes">Sandboxes</a>.</p>
      </div>
    );
  }
  return (
    <form className="pt-dp-act" onSubmit={(e) => { e.preventDefault(); if (!missing.length) void start(); }}>
      {plan.secrets.map((s) => (
        <Field key={s.env} label={<code>{s.env}</code>} optional={s.optional} help={`Sent only to ${s.hosts.join(', ')}`}>
          <Input type="password" autoComplete="off" spellCheck={false} value={keys[s.env] ?? ''}
            onChange={(e) => setKeys((k) => ({ ...k, [s.env]: e.target.value }))} />
        </Field>
      ))}
      {view.kind === 'failed' ? (
        <p className="pt-dp-error" role="alert">
          <span className="pt-dp-sq" data-state="failed" aria-hidden />{view.error}
          {view.sandboxId ? <> See it under <a href="/dashboard#sandboxes">Sandboxes</a>.</> : null}
        </p>
      ) : null}
      <div className="pt-dp-row">
        <Button type="submit" variant="accent" disabled={missing.length > 0}>Deploy {plan.name}</Button>
        <span className="pt-dp-whisper">Signed in as {email}</span>
      </div>
    </form>
  );
}
