// Public contact/inquiry endpoint — POST /v1/contact.
//
// Backs the marketing /contact page: no auth (visitors aren't signed in), so
// it is strictly rate-limited per client IP via the house token bucket and
// hard-capped on field lengths. Delivery rides the existing Mailtrap client
// (email/client.ts): best-effort, never throws — an unconfigured deploy logs
// and returns ok:true anyway so the form UX doesn't leak infra state.
// Inquiries go to CONTACT_INBOX (default hello@platinum.dev).

import { Hono } from 'hono';
import { sendEmail } from '../email/client';
import { rateAllow, clientIpFromHeaders } from '../rateLimit';
import { brakeShed, spreadRetryAfterSeconds } from '../sheddingBrake';

const MAX = { name: 200, company: 200, email: 320, provider: 100, message: 4000 } as const;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const contactRoute = new Hono();

contactRoute.post('/', async (c) => {
  const ip = clientIpFromHeaders(c.req.raw.headers);
  // 3 burst, ~1 per 20s sustained — humans filling a form, not scripts.
  if (!rateAllow(`contact:${ip}`, 0.05, 3)) {
    // Braked. Unauthenticated, in-memory, and answered without touching the
    // database or the mailer, so it is the cheapest refusal on the public
    // surface — exactly the shape that lets a flood set its own arrival rate.
    // See sheddingBrake.ts.
    await brakeShed('ratelimit');
    c.header('Retry-After', String(spreadRetryAfterSeconds(20)));
    return c.json({ error: { code: 'rate_limited', message: 'Too many inquiries — try again shortly.' } }, 429);
  }

  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: { code: 'invalid_json', message: 'Body must be JSON.' } }, 400);
  }

  const field = (k: keyof typeof MAX): string => String(body[k] ?? '').trim().slice(0, MAX[k]);
  const name = field('name');
  const company = field('company');
  const email = field('email');
  const provider = field('provider');
  const message = field('message');

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json({ error: { code: 'invalid_email', message: 'A valid email is required.' } }, 400);
  }
  if (!message && !name) {
    return c.json({ error: { code: 'empty', message: 'Tell us at least who you are or what you need.' } }, 400);
  }

  const to = process.env.CONTACT_INBOX || 'hello@platinum.dev';
  const lines = [
    `Name:     ${name || '—'}`,
    `Company:  ${company || '—'}`,
    `Email:    ${email}`,
    `Current sandbox provider: ${provider || '—'}`,
    '',
    message || '(no message)',
  ];
  await sendEmail({
    to,
    subject: `[platinum contact] ${name || email}${company ? ` — ${company}` : ''}`,
    text: lines.join('\n'),
    html: `<pre style="font-family:ui-monospace,Menlo,monospace;font-size:13px">${esc(lines.join('\n'))}</pre>`,
    category: 'contact',
  });

  return c.json({ ok: true });
});
