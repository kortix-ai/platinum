'use client';

// The /contact inquiry form: POST /v1/contact (same-origin /v1 proxy → the house email). The sandbox-provider
// question feeds the migration pitch (we subsidize migration costs and take over existing contracts). Built from the
// components/ui fields (visible labels, help and error wiring), which take the site's tokens inside .pt-site.

import { fullName } from '@/lib/person-name';
import { Button, Field, Input, Select, Textarea, UiPortalProvider } from '@/components/ui';
import { useState } from 'react';

const PROVIDERS = ['No provider yet', 'E2B', 'Daytona', 'Modal', 'AWS', 'Vercel', 'Fly.io', 'Other'];
const PROVIDER_OPTIONS = PROVIDERS.map((p) => ({ value: p, label: p }));

export default function ContactForm() {
  // where the provider list mounts: inside the form, under the site's theme root
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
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
        <span className="pt-ct-sent-t"><span className="pt-ct-sq" aria-hidden />Sent</span>
        <span className="pt-ct-help">We&apos;ll reply within a day, from {'hello@platinum.dev'}.</span>
      </div>
    );
  }

  return (
    <UiPortalProvider container={layer}>
    <form onSubmit={submit} className="pt-ct-form">
      <div className="pt-ct-row">
        <Field label="First name">
          <Input autoComplete="given-name" placeholder="Ada" value={form.firstName} onChange={set('firstName')} />
        </Field>
        <Field label="Last name">
          <Input autoComplete="family-name" placeholder="Lovelace" value={form.lastName} onChange={set('lastName')} />
        </Field>
      </div>
      <Field label="Company" optional>
        <Input autoComplete="organization" placeholder="Acme Inc." value={form.company} onChange={set('company')} />
      </Field>
      <Field label="Work email">
        <Input type="email" required autoComplete="email" placeholder="name@company.com" value={form.email} onChange={set('email')} />
      </Field>
      <Field label="Sandbox provider today">
        <Select value={form.provider} placeholder="Select…" options={PROVIDER_OPTIONS}
          onValueChange={(v) => setForm((f) => ({ ...f, provider: v }))} />
      </Field>
      <Field label="What are you building?" optional>
        <Textarea rows={5} placeholder="Agents that run code, evals, previews…" value={form.message} onChange={set('message')} />
      </Field>
      <div className="pt-ct-send">
        <p className="pt-ct-legal">
          By sending, you agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.
        </p>
        <Button type="submit" variant="primary" loading={state === 'sending'}>{state === 'sending' ? 'Sending' : 'Get in touch'}</Button>
      </div>
      {state === 'error' && <span className="pt-ct-help" role="alert">That failed. Email hello@platinum.dev instead.</span>}
      <div ref={setLayer} className="pt-ct-layer" />
    </form>
    </UiPortalProvider>
  );
}
