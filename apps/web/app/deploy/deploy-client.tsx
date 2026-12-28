'use client';

// The /deploy page's one island. Signed out: create an account or sign in, and come back here (?next=). Signed in:
// which organization it deploys to (a member of several picks one), who is signed in, one field per key, then Deploy
// runs plan.ts deploy() with the session: keys → build → start → link. Nothing is created and nothing costs money
// before that click.
//
// Everything lands in the session's ACTIVE organization, which another tab (the dashboard) can change at any time,
// so Deploy reads /v1/auth/me again first and stops if it is no longer the one this page names.

import { CaretDown, LockSimple } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { switchOrg } from '../cli-auth/org-select';
import { accountOf, beforeDeploy, orgLabel, type Account } from './account';
import { DeployError, deploy, type DeployPlan, type Started, type Step } from './plan';

type View =
  | { kind: 'loading' } | { kind: 'signed-out' } | { kind: 'form'; error?: string; sandboxId?: string }
  | { kind: 'running'; step: Step | 'check'; org: string } | { kind: 'done'; started: Started; org: string };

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

/** GET /v1/auth/me: `me` is null unless it answered 200; `status` 0 means it was not reached. */
const readMe = () => fetch('/v1/auth/me', { credentials: 'include', signal: AbortSignal.timeout(10_000) })
  .then(async (r) => ({ status: r.status, me: r.ok ? await r.json().catch(() => null) : null }))
  .catch(() => ({ status: 0, me: null }));

