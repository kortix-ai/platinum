// Email-verification flow: the sender wired into better-auth, the template it
// renders, and the round-trip contract the dashboard has to hold up its end of.
//
// Three things are pinned here, in rising order of "this will silently break":
//
//  1. The sender is best-effort. POST /api/auth/send-verification-email awaits
//     it with no guard (sendVerificationEmailFn in
//     node_modules/better-auth/dist/api/routes/email-verification.mjs), so any
//     throw becomes a 500 on a request the user did not ask to fail.
//
//  2. The config that must NOT drift: requireEmailVerification stays false
//     (verification is a tier-ladder signal, never a sign-in gate) and
//     autoSignInAfterVerification stays false (true turns the mail into a
//     password-less sign-in for whoever can read the mailbox).
//
//  3. The callbackURL contract, asserted against the INSTALLED better-auth
//     source rather than from memory. better-auth redirects with the
//     callbackURL VERBATIM in the Location header, and (since 1.7.2) its
//     relative-path check accepts a `#` fragment. Both facts decide what the
//     dashboard is allowed to send, so a library upgrade that changes either
//     one reds this file instead of quietly breaking the round trip.

import { test, expect, mock, describe, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';

// No Postgres: building the auth instance must not touch a database.
mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    execute: async () => [],
  },
  sql: {},
  url: '',
}));

// The tier engine is afterEmailVerification's business, not this file's.
mock.module('./tierUpgrade', () => ({
  maybeEvaluateOrg: async () => undefined,
  grantEmailMilestone: async () => undefined,
}));

// Programmable email client. Nothing here ever reaches Mailtrap.
// appBaseUrl is a non-default origin on purpose: it proves the emailed link is
// re-pointed at the APP, and would not prove it if it matched the API host.
type Sent = { to: string; subject: string; html: string; text?: string; category?: string };
const sends: Sent[] = [];
let sendResult: any = { sent: true, status: 200 };
let sendThrows: Error | null = null;
mock.module('./email/client', () => ({
  sendEmail: async (a: Sent) => { sends.push(a); if (sendThrows) throw sendThrows; return sendResult; },
  emailEnabled: () => true,
  emailFrom: () => ({ email: 'noreply@platinum.dev', name: 'Platinum' }),
  appBaseUrl: () => 'http://localhost:3001',
}));

process.env.PT_AUTH_TRUSTED_ORIGINS = 'https://platinum.dev,https://api.platinum.dev,https://*.platinum.dev';
const { auth, pinCallbackToAppOrigin } = await import('./auth/index');
const { renderVerifyEmail } = await import('./email/templates/verify');

const ev = (auth.options as any).emailVerification;
const send = (user: any, url: string) => ev.sendVerificationEmail({ user, url, token: 'tok' }, undefined);

const USER = { id: 'user_1', email: 'ada@example.com' };
const API_LINK = 'https://api.platinum.dev/api/auth/verify-email?token=aa.bb-cc_dd.ee&callbackURL=';

// Collect console.warn while fn runs, so the "never throws" cases can also
// prove they left a trace instead of swallowing the failure silently.
async function capturingWarn(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  try { await fn(); } finally { console.warn = original; }
  return lines;
}

beforeEach(() => {
  sends.length = 0;
  sendResult = { sent: true, status: 200 };
  sendThrows = null;
});

