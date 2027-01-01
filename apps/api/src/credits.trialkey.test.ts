// The trial counts mailboxes, not spellings of an address. See trialEmailKey.
import { test, expect } from 'bun:test';
import { trialEmailKey } from './credits';

test('case, +tags and Gmail dots are one mailbox', () => {
  const k = trialEmailKey('jane.doe@gmail.com');
  for (const same of ['Jane.Doe@Gmail.com', 'janedoe@gmail.com', 'j.a.n.e.d.o.e+trial2@gmail.com', 'janedoe@googlemail.com', '  janedoe@gmail.com ']) {
    expect(trialEmailKey(same), same).toBe(k);
  }
});

test('dots count everywhere except Gmail, and domains stay apart', () => {
  expect(trialEmailKey('jane.doe@example.com')).not.toBe(trialEmailKey('janedoe@example.com'));
  expect(trialEmailKey('jane+x@example.com')).toBe(trialEmailKey('jane@example.com'));
  expect(trialEmailKey('jane@example.com')).not.toBe(trialEmailKey('jane@example.org'));
});

test('the key never carries the address itself', () => {
  const k = trialEmailKey('secret.person@example.com');
  expect(k).toMatch(/^trial-email:[0-9a-f]{64}$/);
  expect(k).not.toContain('secret');
});
