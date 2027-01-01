// The inviter's name and the org's name are tenant-chosen text in the SUBJECT
// of a mail from our domain; both are clipped to 80 characters at render, in
// the subject and the body alike, and carry no line break.

import { describe, expect, test } from 'bun:test';
import { clipName, INVITE_NAME_MAX, renderInviteEmail } from './invite';

const base = {
  role: 'member' as const,
  acceptUrl: 'https://platinum.dev/dashboard?invite=inv_1',
  recipientEmail: 'to@example.com',
  expiresAt: new Date('2026-11-22T00:00:00Z'),
};

describe('invite email names', () => {
  test('ordinary names render unchanged', () => {
    const { subject } = renderInviteEmail({ ...base, orgName: 'Kortix', inviterName: 'Allen' });
    expect(subject).toBe('Allen invited you to join Kortix on Platinum');
  });

  test('a long inviter or org name is clipped to 80 in subject, html and text', () => {
    const inviterName = 'Win a free iPhone now at evil.example '.repeat(10);
    const orgName = 'o'.repeat(500);
    const { subject, html, text } = renderInviteEmail({ ...base, orgName, inviterName });
    const inviter = clipName(inviterName);
    const org = clipName(orgName);
    expect([...inviter]).toHaveLength(INVITE_NAME_MAX);
    expect([...org]).toHaveLength(INVITE_NAME_MAX);
    expect(org.endsWith('…')).toBe(true);
    expect(subject).toBe(`${inviter} invited you to join ${org} on Platinum`);
    expect(subject.length).toBeLessThanOrEqual(2 * INVITE_NAME_MAX + 40);
    expect(html).not.toContain('o'.repeat(INVITE_NAME_MAX));
    expect(text).not.toContain(inviterName);
    expect(text.split('\n')[0]).toBe(`${inviter} invited you to join ${org} on Platinum.`);
  });

  test('exactly 80 is kept whole; a line break in a name never reaches the subject', () => {
    expect(clipName('n'.repeat(80))).toBe('n'.repeat(80));
    expect(clipName('n'.repeat(81))).toBe(`${'n'.repeat(79)}…`);
    const { subject } = renderInviteEmail({ ...base, orgName: 'Acme\r\nBcc: x@evil.example', inviterName: 'Eve\nMallory' });
    expect(subject).not.toMatch(/[\r\n]/);
    expect(subject).toBe('Eve Mallory invited you to join Acme Bcc: x@evil.example on Platinum');
  });

  test('clipping counts code points, so it never splits an emoji', () => {
    const clipped = clipName('😀'.repeat(100));
    expect([...clipped]).toHaveLength(INVITE_NAME_MAX);
    expect(clipped).toBe(`${'😀'.repeat(79)}…`);
  });
});

test('clipName drops control and invisible format characters (a bidi override in a subject), keeps emoji joins', () => {
  const { clipName } = require('./invite');
  expect(clipName('Acme‮ moc.evil‬ Corp')).toBe('Acme moc.evil Corp');
  expect(clipName('A\u0000B\u001b[31mC​D')).toBe('AB[31mCD');
  expect(clipName('team 👨‍👩‍👧')).toBe('team 👨‍👩‍👧');
  expect(clipName('line\r\nbreak')).toBe('line break');
});
