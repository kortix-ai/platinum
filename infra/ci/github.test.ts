import { expect, test } from 'bun:test';
import { GitHub } from './github';

test('PR admission sees later pages instead of treating those PRs as closed', async () => {
  const gh = new GitHub('fixture/repo', 'fixture');
  const paths: string[] = [];
  gh.api = async <T>(_method: string, path: string): Promise<T> => {
    paths.push(path);
    const first = path.endsWith('page=1');
    return (first ? Array.from({ length: 100 }, (_, i) => ({ number: i + 1 })) : [{ number: 101 }]) as T;
  };
  const pulls = await gh.openPulls();
  expect(pulls).toHaveLength(101);
  expect(pulls.at(-1)?.number).toBe(101);
  expect(paths).toHaveLength(2);
});
