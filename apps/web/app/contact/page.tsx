'use client';

// /contact — generic inquiry form, platinum-styled (landing tokens). Posts to
// the API's public POST /v1/contact (same-origin /v1 proxy → Mailtrap house
// email). Deliberately JUST the form — no cal.com booking panel (removed per
// user; re-add only if asked). The sandbox-provider question feeds the
// migration pitch: we subsidize migration costs and take over existing
// contracts.

import { fullName } from '@/lib/person-name';
import { useState } from 'react';
import PtLogo from '@/components/pt-logo';
import '../_landing/landing.css';

const PROVIDERS = ['No provider yet', 'E2B', 'Daytona', 'Modal', 'AWS', 'Vercel', 'Fly.io', 'Other'];

const FIELD: React.CSSProperties = {
  width: '100%',
  background: 'var(--pt-900)',
  border: '1px solid var(--pt-800)',
  color: 'var(--pt-200)',
  fontSize: 14,
  padding: '10px 12px',
  outline: 'none',
};

export default function ContactPage() {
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

  return (
    <div className="landing-root" style={{ minHeight: '100vh' }}>
      <header className="flex items-center justify-between px-6 sm:px-10" style={{ height: 60, borderBottom: '1px solid var(--pt-800)' }}>
        <a href="/" style={{ color: 'var(--pt-100)' }}><PtLogo /></a>
        <a href="/docs" className="text-[12px] uppercase" style={{ color: 'var(--pt-400)', letterSpacing: '0.16em' }}>Docs</a>
      </header>

      <main className="px-6 sm:px-10 lg:px-14 py-14" style={{ maxWidth: 760, margin: '0 auto' }}>
        <div className="pt-band"><span className="pt-label">Contact</span></div>
        <h1 className="text-[28px] sm:text-[36px] leading-[1.1] mb-4" style={{ color: 'var(--pt-100)', letterSpacing: '-0.015em' }}>
          Talk to us.
        </h1>
        <p className="text-[15px] leading-relaxed mb-12" style={{ color: 'var(--pt-300)', maxWidth: 640 }}>
          Already on another sandbox provider? <strong style={{ color: 'var(--pt-100)', fontWeight: 500 }}>We subsidize
          all migration costs and take over your existing contract</strong> when you move to Platinum.
        </p>

        <form onSubmit={submit} className="space-y-4" style={{ maxWidth: 460 }}>
          <div className="grid grid-cols-2 gap-4">
            <input style={FIELD} placeholder="First name" autoComplete="given-name" value={form.firstName} onChange={set('firstName')} aria-label="First name" />
            <input style={FIELD} placeholder="Last name" autoComplete="family-name" value={form.lastName} onChange={set('lastName')} aria-label="Last name" />
          </div>
          <input style={FIELD} placeholder="Company name" value={form.company} onChange={set('company')} aria-label="Company name" />
          <input style={FIELD} placeholder="name@company.com" type="email" required value={form.email} onChange={set('email')} aria-label="Email" />
          <div>
            <label className="block text-[11px] uppercase mb-2" style={{ color: 'var(--pt-400)', letterSpacing: '0.16em' }}>
              Do you use a sandbox provider today?
            </label>
            <select style={{ ...FIELD, appearance: 'none' }} value={form.provider} onChange={set('provider')} aria-label="Current sandbox provider">
              <option value="" disabled>Select…</option>
              {PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>
          <textarea
            style={{ ...FIELD, minHeight: 120, resize: 'vertical' }}
            placeholder="Tell us about your project and requirements…"
            value={form.message}
            onChange={set('message')}
            aria-label="Message"
          />
          <div className="flex items-center gap-4">
            <button type="submit" className="pt-btn-primary" disabled={state === 'sending'} style={{ minWidth: 110 }}>
              {state === 'sending' ? 'Sending…' : state === 'sent' ? '✓ Sent' : 'Send'}
            </button>
            {state === 'sent' && <span className="text-[12.5px]" style={{ color: 'var(--pt-400)' }}>We&apos;ll get back within a day.</span>}
            {state === 'error' && <span className="text-[12.5px]" style={{ color: 'var(--pt-400)' }}>Something failed — email hello@platinum.dev instead.</span>}
          </div>
          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--pt-500)' }}>
            By submitting, you agree to our <a href="/terms" style={{ color: 'var(--pt-400)', textDecoration: 'underline' }}>Terms of Service</a> and{' '}
            <a href="/privacy" style={{ color: 'var(--pt-400)', textDecoration: 'underline' }}>Privacy Policy</a>.
          </p>
        </form>
      </main>
    </div>
  );
}
