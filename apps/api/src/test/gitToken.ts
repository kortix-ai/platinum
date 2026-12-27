import { randomBytes } from 'node:crypto';

/** A made-up installation token of a GitHub App, as GitHub has minted them since October 2026: `ghs_<app id>_<JWT>`, some 520 characters. */
export function fakeInstallationToken(appId = '4242'): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `ghs_${appId}_${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iss: 'github.test', exp: 1_800_000_000, jti: randomBytes(28).toString('hex') })}.${randomBytes(256).toString('base64url')}`;
}
