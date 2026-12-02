import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'crypto';
import { appJwt, normalizePem, privateKeyProblem } from './client';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

describe('runner App private key', () => {
  test('a PEM pasted into a single-line field (line breaks became spaces) still signs', () => {
    const flat = pem.trim().split('\n').join(' ');
    expect(privateKeyProblem(flat)).toBeNull();
    expect(appJwt('123', flat).split('.')).toHaveLength(3);
  });
  test('literal \\n escapes and a normal PEM still sign', () => {
    expect(appJwt('123', pem.replace(/\n/g, '\\n')).split('.')).toHaveLength(3);
    expect(normalizePem(pem)).toBe(pem);
  });
  test('a value that is no key is refused on save; empty means unset', () => {
    expect(privateKeyProblem('-----BEGIN RSA PRIVATE KEY----- nope -----END RSA PRIVATE KEY-----')).toContain('not a readable PEM private key');
    expect(privateKeyProblem('')).toBeNull();
  });
});