export default function DeployClient({ plan, here }: { plan: DeployPlan; here: string }) {
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [acct, setAcct] = useState<Account | null>(null);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [switching, setSwitching] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [copied, setCopied] = useState(false);
  const picks = useRef(0);
  // Set before the first await of a deploy, so a second click, Enter or pick in that gap does nothing.
  const busy = useRef(false);

  useEffect(() => {
    void readMe().then(({ me }) => {
      const a = accountOf(me);
      setAcct(a);
      setView(a ? { kind: 'form' } : { kind: 'signed-out' });
    });
  }, []);

  const missing = plan.secrets.filter((s) => !s.optional && !keys[s.env]?.trim()).map((s) => s.env);

  // Only the latest pick's answer is shown; Deploy checks the session's organization again in any case.
  const pickOrg = async (orgId: string) => {
    if (busy.current || !acct || orgId === (pending ?? acct.orgId)) return;
    const mine = ++picks.current;
    setSwitching(true); setPending(orgId); setNotice(''); setView({ kind: 'form' });
    const r = await switchOrg(fetch, orgId);
    if (mine !== picks.current) return;
    setPending(null);
    const a = accountOf(r.me);
    if (a) setAcct(a);
    else if (r.me || r.ok) { setAcct(null); setView({ kind: 'signed-out' }); }
    if (!r.ok) setNotice(r.error);
    setSwitching(false);
  };

  const signOut = async () => {
    const r = await fetch('/api/auth/sign-out', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null);
    if (!r?.ok) { setNotice('Signing out did not work. Try again.'); return; }
    setKeys({}); setNotice(''); setAcct(null); setView({ kind: 'signed-out' });
  };

  const start = async () => {
    if (busy.current || switching || !acct) return;
    busy.current = true;
    setNotice('');
    setView({ kind: 'running', step: 'check', org: acct.orgName });
    // The session's organization now, not when the page loaded: another tab may have switched it.
    const check = beforeDeploy(await readMe(), acct.orgId);
    if (check.kind !== 'go') {
      busy.current = false;
      if (check.kind === 'signed-out') { setKeys({}); setAcct(null); setView({ kind: 'signed-out' }); return; }
      if (check.kind === 'unreachable') { setView({ kind: 'form', error: 'Platinum could not be reached. Nothing was created; try again in a moment.' }); return; }
      setAcct(check.acct);
      setView({ kind: 'form', error: `Your session is now in ${check.acct.orgName}, not the organization shown before. Nothing was created. Check where it goes, then deploy again.` });
      return;
    }
    const org = check.acct.orgName;
    try {
      const started = await deploy(plan, keys, api, (step) => setView({ kind: 'running', step, org }));
      setKeys({});
      setView({ kind: 'done', started, org });
    } catch (e) {
      const d = e instanceof DeployError ? e : null;
      setView({
        kind: 'form', sandboxId: d?.sandboxId,
        error: d?.code === 'insufficient_credits' ? `${org} has no credit. Verify your email in the dashboard for free credit, or add credit, then deploy again.`
          : d?.code === 'org_template_quota_exceeded' ? `${org} has as many templates as it may keep. Delete one in the dashboard, then deploy again.`
          : (e as Error).message,
      });
    } finally {
      busy.current = false;
    }
  };

  const next = encodeURIComponent(here);
  if (view.kind === 'loading') return <div className="pt-dp-act pt-dp-wait" aria-busy="true" />;

  if (view.kind === 'signed-out') {
    return (
      <div className="pt-dp-act">
        <p className="pt-dp-title">Sign in to deploy</p>
        <p className="pt-dp-help">{plan.name} runs in your own Platinum account. You come back to this page after.</p>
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
      <div className="pt-dp-act">
        <p className="pt-dp-title">Deploying {plan.name} to {view.org}</p>
        <ol className="pt-dp-steps" aria-live="polite">
          {STEPS.map(([s, label], i) => (
            <li key={s} data-state={i < at ? 'done' : i === at ? 'now' : 'next'}><span className="pt-dp-sq" aria-hidden />{label}</li>
          ))}
        </ol>
      </div>
    );
  }

  if (view.kind === 'done') {
    const { started } = view;
    return (
      <div className="pt-dp-act" role="status">
        <p className="pt-dp-title"><span className="pt-dp-sq" data-state="done" aria-hidden />{plan.name} is running in {view.org}</p>
        {started.residential === 'skipped' ? (
          <p className="pt-dp-help">It started without the residential IP: that needs bought credit. Turn it on later in the sandbox&apos;s Network tab.</p>
        ) : null}
        <div className="pt-dp-row">
          <a className="pt-btn-primary" href={started.url} target="_blank" rel="noopener noreferrer">Open {plan.name}</a>
          <button type="button" className="pt-btn-secondary" onClick={() => navigator.clipboard?.writeText(started.url).then(() => setCopied(true), () => {})}>
            {copied ? 'Link copied' : 'Copy the link'}
          </button>
        </div>
        <p className="pt-dp-help">The link is private: anyone who has it can open the app, so keep it to yourself.{plan.sleep_after_minutes ? ` It sleeps after ${plan.sleep_after_minutes} idle minutes and wakes when the link is opened.` : ''} It is the sandbox {started.name} under <a href="/dashboard#sandboxes">Sandboxes</a>.</p>
      </div>
    );
  }

  const a = acct!;
  return (
    <form className="pt-dp-act" onSubmit={(e) => { e.preventDefault(); if (!missing.length) void start(); }}>
      <div className="pt-dp-account">
        <div className="pt-dp-to">
          <label htmlFor="pt-dp-org">Deploy to</label>
          {a.orgs.length > 1 ? (
            <span className="pt-dp-select">
              <select id="pt-dp-org" value={pending ?? a.orgId ?? ''} onChange={(e) => void pickOrg(e.target.value)}>
                {a.orgs.map((o) => <option key={o.id} value={o.id}>{orgLabel(o)}</option>)}
              </select>
              <CaretDown aria-hidden size={14} />
            </span>
          ) : <output id="pt-dp-org" className="pt-dp-org">{a.orgName}</output>}
        </div>
        <p className="pt-dp-who">
          <span>Signed in as {a.email}</span>
          <button type="button" className="pt-dp-link hit-area-y-3" onClick={() => void signOut()}>Sign out</button>
        </p>
        {notice ? <p className="pt-dp-error" role="alert"><span className="pt-dp-sq" data-state="failed" aria-hidden />{notice}</p> : null}
      </div>

      {plan.secrets.map((s) => {
        const id = `pt-dp-key-${s.env}`;
        return (
          <div key={s.env} className="pt-dp-field">
            <label htmlFor={id}><code>{s.env}</code>{s.optional ? <span className="pt-dp-opt">optional</span> : null}</label>
            <input id={id} className="pt-dp-input" type="password" autoComplete="off" spellCheck={false} placeholder={s.optional ? 'Leave empty to skip' : 'Paste your key'}
              aria-describedby={`${id}-safe`} value={keys[s.env] ?? ''} onChange={(e) => setKeys((k) => ({ ...k, [s.env]: e.target.value }))} />
            <p className="pt-dp-safe" id={`${id}-safe`}>
              <LockSimple aria-hidden size={14} weight="bold" />
              <span>Encrypted and kept in {a.orgName}. {plan.name} never holds it: Platinum adds it only to requests to {s.hosts.join(', ')}, the {s.hosts.length > 1 ? 'hosts' : 'host'} the repository named.</span>
            </p>
          </div>
        );
      })}

      {view.error ? (
        <p className="pt-dp-error" role="alert">
          <span className="pt-dp-sq" data-state="failed" aria-hidden />
          <span>{view.error}{view.sandboxId ? <> See it under <a href="/dashboard#sandboxes">Sandboxes</a>.</> : null}</span>
        </p>
      ) : null}

      <div className="pt-dp-row">
        <button type="submit" className="pt-btn-primary pt-dp-go" disabled={missing.length > 0 || switching}>Deploy {plan.name}</button>
        <span className="pt-dp-whisper">Nothing is created until you click.</span>
      </div>
    </form>
  );
}
