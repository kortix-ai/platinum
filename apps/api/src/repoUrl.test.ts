// Run: bun test src/repoUrl.test.ts
import { expect, test } from 'bun:test';
import { plainRepoUrl } from './repoUrl';

test('an ordinary clone address is left as it is', () => {
  for (const url of ['https://github.com/a/b', 'https://github.com/a/b.git', 'http://127.0.0.1:9/repo', 'https://h/a@b/c', 'https://h/x:y@z', 'https://h', 'HTTPS://H/a/']) expect(plainRepoUrl(url)).toBe(url);
});
test('a user, a password, a query and a fragment are left out, however they are written', () => {
  for (const url of [
    'https://bob:pw@h/a', 'https://tok@h/a', 'https://:pw@h/a', 'https://h/a?access_token=x', 'https://h/a?x=y', 'https://h/a#x', 'https://bob:pw@h/a?x=y#z',
    'https:///bob:pw@h/a', 'https://\\bob:pw@h/a', 'https://\t/bob:pw\n@h/a', 'https://bob:p@w@h/a',
  ]) expect(plainRepoUrl(url)).toBe('https://h/a');
  expect(plainRepoUrl('https://proxy.test/https://bob:pw@h/a')).toBe('https://proxy.test/https://h/a');
  expect(plainRepoUrl('https://bob:pw@[bad/a')).toBe('https://[bad/a');
});
