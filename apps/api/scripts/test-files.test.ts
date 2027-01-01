// scripts/test-files.sh: longest files start first, shards partition the list,
// and the printed output keeps input order. A stub `bun` on PATH stands in for
// `bun test`, recording which file each process ran.
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const script = join(import.meta.dir, 'test-files.sh');
const dir = mkdtempSync(join(tmpdir(), 'test-files-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const stub = join(dir, 'bun');
writeFileSync(stub, '#!/bin/bash\nf="${@: -1}"\necho "ran $f"\necho "$f" >> "$START_LOG"\n');
chmodSync(stub, 0o755);
const hints = join(dir, 'hints.txt');
writeFileSync(hints, '# comment\n50 c.test.ts\n40 d.test.ts\n1 a.test.ts\n2 b.test.ts\n9 e.test.ts\n');

// The suite itself runs under test-files.sh: none of its TEST_* settings may leak in.
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TEST_')));
let n = 0;
function run(files: string[], jobs: number, env: Record<string, string> = {}) {
  const id = ++n;
  const started = join(dir, `started-${id}`);
  writeFileSync(started, '');
  const r = Bun.spawnSync(['bash', script, join(dir, `logs-${id}`), String(jobs)], {
    stdin: new TextEncoder().encode(files.join('\n') + '\n'),
    env: { ...base, PATH: `${dir}:${process.env.PATH}`, START_LOG: started, TEST_DURATIONS: hints, ...env },
  });
  const out = r.stdout.toString();
  const printed = out.split('── full output, in file order ──')[1]?.match(/^ran (\S+)$/gm)?.map((l) => l.slice(4)) ?? [];
  return { code: r.exitCode, out, started: readFileSync(started, 'utf8').split('\n').filter(Boolean), printed };
}

const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'new.test.ts'];

test('files start longest first, unlisted files before all, and print in input order', () => {
  const r = run(files, 1);
  expect(r.code).toBe(0);
  expect(r.started).toEqual(['new.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'b.test.ts', 'a.test.ts']);
  expect(r.printed).toEqual(files);
});

test('without hints the input order is kept', () => {
  expect(run(['b.test.ts', 'a.test.ts'], 1, { TEST_DURATIONS: '' }).started).toEqual(['b.test.ts', 'a.test.ts']);
});

test('shards partition the list, balance it, and keep the serial files in shard 1', () => {
  const env = { TEST_SERIAL_FILES: 'a.test.ts', TEST_SHARD_SLOTS: '1' };
  const s1 = run(files, 1, { ...env, TEST_SHARD: '1/2' });
  const s2 = run(files, 1, { ...env, TEST_SHARD: '2/2' });
  expect(s1.code).toBe(0);
  expect(s2.code).toBe(0);
  expect([...s1.started, ...s2.started].sort()).toEqual([...files].sort());
  // Dealt in start order to the least loaded slot: new (5 s) to 1, c (50) to 2,
  // d (40) and e (9) to 1, b (2) to 2.
  expect(s1.started).toEqual(['new.test.ts', 'd.test.ts', 'e.test.ts', 'a.test.ts']); // serial last
  expect(s2.started).toEqual(['c.test.ts', 'b.test.ts']);
});

test('a shard dealt nothing passes; a bad shard spec fails', () => {
  const empty = run(['c.test.ts'], 1, { TEST_SHARD: '2/2' });
  expect(empty.code).toBe(0);
  expect(empty.started).toEqual([]);
  expect(run(['c.test.ts'], 1, { TEST_SHARD: '3/2' }).code).toBe(1);
  // '2' alone once read as 2/2 and ran half the list without a word.
  expect(run(['c.test.ts'], 1, { TEST_SHARD: '2' }).code).toBe(1);
  expect(run(['c.test.ts'], 1, { TEST_SHARD: '1/2', TEST_SHARD_SLOTS: '0' }).code).toBe(1);
});

test('the deal does not depend on the job count: shards on unequal runners still partition', () => {
  const many = Array.from({ length: 40 }, (_, i) => `f${String(i).padStart(2, '0')}.test.ts`);
  const s1 = run(many, 2, { TEST_DURATIONS: '', TEST_SHARD: '1/2' });
  const s2 = run(many, 4, { TEST_DURATIONS: '', TEST_SHARD: '2/2' });
  expect([...s1.started, ...s2.started].sort()).toEqual(many);
  const id = (o: string) => o.match(/deal (\S+)\)/)?.[1];
  expect(id(s1.out)).toBeTruthy();
  expect(id(s1.out)).toBe(id(s2.out));
});

// A planner whose pipeline breaks must not read as an empty shard. A `sort`
// first on PATH that fails (an I/O error, say) or drops lines stands in for it.
function brokenSort(name: string, body: string) {
  const d = join(dir, `sort-${name}`);
  mkdirSync(d);
  writeFileSync(join(d, 'sort'), `#!/bin/bash\n${body}\n`);
  chmodSync(join(d, 'sort'), 0o755);
  return `${d}:${dir}:${process.env.PATH}`;
}

test('a failed assignment fails every shard instead of passing it as dealt nothing', () => {
  const PATH = brokenSort('fail', 'cat > /dev/null; echo "sort: write failed: standard output: Input/output error" >&2; exit 2');
  for (const shard of ['1/2', '2/2']) {
    const r = run(files, 1, { PATH, TEST_SHARD: shard, TEST_SHARD_SLOTS: '1' });
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain('no files dealt to it');
    expect(r.started).toEqual([]);
  }
});

test('an assignment that loses files fails, even when every command exits 0', () => {
  // Passes on only the first line: a short read the exit status alone misses.
  const PATH = brokenSort('short', 'head -n1; cat > /dev/null');
  for (const shard of ['1/2', '2/2']) {
    const r = run(files, 1, { PATH, TEST_SHARD: shard, TEST_SHARD_SLOTS: '1' });
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain('no files dealt to it');
    expect(r.started).toEqual([]);
  }
});

test('without shards, a failed ordering fails the run instead of running nothing and passing', () => {
  const r = run(files, 1, { PATH: brokenSort('unsharded', 'cat > /dev/null; exit 2') });
  expect(r.code).not.toBe(0);
  expect(r.started).toEqual([]);
});

test('a file that never ran is a failure, not a pass', () => {
  // An xargs that exits 0 without starting anything.
  const d = join(dir, 'xargs-noop');
  mkdirSync(d);
  writeFileSync(join(d, 'xargs'), '#!/bin/bash\ncat > /dev/null\n');
  chmodSync(join(d, 'xargs'), 0o755);
  const r = run(['a.test.ts', 'b.test.ts'], 1, { PATH: `${d}:${dir}:${process.env.PATH}` });
  expect(r.code).toBe(1);
  expect(r.out).toContain('FAIL a.test.ts: never ran');
  expect(r.out).toContain('2 failed');
});

test('a shard is empty only when the whole deal leaves it nothing', () => {
  // One file over two shards: shard 2 is legitimately empty, and says the deal.
  const r = run(['c.test.ts'], 1, { TEST_SHARD: '2/2', TEST_SHARD_SLOTS: '1' });
  expect(r.code).toBe(0);
  expect(r.out).toContain('no files dealt to it');
  expect(r.out).toContain('1 file(s) dealt to the other shard(s)');
});

test('a file whose worker dies mid-run is a failure, not a pass', () => {
  // A worker killed under a file (the OOM killer, a signal) leaves that file's
  // log behind but records no result; it once counted as passed.
  const d = join(dir, 'bun-kill');
  mkdirSync(d);
  writeFileSync(join(d, 'bun'), '#!/bin/bash\nf="${@: -1}"\necho "ran $f"\necho "$f" >> "$START_LOG"\n[ "$f" != killed.test.ts ] || kill -9 $PPID\n');
  chmodSync(join(d, 'bun'), 0o755);
  for (const list of [['killed.test.ts'], ['a.test.ts', 'killed.test.ts']]) {
    const r = run(list, 1, { PATH: `${d}:${dir}:${process.env.PATH}`, TEST_DURATIONS: '' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL killed.test.ts: did not finish');
    expect(r.out).not.toContain('0 failed');
  }
});

test('a shard whose dealt files select nothing fails instead of passing as empty', () => {
  // A grep that exits 1 (no match, an accepted status) while selecting the
  // shard's files: the shard was dealt files, so empty is not a pass.
  const d = join(dir, 'grep-nomatch');
  mkdirSync(d);
  writeFileSync(join(d, 'grep'), '#!/bin/bash\nfor a; do [ "$a" = "$LOGS/shard.txt" ] && exit 1; done\nexec /usr/bin/env -u LOGS PATH=/usr/bin:/bin grep "$@"\n');
  chmodSync(join(d, 'grep'), 0o755);
  const id = n + 1;
  const r = run(['c.test.ts'], 1, {
    PATH: `${d}:${dir}:${process.env.PATH}`,
    LOGS: join(dir, `logs-${id}`),
    TEST_SHARD: '1/1',
  });
  expect(r.code).not.toBe(0);
  expect(r.out).not.toContain('no files dealt to it');
  expect(r.started).toEqual([]);
});

// One retry of a few failed files: a flake passes with a warning, a real failure fails twice, and a run with
// more failures than TEST_RETRY_MAX (a real break) retries nothing.
function flakyStub(name: string) {
  const d = join(dir, name);
  mkdirSync(d);
  // bad.test.ts always fails; flaky.test.ts fails on its first run only (a marker beside the stub).
  writeFileSync(join(d, 'bun'), `#!/bin/bash\nf="\${@: -1}"\necho "ran $f"\necho "$f" >> "$START_LOG"\n`
    + `case "$f" in bad*) exit 1;; flaky*) [ -e "${d}/$f.seen" ] && exit 0; touch "${d}/$f.seen"; exit 1;; esac\n`);
  chmodSync(join(d, 'bun'), 0o755);
  return { PATH: `${d}:${dir}:${process.env.PATH}`, TEST_DURATIONS: '' };
}

test('a file that fails once and passes on its retry passes, with a warning and both logs', () => {
  const r = run(['a.test.ts', 'flaky.test.ts'], 2, flakyStub('bun-flaky'));
  expect(r.code).toBe(0);
  expect(r.out).toContain('retrying 1 failed file(s) once');
  expect(r.out).toContain('::warning::flaky: flaky.test.ts failed, then passed on its retry');
  expect(r.out).toContain('── flaky.test.ts: first attempt (failed; retried below) ──');
  expect(r.out).toContain('0 failed, 1 passed on retry');
  expect(r.started.filter((f) => f === 'flaky.test.ts').length).toBe(2);
});

test('a file that fails its retry too fails the run; files that passed are not run again', () => {
  const r = run(['a.test.ts', 'bad.test.ts', 'flaky.test.ts'], 2, flakyStub('bun-bad'));
  expect(r.code).toBe(1);
  expect(r.out).toContain('1 failed, 1 passed on retry');
  expect(r.out).toMatch(/FAIL bad\.test\.ts/);
  expect(r.started.filter((f) => f === 'a.test.ts').length).toBe(1);
  expect(r.started.filter((f) => f === 'bad.test.ts').length).toBe(2);
});

test('more failures than TEST_RETRY_MAX, or TEST_RETRY_FAILED=0, retries nothing', () => {
  for (const env of [{ TEST_RETRY_MAX: '1' }, { TEST_RETRY_FAILED: '0' }]) {
    const r = run(['bad1.test.ts', 'bad2.test.ts', 'flaky.test.ts'], 1, { ...flakyStub(`bun-max-${Object.keys(env)[0]}`), ...env });
    expect(r.code).toBe(1);
    expect(r.out).not.toContain('retrying');
    expect(r.started.length).toBe(3);
  }
  const one = run(['flaky.test.ts'], 1, { ...flakyStub('bun-off'), TEST_RETRY_FAILED: '0' });
  expect(one.code).toBe(1);
});
