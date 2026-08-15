import { createHash, randomBytes } from 'node:crypto';

export function newGithubInstallState(): string {
  return randomBytes(32).toString('base64url');
}

export function githubInstallStateHash(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}
