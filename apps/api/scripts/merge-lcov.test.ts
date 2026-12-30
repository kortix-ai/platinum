// scripts/merge-lcov.ts (repo root): the PR coverage comment merges one lcov
// part per test job. A part that is missing must fail the merge and say so in
// the comment, never publish a percentage over the parts that happened to arrive.
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const script = join(import.meta.dir, '../../../scripts/merge-lcov.ts');
const dir = mkdtempSync(join(tmpdir(), 'merge-lcov-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const part = (name: string, body: string) => {
  const p = join(dir, name);
  writeFileSync(p, body);
  return p;
};
const unit = part('api-unit.info', 'TN:\nSF:src/a.ts\nDA:1,1\nDA:2,0\nend_of_record\n');
const int1 = part('api-int-1.info', 'TN:\nSF:src/a.ts\nDA:2,3\nend_of_record\nSF:src/b.ts\nDA:1,0\nend_of_record\n');

let n = 0;
function merge(inputs: string[], flags: string[] = ['--parts']) {
  const id = ++n;
  const out = join(dir, `merged-${id}.info`);
  const summary = join(dir, `summary-${id}.md`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'MIN_COVERAGE'));
  const r = Bun.spawnSync(['bun', script, '--out', out, '--summary', summary, ...flags, ...inputs], { env });
  return {
    code: r.exitCode,
    err: r.stderr.toString(),
    summary: existsSync(summary) ? readFileSync(summary, 'utf8') : null,
    merged: existsSync(out) ? readFileSync(out, 'utf8') : null,
  };
}

test('every part present: the merged percentage', () => {
  const r = merge([unit, int1]);
  expect(r.code).toBe(0);
  expect(r.summary).toContain('## apps/api coverage: 66.7%'); // a.ts 1,2 hit; b.ts 1 not
  expect(r.merged).toContain('SF:src/a.ts\nDA:1,1\nDA:2,3\n');
});

test('a missing part fails the merge, and the comment says incomplete instead of a percentage', () => {
  const missing = join(dir, 'api-int-2.info');
  const r = merge([unit, int1, missing]);
  expect(r.code).toBe(1);
  expect(r.err).toContain('api-int-2.info');
  expect(r.summary).not.toBeNull(); // the sticky comment is replaced, not left showing an older run
  expect(r.summary).toContain('<!-- pt-ci-coverage -->');
  expect(r.summary).toContain('incomplete');
  expect(r.summary).toContain('api-int-2.info');
  expect(r.summary).not.toMatch(/\d+\.\d%/);
  expect(r.merged).toBeNull();
});

test('with --parts, a part with no coverage record counts as missing', () => {
  const empty = part('api-int-2-empty.info', '');
  const r = merge([unit, empty]);
  expect(r.code).toBe(1);
  expect(r.summary).toContain('incomplete');
  // Without --parts (one report per test file, nightly), a file that covered
  // nothing is an ordinary input.
  expect(merge([unit, empty], []).code).toBe(0);
});

test('a missing input fails even without --parts', () => {
  expect(merge([unit, join(dir, 'nope.info')], []).code).toBe(1);
});

test("tests.yml names one coverage part per api-unit and api-int shard, and the shard counts match TEST_SHARD's", () => {
  const yml = readFileSync(join(import.meta.dir, '../../../.github/workflows/tests.yml'), 'utf8');
  const partsOf = (name: string) => {
    const job = yml.slice(yml.indexOf(`\n  ${name}:`) + 1).split(/\n(?=  [\w-]+:\n)/)[0]!;
    const shards = job.match(/^\s+shard: \[([^\]]*)\]/m)![1].split(',').map((s) => s.trim());
    expect(job).toContain(`TEST_SHARD="\${{ matrix.shard }}/${shards.length}"`);
    return shards.map((s) => `${name}-${s}.info`);
  };
  const parts = [...yml.matchAll(/"\$RUNNER_TEMP\/parts\/(api-[\w-]+\.info)"/g)].map((m) => m[1]);
  expect(parts).toEqual([...partsOf('api-unit'), ...partsOf('api-int')]);
});

// The sticky comment step itself (tests.yml), run with a stub GitHub client.
async function postComment(summaryPath: string, existing: { id: number; body: string }[]) {
  const yml = Bun.YAML.parse(readFileSync(join(import.meta.dir, '../../../.github/workflows/tests.yml'), 'utf8')) as {
    jobs: Record<string, { steps?: { name?: string; with?: { script?: string } }[] }>;
  };
  const step = Object.values(yml.jobs)
    .flatMap((j) => j.steps ?? [])
    .find((s) => s.name === 'sticky PR coverage comment');
  const calls: { op: string; body: string }[] = [];
  const github = {
    paginate: async () => existing,
    rest: {
      issues: {
        listComments: () => {},
        updateComment: async (a: { body: string }) => void calls.push({ op: 'update', body: a.body }),
        createComment: async (a: { body: string }) => void calls.push({ op: 'create', body: a.body }),
      },
    },
  };
  const core = { warning: () => {} };
  const context = { repo: { owner: 'o', repo: 'r' }, issue: { number: 1 } };
  const prev = process.env.SUMMARY_PATH;
  process.env.SUMMARY_PATH = summaryPath;
  try {
    const run = new Function('require', 'github', 'core', 'context', `return (async () => {\n${step!.with!.script}\n})()`);
    await run(require, github, core, context);
  } finally {
    if (prev === undefined) delete process.env.SUMMARY_PATH;
    else process.env.SUMMARY_PATH = prev;
  }
  return calls;
}

test('with no summary at all, the sticky comment is replaced with "incomplete", not left at an old percentage', async () => {
  const old = [{ id: 7, body: '<!-- pt-ci-coverage -->\n## apps/api coverage: 67.3%\n' }];
  const calls = await postComment(join(dir, 'no-such-summary.md'), old);
  expect(calls.length).toBe(1);
  expect(calls[0].op).toBe('update');
  expect(calls[0].body).toContain('<!-- pt-ci-coverage -->');
  expect(calls[0].body).toContain('incomplete');
  expect(calls[0].body).not.toMatch(/\d+\.\d%/);
  // A summary that exists is posted as written.
  const s = part('summary-ok.md', '<!-- pt-ci-coverage -->\n## apps/api coverage: 70.0%\n');
  expect((await postComment(s, old))[0].body).toContain('70.0%');
});
