// Transactional email. Matches the kortix house pattern (best-effort, no
// React/template dependencies, graceful skip when unconfigured).
//
// Providers form an ordered fallback chain: Resend first, then Mailtrap. Only
// the ones with a key set take part, and any failure (non-2xx, timeout,
// network error) falls through to the next. One vendor is a single point of
// failure: a suspended Mailtrap account otherwise takes every invite, verify
// and billing mail down with it, silently, since callers never throw.
//
// With no provider configured, sendEmail() is a logged no-op returning
// { sent:false, skipped:true } so local/dev and unconfigured deploys keep
// working and callers treat "not sent" as a normal, non-fatal outcome (e.g.
// invites still create their DB row and fall back to a copy link).
//
// Each request is bounded by a 10s AbortSignal timeout so a slow/hung provider
// can't stall the invite handler or pile up in-flight workers.

import { configuredPublicAppOrigin, HOSTED_APP_ORIGIN } from '../publicUrl';

const RESEND_SEND_URL = 'https://api.resend.com/emails';
const MAILTRAP_SEND_URL = 'https://send.api.mailtrap.io/api/send';

type Provider = {
  name: 'resend' | 'mailtrap';
  send: (args: SendArgs, from: { email: string; name: string }) => Promise<Response>;
};

// The configured chain, resolved per send so an env change needs no restart
// of anything that cached it.
function providers(): Provider[] {
  const chain: Provider[] = [];
  const resendKey = process.env.RESEND_API_KEY;
  if (resendKey) chain.push({
    name: 'resend',
    send: (args, from) => fetch(RESEND_SEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json', ...(args.idempotencyKey && { 'Idempotency-Key': args.idempotencyKey }) },
      body: JSON.stringify({
        from: from.name ? `${from.name} <${from.email}>` : from.email,
        to: [args.to],
        subject: args.subject,
        html: args.html,
        ...(args.text ? { text: args.text } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    }),
  });
  const mailtrapToken = process.env.MAILTRAP_API_TOKEN;
  if (mailtrapToken) chain.push({
    name: 'mailtrap',
    send: (args, from) => fetch(MAILTRAP_SEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${mailtrapToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [{ email: args.to }],
        subject: args.subject,
        html: args.html,
        ...(args.text ? { text: args.text } : {}),
        ...(args.category ? { category: args.category } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    }),
  });
  return chain;
}

// True when a provider is configured. Surfaced via GET /v1/auth/config so the
// dashboard knows whether to promise delivery or show a copy-link fallback.
export function emailEnabled(): boolean {
  return providers().length > 0;
}

// The From identity, shared by every provider. Its domain must be verified with
// each configured provider for delivery to actually succeed. EMAIL_FROM_* is
// the provider-neutral name; MAILTRAP_FROM_* is still read so existing deploys
// keep their sender with no env change.
function emailFrom(): { email: string; name: string } {
  return {
    email: process.env.EMAIL_FROM_EMAIL || process.env.MAILTRAP_FROM_EMAIL || 'noreply@platinum.dev',
    name: process.env.EMAIL_FROM_NAME || process.env.MAILTRAP_FROM_NAME || 'Platinum',
  };
}

// Base URL the dashboard is served from — used to build links inside emails
// (the invite accept URL). Prefers the existing PT_PUBLIC_APP_ORIGIN so the link
// matches wherever the app actually runs (incl. localhost in dev).
export function appBaseUrl(): string {
  return (configuredPublicAppOrigin() || process.env.APP_BASE_URL || HOSTED_APP_ORIGIN).replace(/\/+$/, '');
}

export type SendArgs = {
  to: string;
  subject: string;
  html: string;
  text?: string;
  category?: string;
  /**
   * Names this one mail to this one person: a provider that knows keys sends it once, however often it is asked within a day.
   * So a mail with a key goes to another provider only when this one clearly refused it (`unclear` is anything else).
   */
  idempotencyKey?: string;
  /** Ask this provider and no other: an earlier try of this mail was `unclear` with it, so it may have sent it, whatever it says now. */
  provider?: string;
};

export type SendResult = { sent: boolean; skipped?: boolean; status?: number; error?: string; provider?: string; unclear?: boolean };

/** The provider read the mail and will not send it. A timeout, an error of its own or a try still under way says nothing. */
const refused = (status: number) => status >= 400 && status < 500 && ![408, 409, 425].includes(status);

// Send one email. Never throws — returns { sent:false, ... } on any failure so
// callers can degrade gracefully instead of failing the surrounding request.
// On total failure the result describes the LAST provider tried.
export async function sendEmail(args: SendArgs): Promise<SendResult> {
  const all = providers(), chain = all.filter((p) => !args.provider || p.name === args.provider);
  if (all.length === 0) {
    console.warn(`[email] no provider configured (RESEND_API_KEY / MAILTRAP_API_TOKEN) — skipping "${args.subject}" to ${args.to}`);
    return { sent: false, skipped: true };
  }
  const from = emailFrom();
  let last: SendResult = { sent: false, error: 'send_failed', provider: args.provider };
  for (const p of chain) {
    try {
      const res = await p.send(args, from);
      if (res.ok) return { sent: true, status: res.status, provider: p.name };
      const body = await res.text().catch(() => '');
      // The key was used, by this mail as it read before (an app renamed since): it has gone out.
      if (args.idempotencyKey && res.status === 409 && body.includes('invalid_idempotent_request')) return { sent: true, status: res.status, provider: p.name };
      console.warn(`[email] ${p.name} ${res.status}: ${body}`);
      last = { sent: false, status: res.status, error: body || res.statusText || 'send_failed', provider: p.name };
      if (args.idempotencyKey && !refused(res.status)) return { ...last, unclear: true };
    } catch (e: any) {
      console.warn(`[email] ${p.name} send failed: ${e?.message ?? e}`);
      last = { sent: false, error: e?.message ?? 'send_failed', provider: p.name };
      if (args.idempotencyKey) return { ...last, unclear: true };
    }
  }
  return last;
}
