'use client';

// The /contact inquiry form: POST /v1/contact (same-origin /v1 proxy → the house email). The sandbox-provider
// question feeds the migration pitch (we subsidize migration costs and take over existing contracts).

import { fullName } from '@/lib/person-name';
import { useState } from 'react';

const PROVIDERS = ['No provider yet', 'E2B', 'Daytona', 'Modal', 'AWS', 'Vercel', 'Fly.io', 'Other'];

export default function ContactForm() {
  const [form, setForm] = useState({ firstName: '', lastName: '', company: '', email: '', provider: '', message: '' });
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setState('sending');
    try {
      const res = await fetch('/v1/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: fullName(form.firstName, form.lastName), company: form.company, email: form.email, provider: form.provider, message: form.message }),
      });
      setState(res.ok ? 'sent' : 'error');
    } catch {
      setState('error');
    }
  };

  if (state === 'sent') {
    return (
      <div className="pt-ct-sent" role="status">
        <span className="pt-cm-act-t">Sent <span aria-hidden>✓</span></span>
        <span className="pt-ct-help">We&apos;ll reply within a day, from {'hello@platinum.dev'}.</span>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="pt-ct-form">
      <div className="pt-ct-row">
        <input className="pt-ct-field" placeholder="First name" autoComplete="given-name" value={form.firstName} onChange={set('firstName')} aria-label="First name" />
        <input className="pt-ct-field" placeholder="Last name" autoComplete="family-name" value={form.lastName} onChange={set('lastName')} aria-label="Last name" />
      </div>
      <input className="pt-ct-field" placeholder="Company" autoComplete="organization" value={form.company} onChange={set('company')} aria-label="Company" />
      <input className="pt-ct-field" placeholder="name@company.com" type="email" required autoComplete="email" value={form.email} onChange={set('email')} aria-label="Email" />
      <label className="pt-ct-q">
        <span>Sandbox provider today</span>
        <select className={form.provider ? 'pt-ct-field' : 'pt-ct-field empty'} value={form.provider} onChange={set('provider')} aria-label="Current sandbox provider">
          <option value="" disabled>Select…</option>
          {PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
      </label>
      <textarea className="pt-ct-field pt-ct-msg" placeholder="What are you building?" value={form.message} onChange={set('message')} aria-label="Message" />
      <div className="pt-ct-send">
        <button type="submit" className="pt-cm-act pt-ct-btn" disabled={state === 'sending'}>
          <span className="pt-cm-act-t">{state === 'sending' ? 'Sending…' : 'Send'} <span aria-hidden>→</span></span>
        </button>
        {state === 'error' && <span className="pt-ct-help">That failed. Email hello@platinum.dev instead.</span>}
      </div>
      <p className="pt-ct-legal">
        By sending, you agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.
      </p>
    </form>
  );
}
