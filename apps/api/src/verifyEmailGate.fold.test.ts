// The gates that SEND mail count a mailbox, not a spelling: +tags and gmail dots
// land in one inbox, so they share one bucket. Sign-in keeps the exact address.
import { test, expect, beforeEach } from 'bun:test';
process.env.PT_SHED_DELAY_MS = '0';
const { verifyEmailSendGate, PER_EMAIL, VERIFY_SEND_PATH, RESET_SEND_PATH, SIGN_IN_PATH, ATTEMPT_RATES } = await import('./verifyEmailGate');
beforeEach(() => { process.env.PT_SHED_DELAY_MS = '0'; });

const T0 = 1_950_000_000_000;
let ip = 1;
const send = (path: string, email: string) => {
  const req = new Request(`https://api.platinum.dev${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pt-peer-ip': `198.51.100.${(ip++ % 250) + 1}` },
    body: JSON.stringify({ email, callbackURL: '/x' }),
  });
  return verifyEmailSendGate(req, 'POST', new URL(req.url), false, T0);
};

test('verification mail: +tag and dot variants of one gmail inbox share its 3', async () => {
  const spellings = ['bombed.victim@gmail.com', 'bombedvictim+1@gmail.com', 'b.o.m.b.e.d.victim+zz@googlemail.com'];
  for (let i = 0; i < PER_EMAIL.burst; i++) expect(await send(VERIFY_SEND_PATH, spellings[i % spellings.length])).toBeNull();
  expect((await send(VERIFY_SEND_PATH, 'bombedvictim+999@gmail.com'))?.status).toBe(429);
});

test('reset mail folds the same way; another inbox is untouched', async () => {
  for (let i = 0; i < PER_EMAIL.burst; i++) expect(await send(RESET_SEND_PATH, `reset.me+${i}@gmail.com`)).toBeNull();
  expect((await send(RESET_SEND_PATH, 'resetme+x@gmail.com'))?.status).toBe(429);
  expect(await send(RESET_SEND_PATH, 'someone.else@gmail.com')).toBeNull();
});

test('sign-in attempts keep the exact address: +tag variants are their own buckets', async () => {
  for (let i = 0; i < ATTEMPT_RATES.signIn.email.burst; i++) expect(await send(SIGN_IN_PATH, 'login.me@gmail.com')).toBeNull();
  expect((await send(SIGN_IN_PATH, 'login.me@gmail.com'))?.status).toBe(429);
  expect(await send(SIGN_IN_PATH, 'loginme+1@gmail.com')).toBeNull();
});
