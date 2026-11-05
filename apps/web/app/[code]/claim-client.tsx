'use client';

// The claim steps for a printed promo code: account → verify → claim.
//
// Everything is same-origin (/api/auth/*, /v1/* are rewritten to this lane's
// API in next.config.ts), with the session cookie. The server decides; this
// only shows the step the visitor is on:
//   signed out   → create an account or sign in (the dashboard's own forms,
//                  which come back here through ?next=)
//   unverified   → the verification link, sent back to this page
//   ready        → one button: POST /v1/billing/promotions/redeem
//   claimed      → the credit and when it expires
// Refusals carry their reason (promotions.ts PromotionRefusedError): a public
// code may say it was already claimed or has ended.
//
// A visitor never sees a code. The two printed links (roll-up, flyer) are ONE
// offer in one claim group; the path only records where the claimer came from,
// through the redemption's promotion.

import { useCallback, useEffect, useState } from 'react';
import ClaimBar from './claim-bar';

export type PromoPreview = {
  code: string;
  credit_usd: number;
  credit_ttl_seconds: number | null;
  starts_at: string;
  ends_at: string;
  status: 'active' | 'scheduled' | 'ended';
};

type Me = { user?: { email?: string; emailVerified?: boolean } | null } | null;
type Step =
  | { kind: 'loading' }
  | { kind: 'signed-out' }
  | { kind: 'unverified'; email: string }
  | { kind: 'ready'; email: string }
  | { kind: 'claimed'; creditUsd: number; expiresAt: string | null }
  | { kind: 'refused'; title: string; body: string; dashboard?: boolean };

