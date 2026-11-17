// better-auth's log lines, as configured in auth/index.ts (auth/logger.ts).
//
// The origin check logs `Invalid callbackURL: <url>` with the caller's URL, up to
// the 1 MiB /api/auth body cap, before any session exists. With the default
// logger a body-parsed newline in that URL wrote a second, forged line into the
// journal, and every such request wrote up to 1 MiB.

import { afterEach, describe, expect, mock, test } from 'bun:test';

mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
    insert: () => { throw new Error('insert reached (stub)'); },
    execute: async () => [],
  },
  sql: {},
  url: '',
}));

const { auth } = await import('./auth/index');
const { AUTH_LOG_MAX_CHARS, authLogText } = await import('./auth/logger');

const FORGED = '\n2026-11-15T00:00:00.000Z ERROR [Better Auth]: forged \u001b[31mred';
const lines: string[] = [];
const orig = { error: console.error, warn: console.warn, log: console.log, info: console.info };
function capture() {
  lines.length = 0;
  for (const k of ['error', 'warn', 'log', 'info'] as const) {
    (console as any)[k] = (...a: unknown[]) => { lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  }
}
afterEach(() => Object.assign(console, orig));

describe('through the logger better-auth was configured with', () => {
  test('an attacker URL becomes one clipped line with no control characters', async () => {
    const ctx = await (auth as any).$context;
    capture();
    ctx.logger.error(`Invalid callbackURL: https://evil.example/${FORGED}${'A'.repeat(1 << 20)}`);
    ctx.logger.info('If it\'s a valid URL, please add it\n', 'Current list of trustedOrigins: x');
    Object.assign(console, orig);
    expect(lines.length).toBe(1);                       // info is not published
    const [line] = lines;
    expect(line.startsWith('[bauth] ERROR Invalid callbackURL: https://evil.example/')).toBe(true);
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(line).toContain('�2026-11-15');         // the tampering stays visible
    expect(line.length).toBeLessThanOrEqual(AUTH_LOG_MAX_CHARS + 40);
  });

  test('extra arguments are dropped; an Error keeps its name and message', async () => {
    const ctx = await (auth as any).$context;
    capture();
    ctx.logger.error('Blocked cross-site navigation login attempt', { origin: `https://x/${FORGED}`, big: 'B'.repeat(1 << 16) });
    ctx.logger.warn('Failed to run background task:', new TypeError(`boom${FORGED}`));
    Object.assign(console, orig);
    expect(lines).toEqual([
      '[bauth] ERROR Blocked cross-site navigation login attempt',
      `[bauth] WARN Failed to run background task: TypeError: boom${FORGED.replace(/[\u0000-\u001f]/g, '�')}`,
    ]);
  });
});

test('authLogText: non-text messages are named, never dumped', () => {
  expect(authLogText({ secret: 'x' })).toBe('[non-text message]');
  expect(authLogText(500, [new Error('db down')])).toBe('500 Error: db down');
});
