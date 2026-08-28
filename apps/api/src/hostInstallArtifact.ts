import { readFileSync } from 'node:fs';

const EXACT_GIT_VERSION = /^git:[0-9a-f]{12}(?:-dirty)?$/;

/** The release workflow promises exact commit-stamped host agents. */
export function hostAgentCarriesSourceVersion(path: string, sourceVersion: string): boolean {
  if (!EXACT_GIT_VERSION.test(sourceVersion)) return false;
  const text = readFileSync(path).toString('latin1');
  const versions: string[] = text.match(/(?<![A-Za-z0-9:_-])git:[0-9a-f]{12}(?:-dirty)?(?![A-Za-z0-9_-])/g) ?? [];
  const unique = [...new Set(versions)];
  return unique.length === 1 && unique[0] === sourceVersion;
}

export function installArtifactVersionError(input: {
  expected: string;
  response: string;
  archive: string;
  agentPath: string;
}): string | null {
  if (input.response !== input.expected) return 'response-version-mismatch';
  if (input.archive !== input.expected) return 'archive-version-mismatch';
  if (!hostAgentCarriesSourceVersion(input.agentPath, input.expected)) return 'agent-version-mismatch';
  return null;
}