const usd = (n: number) => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`);
const lifeText = (s: number | null) => {
  if (s == null) return null;
  const d = s / 86_400;
  if (d >= 1 && Number.isInteger(d)) return `${d} day${d === 1 ? '' : 's'}`;
  const h = Math.round(s / 3600);
  return h >= 1 ? `${h} hour${h === 1 ? '' : 's'}` : `${Math.max(1, Math.round(s / 60))} minutes`;
};
const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export default function ClaimClient({ promo }: { promo: PromoPreview }) {
  const [step, setStep] = useState<Step>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [note, setNote] = useState('');
  const here = `/${promo.code.toLowerCase()}`;
  const life = lifeText(promo.credit_ttl_seconds);

  const probe = useCallback(async () => {
    try {
      const r = await fetch('/v1/auth/me', { credentials: 'include' });
      if (!r.ok) return setStep({ kind: 'signed-out' });
      const me = (await r.json().catch(() => null)) as Me;
      const email = me?.user?.email ?? '';
      if (!me?.user) return setStep({ kind: 'signed-out' });
      setStep(me.user.emailVerified ? { kind: 'ready', email } : { kind: 'unverified', email });
    } catch {
      setStep({ kind: 'signed-out' });
    }
  }, []);

  useEffect(() => {
    // Back from the verification link: drop our flag from the URL, then re-read.
    const u = new URL(window.location.href);
    if (u.searchParams.has('verified') || u.searchParams.has('error')) {
      const failed = u.searchParams.get('error');
      u.searchParams.delete('verified'); u.searchParams.delete('error');
      history.replaceState({}, '', u.pathname + (u.search ? u.search : ''));
      if (failed) setNote('That verification link has expired. Send a new one below.');
    }
    void probe();
  }, [probe]);

  const resend = async (email: string) => {
    setBusy(true); setNote('');
    try {
      const r = await fetch('/api/auth/send-verification-email', {
        method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, callbackURL: `${window.location.origin}${here}?verified=1` }),
      });
      if (r.ok) setSent(true); else setNote('Could not send the link. Try again in a minute.');
    } catch { setNote('Could not send the link. Try again in a minute.'); }
    finally { setBusy(false); }
  };

  const claim = async () => {
    setBusy(true); setNote('');
    try {
      const r = await fetch('/v1/billing/promotions/redeem', {
        method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: promo.code }),
      });
      const j = await r.json().catch(() => ({} as any));
      if (r.ok) {
        try { window.dispatchEvent(new Event('pt:balance-changed')); } catch { /* not in the dashboard */ }
        return setStep({ kind: 'claimed', creditUsd: Number(j.credit_usd ?? promo.credit_usd), expiresAt: j.expires_at ?? null });
      }
      const code = j?.code ?? '';
      if (code === 'email_unverified') return void probe();
      if (code === 'already_claimed') {
        return setStep({ kind: 'refused', title: 'Already claimed.', body: 'This offer is one per person, and it is already on your account, your organization or your email address.', dashboard: true });
      }
      if (code === 'ended' || code === 'promotion_unavailable' || r.status === 404) {
        return setStep({ kind: 'refused', title: 'This offer has ended.', body: 'You can still create sandboxes with credit you add yourself.', dashboard: true });
      }
      if (code === 'forbidden') {
        return setStep({ kind: 'refused', title: 'Ask an owner to claim.', body: 'Only an owner or admin of this organization can add credit. Switch to your own workspace in the dashboard, then come back.', dashboard: true });
      }
      if (code === 'email_not_eligible') {
        return setStep({ kind: 'refused', title: 'Use a permanent email.', body: 'Disposable email addresses are not eligible for this offer. Sign in with a permanent address to claim it.', dashboard: true });
      }
      if (code === 'busy') return setNote('This offer is taking many claims right now. Try again in an hour.');
      if (r.status === 429) return setNote('Too many attempts. Wait a minute and try again.');
      setNote(j?.error || 'Something went wrong. Try again shortly.');
    } catch {
      setNote('Something went wrong. Try again shortly.');
    } finally { setBusy(false); }
  };

  const next = encodeURIComponent(here);
  const ended = promo.status === 'ended';
  const scheduled = promo.status === 'scheduled';
  const struck = step.kind === 'claimed';
  // What the credit buys, only where the sum is true: the free pools (4 vCPU, 8 GB,
  // 40 GB) running flat out for 7 days cost ~$37 at list price.
  const week = promo.credit_ttl_seconds === 604_800 && promo.credit_usd >= 37;

  return (
    <>
      <ClaimBar usd={usd(promo.credit_usd)} life={life} struck={struck} />

      <div className="pt-claim-copy">
        <h1 className="tabular-nums">{usd(promo.credit_usd)} of compute,<br />on us.</h1>
        <p className="pt-claim-sub">
          {week ? 'Small, powerful computers for AI agents. Run four sandboxes around the clock for a week.'
            : `Small, powerful computers for AI agents.${life ? ` The credit is yours for ${life} once you claim it.` : ''}`}
        </p>

        <Steps step={step} />

        <div className="pt-claim-act" aria-live="polite">
          {ended ? (
            <Message title="This offer has ended." body="You can still run sandboxes with credit you add yourself." dashboard />
          ) : scheduled ? (
            <Message title={`Opens ${when(promo.starts_at)}.`} body="Come back then to claim it." />
          ) : step.kind === 'loading' ? null : step.kind === 'signed-out' ? (
            <div className="pt-claim-row">
              <a className="pt-btn-primary" href={`/dashboard?next=${next}#signup`}>Create an account</a>
              <a className="pt-btn-secondary" href={`/dashboard?next=${next}#login`}>Sign in</a>
            </div>
          ) : step.kind === 'unverified' ? (
            <>
              <p className="pt-claim-note">
                {sent ? <>Sent. The link in <b>{step.email}</b> brings you back here.</>
                  : <>Verify <b>{step.email}</b> to claim. The link is in your inbox.</>}
              </p>
              <div className="pt-claim-row">
                <button className="pt-btn-secondary" onClick={() => resend(step.email)} disabled={busy}>
                  {busy ? 'Sending…' : sent ? 'Send it again' : 'Send the link again'}
                </button>
                <button className="pt-btn-secondary" onClick={() => void probe()} disabled={busy}>I verified it</button>
              </div>
            </>
          ) : step.kind === 'ready' ? (
            <>
              <div className="pt-claim-row">
                <button className="pt-btn-primary" onClick={claim} disabled={busy} style={{ minWidth: 220 }}>
                  {busy ? 'Claiming…' : `Claim ${usd(promo.credit_usd)}`}
                </button>
              </div>
              <span className="pt-claim-whisper">Signed in as {step.email}</span>
            </>
          ) : step.kind === 'claimed' ? (
            <>
              <div className="pt-claim-title tabular-nums">{usd(step.creditUsd)} is on your account.</div>
              {step.expiresAt ? <span className="pt-claim-whisper">Use it by {when(step.expiresAt)}.</span> : null}
              <div className="pt-claim-row"><a className="pt-btn-primary" href="/dashboard#sandboxes">Create a sandbox</a></div>
            </>
          ) : (
            <Message title={step.title} body={step.body} dashboard={step.dashboard} />
          )}
          {note ? <span className="pt-claim-note">{note}</span> : null}
        </div>

        <p className="pt-claim-fine">
          One per person{life ? `, for ${life} from your claim` : ''}. Compute only, on free-plan limits.
        </p>
      </div>
    </>
  );
}

function Steps({ step }: { step: Step }) {
  const at = step.kind === 'signed-out' || step.kind === 'loading' ? 0
    : step.kind === 'unverified' ? 1
    : step.kind === 'ready' ? 2 : 3;
  const names = ['Account', 'Verify', 'Claim'];
  return (
    <ol aria-label="Steps" className="pt-claim-steps">
      {names.map((n, i) => (
        <li key={n} className={i < at ? 'is-done' : i === at ? 'is-now' : ''}><i aria-hidden="true" />{n}</li>
      ))}
    </ol>
  );
}

function Message({ title, body, dashboard }: { title: string; body: string; dashboard?: boolean }) {
  return (
    <>
      <div className="pt-claim-title">{title}</div>
      <p className="pt-claim-note">{body}</p>
      {dashboard ? <div className="pt-claim-row"><a className="pt-btn-secondary" href="/dashboard">Open the dashboard</a></div> : null}
    </>
  );
}