describe('renderVerifyEmail', () => {
  const p = { verifyUrl: 'https://api.platinum.dev/api/auth/verify-email?token=t&callbackURL=x', recipientEmail: 'ada@example.com', expiresInHours: 24 };

  test('the verification URL lands in both the html and the text part', () => {
    const { html, text } = renderVerifyEmail(p);
    // Mail clients strip buttons, so the URL has to appear twice in the html:
    // once as the CTA href and once as pasteable text.
    expect(html.split(p.verifyUrl.replace(/&/g, '&amp;')).length - 1).toBeGreaterThanOrEqual(2);
    expect(text).toContain(p.verifyUrl);
  });

  test('there is exactly one primary button, and it points at the URL', () => {
    const { html } = renderVerifyEmail(p);
    const buttons = html.match(/>Verify email</g) ?? [];
    expect(buttons.length).toBe(1);
    expect(html).toContain(`href="${p.verifyUrl.replace(/&/g, '&amp;')}"`);
  });

  test('states the link lifetime and the ignore-it line, in both parts', () => {
    const { html, text } = renderVerifyEmail(p);
    for (const part of [html, text]) {
      expect(part).toContain('24 hours');
      expect(part.toLowerCase()).toContain('you can ignore this email');
    }
    expect(renderVerifyEmail({ ...p, expiresInHours: 1 }).text).toContain('1 hour');
  });

  test('subject is set and names the action', () => {
    expect(renderVerifyEmail(p).subject.toLowerCase()).toContain('verify your email');
  });

  test('html-escapes everything it interpolates', () => {
    const { html } = renderVerifyEmail({
      verifyUrl: 'https://api.platinum.dev/x?a=1&b="><script>alert(1)</script>',
      recipientEmail: '"><img src=x onerror=alert(1)>@example.com',
      expiresInHours: 24,
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;');
  });

  test('no em-dashes in the copy', () => {
    const { subject, html, text } = renderVerifyEmail(p);
    for (const part of [subject, html, text]) expect(part).not.toContain('—');
  });
});

describe('emailVerification config', () => {
  test('the sender is wired up and the tier hook is still there', () => {
    expect(typeof ev?.sendVerificationEmail).toBe('function');
    expect(typeof ev?.afterEmailVerification).toBe('function');
  });

  test('the link lifetime is explicit (24h), not the library 1h default', () => {
    expect(ev.expiresIn).toBe(60 * 60 * 24);
  });

  test('autoSignInAfterVerification is false: the link must never mint a session', () => {
    expect(ev.autoSignInAfterVerification).toBe(false);
  });

  test('sendOnSignUp is true: the link goes out with the sign-up, not only from the Billing button', () => {
    expect(ev.sendOnSignUp).toBe(true);
  });

  test('requireEmailVerification stays false: sign-in must not become gated', () => {
    expect((auth.options as any).emailAndPassword.requireEmailVerification).toBe(false);
  });
});

describe('sendVerificationEmail', () => {
  test('sends the rendered mail to the user, tagged email-verify', async () => {
    await send(USER, `${API_LINK}${encodeURIComponent('https://platinum.dev/dashboard?verified=1')}`);
    expect(sends.length).toBe(1);
    expect(sends[0].to).toBe(USER.email);
    expect(sends[0].category).toBe('email-verify');
    expect(sends[0].subject).toBe(renderVerifyEmail({ verifyUrl: 'x', recipientEmail: USER.email, expiresInHours: 24 }).subject);
    expect(sends[0].html).toContain('Verify email');
    expect(sends[0].text).toBeTruthy();
  });

  test('no-ops gracefully when email is unconfigured', async () => {
    sendResult = { sent: false, skipped: true };
    // sendEmail already logs its own "MAILTRAP_API_TOKEN unset" line; the
    // sender must not throw and must not double-log the same fact.
    const warns = await capturingWarn(() => send(USER, `${API_LINK}%2Fdashboard`));
    expect(sends.length).toBe(1);
    expect(warns.filter((l) => l.includes('[bauth]')).length).toBe(0);
  });

  test('never throws when sendEmail rejects, and says so', async () => {
    sendThrows = new Error('mailtrap exploded');
    const warns = await capturingWarn(() => send(USER, `${API_LINK}%2Fdashboard`));
    expect(warns.join('\n')).toContain('[bauth] verification email render/send failed for user_1');
    expect(warns.join('\n')).toContain('mailtrap exploded');
  });

  test('never throws when a configured send comes back not-sent, and says so', async () => {
    sendResult = { sent: false, status: 422, error: 'rejected recipient' };
    const warns = await capturingWarn(() => send(USER, `${API_LINK}%2Fdashboard`));
    expect(warns.join('\n')).toContain('[bauth] verification email not sent to ada@example.com');
  });

  test('never throws when rendering itself blows up', async () => {
    // A throw before sendEmail is reached must be caught too, not just a
    // transport failure.
    const boom: any = { id: 'user_boom' };
    Object.defineProperty(boom, 'email', { get() { throw new Error('bad user row'); } });
    const warns = await capturingWarn(() => send(boom, `${API_LINK}%2Fdashboard`));
    expect(sends.length).toBe(0);
    expect(warns.join('\n')).toContain('[bauth] verification email render/send failed for user_boom');
  });

  test('the emailed link carries an APP-origin callback, not a bare path', async () => {
    await send(USER, `${API_LINK}${encodeURIComponent('/dashboard?verified=1')}`);
    const cb = new URL(sends[0].text!.split('\n').find((l) => l.startsWith('https://api.'))!)
      .searchParams.get('callbackURL');
    expect(cb).toBe('http://localhost:3001/dashboard?verified=1');
  });
});

describe('pinCallbackToAppOrigin', () => {
  const cbOf = (u: string) => new URL(pinCallbackToAppOrigin(u)).searchParams.get('callbackURL');

  test('a relative callbackURL is re-homed on the app origin', () => {
    expect(cbOf(`${API_LINK}${encodeURIComponent('/dashboard?verified=1')}`))
      .toBe('http://localhost:3001/dashboard?verified=1');
  });

  test('the token survives the rewrite byte for byte', () => {
    const out = new URL(pinCallbackToAppOrigin(`${API_LINK}${encodeURIComponent('/dashboard')}`));
    expect(out.searchParams.get('token')).toBe('aa.bb-cc_dd.ee');
    expect(out.origin + out.pathname).toBe('https://api.platinum.dev/api/auth/verify-email');
  });

  test('an absolute callbackURL is left exactly as it was', () => {
    const abs = 'https://platinum.dev/dashboard?verified=1#billing';
    expect(cbOf(`${API_LINK}${encodeURIComponent(abs)}`)).toBe(abs);
  });

  test('protocol-relative paths are never turned into absolute URLs', () => {
    for (const evil of ['//evil.com/x', '/\\evil.com/x']) {
      expect(cbOf(`${API_LINK}${encodeURIComponent(evil)}`)).toBe(evil);
    }
  });

  test('a link with no callbackURL, or no link at all, is returned untouched', () => {
    const bare = 'https://api.platinum.dev/api/auth/verify-email?token=t';
    expect(pinCallbackToAppOrigin(bare)).toBe(bare);
    expect(pinCallbackToAppOrigin('not a url at all')).toBe('not a url at all');
  });
});

describe('the installed better-auth still behaves the way this flow assumes', () => {
  const dist = (p: string) => readFileSync(new URL(`../node_modules/${p}`, import.meta.url), 'utf8');
  const EV_SRC = dist('better-auth/dist/api/routes/email-verification.mjs');

  test('the emailed link is baseURL + /verify-email?token=…&callbackURL=…', () => {
    expect(EV_SRC).toContain('/verify-email?token=${token}&callbackURL=${callbackURL}');
    expect(EV_SRC).toContain('encodeURIComponent(ctx.body.callbackURL)');
  });

  test('GET /verify-email validates the callbackURL against trustedOrigins', () => {
    expect(EV_SRC).toContain('use: [originCheck((ctx) => ctx.query.callbackURL)]');
  });

  test('the failure leg appends error=<CODE> to the callbackURL', () => {
    // This is the exact param the dashboard reads on the return leg. Since
    // 1.7 the param is added to the URL's query (appendQueryParams), so it
    // lands before a fragment rather than inside it.
    expect(EV_SRC).toContain('const params = new URLSearchParams({ error: error.code });');
    expect(EV_SRC).toContain('const redirectURL = appendQueryParams(ctx.query.callbackURL, params);');
    expect(EV_SRC).toContain('throw ctx.redirect(redirectURL);');
    expect(EV_SRC).toContain('redirectOnError(BASE_ERROR_CODES.TOKEN_EXPIRED)');
    expect(EV_SRC).toContain('redirectOnError(BASE_ERROR_CODES.INVALID_TOKEN)');
  });

  test('afterEmailVerification runs, and only for a not-yet-verified user', () => {
    // Replaying the same link must not re-fire the milestone credit: the
    // already-verified short-circuit has to come FIRST.
    // lastIndexOf, not indexOf: the change-email branch earlier in the file
    // calls the same hook. The one that matters is the plain-verification tail.
    const shortCircuit = EV_SRC.indexOf('if (user.user.emailVerified) {');
    const hook = EV_SRC.lastIndexOf('emailVerification.afterEmailVerification(updatedUser');
    expect(shortCircuit).toBeGreaterThan(-1);
    expect(hook).toBeGreaterThan(shortCircuit);
  });

  test('SUCCESS adds nothing to the callbackURL, on either success path', () => {
    // The dashboard's return-leg handling depends on this exactly: the only
    // signal better-auth ever adds is `error=`, so "no error param" IS success
    // and the frontend's own `verified=1` is the only positive marker there is.
    //
    // Two success paths reach a redirect in the plain-verification tail: the
    // already-verified short-circuit, and the fresh verification below it. Both
    // must pass the callbackURL through untouched. Appending would show up as a
    // `${ctx.query.callbackURL}` template, which only redirectOnError uses and
    // which lives ABOVE this tail.
    const tail = EV_SRC.slice(EV_SRC.indexOf('if (user.user.emailVerified) {'));
    expect(tail.split('throw ctx.redirect(ctx.query.callbackURL);').length - 1).toBe(2);
    expect(tail).not.toContain('${ctx.query.callbackURL}');
    expect(tail).not.toContain('error=');
  });

  test('an ALREADY-verified user on a valid link gets the same plain success redirect', () => {
    // Same redirect, and afterEmailVerification does NOT re-fire, so a replayed
    // link cannot re-grant the milestone credit.
    const tail = EV_SRC.slice(EV_SRC.indexOf('if (user.user.emailVerified) {'));
    const shortCircuitRedirect = tail.indexOf('throw ctx.redirect(ctx.query.callbackURL);');
    const hook = tail.indexOf('afterEmailVerification(updatedUser');
    expect(shortCircuitRedirect).toBeGreaterThan(-1);
    expect(hook).toBeGreaterThan(shortCircuitRedirect);
  });

  test('with autoSignInAfterVerification off, no session is ever minted here', () => {
    // The whole setSessionCookie block sits behind the flag we set to false.
    const tail = EV_SRC.slice(EV_SRC.indexOf('if (user.user.emailVerified) {'));
    const flag = tail.indexOf('options.emailVerification?.autoSignInAfterVerification');
    const cookie = tail.indexOf('setSessionCookie');
    expect(flag).toBeGreaterThan(-1);
    expect(cookie).toBeGreaterThan(flag);
  });

  test('the success redirect uses the callbackURL verbatim, with no origin resolution', () => {
    expect(EV_SRC).toContain('throw ctx.redirect(ctx.query.callbackURL)');
    // …and redirect() is a literal Location header set, so a relative value is
    // resolved by the BROWSER against the API origin. This is the whole reason
    // pinCallbackToAppOrigin exists.
    expect(dist('better-call/dist/context.mjs')).toContain('headers.set("location", url)');
  });
});

describe('what the dashboard is allowed to send as callbackURL', () => {
  let matches: (url: string, pattern: string, s?: any) => boolean;
  // trustedOrigins is a per-request function since M4 (auth/sandboxOrigins.ts:
  // a request FROM a sandbox preview loses the wildcards). These cases are the
  // dashboard's own requests, so evaluate it for one.
  const origins = () => {
    const t = (auth.options as any).trustedOrigins;
    const fromDashboard = new Request('https://api.platinum.dev/api/auth/send-verification-email', {
      method: 'POST', headers: { origin: 'https://platinum.dev' },
    });
    return (typeof t === 'function' ? t(fromDashboard) : t) as string[];
  };
  const trusted = (url: string) => origins().some((o) => matches(url, o, { allowRelativePaths: true }));

  test('load the installed matcher', async () => {
    matches = (await import(new URL('../node_modules/better-auth/dist/auth/trusted-origins.mjs', import.meta.url).href)).matchesOriginPattern;
    expect(typeof matches).toBe('function');
  });

  test('a relative path may carry a # fragment, a protocol-relative one may not', () => {
    // better-auth 1.7.2 accepts standard path, query and fragment syntax on a
    // relative callbackURL; the open-redirect guard still refuses `//host`.
    expect(trusted('/dashboard?verified=1#billing')).toBe(true);
    expect(trusted('/dashboard?verified=1')).toBe(true);
    expect(trusted('//evil.example/dashboard')).toBe(false);
  });

  test('the absolute app-origin form is accepted, foreign origins are not', () => {
    expect(trusted('https://platinum.dev/dashboard?verified=1')).toBe(true);
    expect(trusted('https://platinum.dev/dashboard?verified=1#billing')).toBe(true);
    expect(trusted('https://evil.example/dashboard')).toBe(false);
  });

  test('a dev dashboard on a non-default port needs PT_AUTH_TRUSTED_ORIGINS', () => {
    // 3000 and 5173 are hardcoded; anything else has to be added by env, or
    // both the POST origin check and the GET callbackURL check 403.
    expect(trusted('http://localhost:3000/dashboard?verified=1')).toBe(true);
    expect(trusted('http://localhost:3001/dashboard?verified=1')).toBe(false);
  });
});
