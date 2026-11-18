// The package READMEs are the first page a user reads on npm and PyPI, and neither can follow a relative link to a
// file outside the package. npm rewrites `./examples/…` to github.com/kortix-ai/platinum/blob/HEAD/…, a private
// repository, so the link 404s for everyone outside the org; PyPI leaves it relative to pypi.org, which 404s too.
// On 2026-11-16 the published @platinum-dev/sdk 0.10.1 README linked three such files and platinum-sdk 0.7.1 one,
// and neither package ships an examples/ folder. Link the public docs instead.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PACKAGES = join(import.meta.dir, '..', '..');
const READMES = ['sdk-ts/README.md', 'sdk-py/README.md', 'cli/README.md'];

test('the published READMEs link only absolute URLs or in-page anchors', () => {
  const hits: string[] = [];
  for (const rel of READMES) {
    const text = readFileSync(join(PACKAGES, rel), 'utf8');
    for (const m of text.matchAll(/\]\(([^)\s]+)/g)) {
      const target = m[1];
      if (!/^(https?:|mailto:|#)/.test(target)) hits.push(`${rel}:${text.slice(0, m.index).split('\n').length}: ${target}`);
    }
  }
  expect(hits).toEqual([]);
});

test('no README tells an installed-package user to run a script the package does not ship', () => {
  const hits = READMES.flatMap((rel) => {
    const text = readFileSync(join(PACKAGES, rel), 'utf8');
    return [...text.matchAll(/^.*\b(?:bun|python|node|npx tsx)\s+(?:packages\/[\w-]+\/)?examples\/\S+.*$/gm)].map((m) => `${rel}: ${m[0].trim()}`);
  });
  expect(hits).toEqual([]);
});
