'use client';

// "Talk to us" as a form you submit in place: one dialog per page, opened by
// any ContactButton (a window event, so server-rendered sections can carry a
// button without a provider). It posts exactly what /contact posts — POST
// /v1/contact with { name, company, email, provider, message } — with the
// same provider list and the same idle / sending / sent / error states.

import { useEffect, useRef, useState } from 'react';

const OPEN = 'pt-contact-open';
const PROVIDERS = ['No provider yet', 'E2B', 'Daytona', 'Modal', 'AWS', 'Vercel', 'Fly.io', 'Other'];

type Form = { name: string; company: string; email: string; provider: string; message: string };
const EMPTY: Form = { name: '', company: '', email: '', provider: '', message: '' };

/** Any element that opens the contact dialog. `topic` pre-fills the message. */
export function ContactButton({ className, children, topic }: { className?: string; children: React.ReactNode; topic?: string }) {
  return (
    <button type="button" className={className} onClick={() => window.dispatchEvent(new CustomEvent(OPEN, { detail: topic }))}>
      {children}
    </button>
  );
}

export function ContactDialog() {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<Form>(EMPTY);
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');
  const panel = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const on = (e: Event) => {
      back.current = document.activeElement as HTMLElement | null;
      const topic = (e as CustomEvent<string | undefined>).detail;
      setForm((f) => (topic && !f.message ? { ...f, message: topic } : f));
      if (state === 'sent') setState('idle');
      setOpen(true);
    };
    window.addEventListener(OPEN, on);
    return () => window.removeEventListener(OPEN, on);
  }, [state]);

  // focus the first field on open; Esc closes; Tab stays inside the panel
  useEffect(() => {
    if (!open) return;
    const first = panel.current?.querySelector<HTMLElement>('input, select, textarea, button');
    first?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key !== 'Tab' || !panel.current) return;
      const f = Array.from(panel.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input, select, textarea'));
      if (!f.length) return;
      const [a, z] = [f[0], f[f.length - 1]];
      if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
      else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
    };
    document.addEventListener('keydown', key);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', key); document.body.style.overflow = overflow; };
  }, [open]);

  const close = () => { setOpen(false); back.current?.focus?.(); };
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setState('sending');
    try {
      const res = await fetch('/v1/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      setState(res.ok ? 'sent' : 'error');
      if (res.ok) setForm(EMPTY);
    } catch {
      setState('error');
    }
  };

  if (!open) return null;
  return (
    <div className="ct-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div ref={panel} className="ct-panel" role="dialog" aria-modal="true" aria-labelledby="ct-title">
        <div className="ct-head">
          <span className="ct-k">Contact</span>
          <button type="button" className="ct-x" onClick={close} aria-label="Close">×</button>
        </div>
        {state === 'sent' ? (
          <div className="ct-done">
            <h2 id="ct-title" className="ct-h">Thanks. We&apos;ll be in touch within a day.</h2>
            <p className="ct-p">A person reads every message. If it is urgent, write to hello@platinum.dev.</p>
            <button type="button" className="ps-btn" onClick={close}>Close</button>
          </div>
        ) : (
          <form onSubmit={submit} className="ct-form">
            <h2 id="ct-title" className="ct-h">Talk to us.</h2>
            <p className="ct-p">
              Volume, regions, inference access, or a move from another provider: we cover migration costs and take over
              your existing contract.
            </p>
            <div className="ct-row">
              <label><span>Name</span><input value={form.name} onChange={set('name')} autoComplete="name" /></label>
              <label><span>Company</span><input value={form.company} onChange={set('company')} autoComplete="organization" /></label>
            </div>
            <label><span>Work email</span><input type="email" required value={form.email} onChange={set('email')} autoComplete="email" placeholder="name@company.com" /></label>
            <label>
              <span>Sandbox provider today</span>
              <select value={form.provider} onChange={set('provider')}>
                <option value="" disabled>Select…</option>
                {PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </label>
            <label><span>What are you building?</span><textarea rows={4} value={form.message} onChange={set('message')} /></label>
            <div className="ct-foot">
              <button type="submit" className="ps-btn" disabled={state === 'sending'}>{state === 'sending' ? 'Sending…' : 'Send'} <span aria-hidden>›</span></button>
              {state === 'error' && <span className="ct-err" role="alert">Something failed. Email hello@platinum.dev instead.</span>}
            </div>
            <p className="ct-legal">By sending, you agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.</p>
          </form>
        )}
      </div>
    </div>
  );
}
