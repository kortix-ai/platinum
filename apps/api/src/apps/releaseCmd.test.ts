// The shell a release command is started through, run by this machine's own sh on
// a scratch root. Run: bun test src/apps/releaseCmd.test.ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RELEASE_SH, releaseArgv } from './releaseCmd';

let root = '';
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'release-sh-'))); for (const d of ['etc', 'sbin', 'bin', 'app dir', 'old']) mkdirSync(join(root, d)); file('sbin/pt-app', PT_APP('/')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const file = (path: string, text: string) => writeFileSync(join(root, path), text);
/** A stand-in for a tool, first on PATH. */
const tool = (name: string, body: string) => { file(`bin/${name}`, `#!/bin/sh\n${body}\n`); chmodSync(join(root, 'bin', name), 0o755); };
function run(cmd: string[], env: Record<string, string> = {}) {
  const [sh, c, script, ...rest] = releaseArgv(cmd);
  expect(script).toBe(RELEASE_SH);
  const r = Bun.spawnSync([sh!, c!, script!.replaceAll('/etc/pt-', `${root}/etc/pt-`).replaceAll('/sbin/pt-app', `${root}/sbin/pt-app`)
    .replaceAll('/etc/passwd', `${root}/etc/passwd`).replaceAll('/etc/group', `${root}/etc/group`), ...rest],
    { env: { PATH: `${root}/bin:${process.env.PATH}`, ...env }, cwd: '/' });
  return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
}
const PT_APP = (dir: string) => `#!/bin/sh\n# comment\ncd "${dir}" 2>/dev/null || true\n_pt_run node server.js\n`;

describe('where it starts', () => {
  test('in the image\'s WORKDIR', () => {
    file('etc/pt-app-workdir', `${root}/app dir\n`);
    file('sbin/pt-app', PT_APP(`${root}/old`));
    expect(run(['pwd']).out).toBe(`${root}/app dir\n`);
  });
  test('on an image from before that was recorded, where its pt-app starts', () => {
    file('sbin/pt-app', PT_APP(`${root}/app dir`));
    expect(run(['pwd']).out).toBe(`${root}/app dir\n`);
    expect(readFileSync(`${import.meta.dir}/../../../../infra/scripts/template-from-docker.sh`, 'utf8')).toContain('\ncd "$WORKDIR" 2>/dev/null || true\n');
  });
  test('at / for an image that names no WORKDIR', () => { expect(run(['pwd'])).toEqual({ out: '/\n', err: '', code: 0 }); });
  test('nowhere else: with that folder missing, or not named, the command is not run, and it says why', () => {
    const gone = { out: '', err: `pt-release: the image's working folder ${root}/nowhere is not there, and a deploy by hand builds the image again; the command was not run\n`, code: 126 };
    file('sbin/pt-app', PT_APP(`${root}/nowhere`));
    expect(run(['pwd'])).toEqual(gone);
    file('etc/pt-app-workdir', `${root}/nowhere\n`);
    file('sbin/pt-app', PT_APP('/'));
    expect(run(['pwd'])).toEqual(gone);
    // An image with nothing to start has no pt-app.
    rmSync(join(root, 'etc/pt-app-workdir')); rmSync(join(root, 'sbin/pt-app'));
    const unsaid = { out: '', err: 'pt-release: this image does not say which folder it runs in: it names no command to start; the command was not run\n', code: 126 };
    expect(run(['pwd'])).toEqual(unsaid);
    file('etc/pt-app-workdir', '\n');
    expect(run(['pwd'])).toEqual(unsaid);
  });
});

describe('what it runs', () => {
  test('the arguments as given: none is read as shell', () => {
    const args = ['a b', '$(id)', '`id`', '"\'', '*', '; echo no', '', 'two\nlines', '-x'];
    expect(run(['printf', '[%s]', ...args]).out).toBe(args.map((a) => `[${a}]`).join(''));
  });
  test('with the environment it was given, but not what stands in for the app; its exit code is the command\'s', () => {
    const r = run(['sh', '-c', 'echo "$URL|${PT_APP_CMD-unset}"; echo why >&2; exit 7'], { URL: 'postgres://$(id) x', PT_APP_CMD: 'true' });
    expect(r).toEqual({ out: 'postgres://$(id) x|unset\n', err: 'why\n', code: 7 });
  });
  test('a command that is not there is 127', () => { expect(run(['no-such-command']).code).toBe(127); });
});

describe('as whom', () => {
  beforeEach(() => {
    file('etc/passwd', 'root:x:0:0:root:/root:/bin/sh\nnode:x:1000:1001::/home/node:/bin/sh\nlast:x:7:8::/:/bin/sh');
    file('etc/group', 'root:x:0:\nnode:x:1001:\nstaff:x:50:node\n');
    // This machine's own user cannot change: `id` answers for the user the tool before it became.
    tool('id', 'case "$1" in -u) echo "${FAKE_UID:-0}";; -g) echo "${FAKE_GID:-0}";; esac');
    for (const t of ['setpriv', 'runuser', 'su']) tool(t, 'exit 1');
  });
  const setpriv = () => tool('setpriv', `[ "$1 $3" = "--reuid --regid" ] || exit 1
    export FAKE_UID="$2" FAKE_GID="$4" GROUPS_ARE="$5"; shift 6; exec "$@"`);
  /** Takes a user with an entry, as runuser and su do. */
  const byName = `name() { l=$(grep "^$1:" "${'$'}{ROOT}/etc/passwd") || exit 1; l=${'$'}{l#*:*:}; export FAKE_UID="${'$'}{l%%:*}"; l=${'$'}{l#*:}; export FAKE_GID="${'$'}{l%%:*}" BY="$2 $1"; }`;
  const runuser = () => tool('runuser', `${byName}\n[ "$1 $3" = "-u --" ] || exit 1; name "$2" runuser; shift 3; exec "$@"`);
  const su = () => tool('su', `${byName}\n[ "$1 $2 $3 $5" = "-s /bin/sh -c --" ] || exit 1; c=$4; name "$6" su; shift 6; exec /bin/sh -c "$c" "$@"`);
  const who = (user: string) => {
    file('etc/pt-app-user', `${user}\n`);
    const r = run(['sh', '-c', 'echo "$(id -u):$(id -g) ${GROUPS_ARE-}${BY-} $1"', 'x', 'a b'], { ROOT: root });
    return r.code === 0 ? r.out.trim() : `${r.code} ${r.err.trim()}`;
  };

  test('a user of the image, with its group and the groups it is in', () => {
    setpriv();
    expect([who('node'), who('1000'), who('last')]).toEqual(['1000:1001 --init-groups a b', '1000:1001 --init-groups a b', '7:8 --init-groups a b']);
  });
  test('a number with no entry is that user, never root; its group is 0 unless one is named', () => {
    setpriv();
    expect([who('42424'), who('42424:42425')]).toEqual(['42424:0 --clear-groups a b', '42424:42425 --clear-groups a b']);
  });
  test('a group that is named is the one it has, by name or number', () => {
    setpriv();
    expect([who('node:0'), who('node:staff'), who('1000:77'), who('0:50')])
      .toEqual(['1000:0 --clear-groups a b', '1000:50 --clear-groups a b', '1000:77 --clear-groups a b', '0:50 --clear-groups a b']);
  });
  test('where setpriv cannot, runuser or su, for a user without an entry too', () => {
    runuser();
    expect([who('node'), who('42424:42425')]).toEqual(['1000:1001 runuser node a b', '42424:42425 runuser pt-release a b']);
    tool('runuser', 'exit 1'); su();
    beforeEntries();
    expect([who('node'), who('42424:42425')]).toEqual(['1000:1001 su node a b', '42424:42425 su pt-release a b']);
  });
  const beforeEntries = () => file('etc/passwd', 'root:x:0:0:root:/root:/bin/sh\nnode:x:1000:1001::/home/node:/bin/sh');
  test('a user without an entry is given one once, however often a command is run', () => {
    runuser();
    const entries = () => readFileSync(join(root, 'etc/passwd'), 'utf8').split('\n').filter((l) => l.startsWith('pt-release:'));
    expect([who('42424:42425'), entries()]).toEqual(['42424:42425 runuser pt-release a b', ['pt-release:x:42424:42425::/:/bin/sh']]);
    const once = readFileSync(join(root, 'etc/passwd'), 'utf8');
    expect([who('42424:42425'), readFileSync(join(root, 'etc/passwd'), 'utf8')]).toEqual(['42424:42425 runuser pt-release a b', once]);
    // Nor where nothing can become it.
    tool('runuser', 'exit 1');
    expect([who('42424:42425').slice(0, 4), readFileSync(join(root, 'etc/passwd'), 'utf8')]).toEqual(['126 ', once]);
  });
  test('as root only when the image names root, or has no such file', () => {
    expect(['root', '0', '0:0', 'root:root'].map(who)).toEqual(Array(4).fill('0:0  a b'));
    rmSync(join(root, 'etc/pt-app-user'));
    expect(run(['echo', 'ran']).out).toBe('ran\n');
  });
  test('a user file that says nothing readable is refused, never read as "nobody asked"', () => {
    for (const text of ['', '\n', ' \t\r\n', 'node staff\n']) {
      file('etc/pt-app-user', text);
      expect([JSON.stringify(text), run(['echo', 'ran'])]).toEqual([JSON.stringify(text), { out: '', err: expect.stringContaining('/etc/pt-app-user'), code: 126 }]);
    }
    rmSync(join(root, 'etc/pt-app-user'));
    mkdirSync(join(root, 'etc/pt-app-user')); // there, and cannot be read
    expect(run(['echo', 'ran']).code).toBe(126);
    rmSync(join(root, 'etc/pt-app-user'), { recursive: true });
    symlinkSync('/nowhere/at/all', join(root, 'etc/pt-app-user'));
    expect(run(['echo', 'ran']).code).toBe(126);
  });
  test('with nothing else on PATH than what changes the user: no other tool decides who it is, or where it starts', () => {
    setpriv();
    file('sbin/pt-app', PT_APP(`${root}/app dir`));
    for (const [user, as] of [['42424:42425', '42424:42425'], ['node:0', '1000:0'], ['node\r', '1000:1001'], ['  node  ', '1000:1001']]) {
      file('etc/pt-app-user', `${user}\n`);
      const r = run(['/bin/sh', '-c', 'echo "$(id -u):$(id -g) $PWD"'], { PATH: join(root, 'bin') });
      expect(r).toEqual({ out: `${as} ${root}/app dir\n`, err: '', code: 0 });
    }
  });
  test('anyone else it cannot become: the command is not run at all', () => {
    expect(who('42424:42425')).toBe('126 pt-release: nothing in this image can run a command as 42424:42425 (setpriv, runuser and su were tried); the command was not run');
    setpriv();
    expect(who('ghost')).toContain("126 pt-release: the image's user ghost is not in its");
    expect(who('node:ghosts')).toContain("126 pt-release: the image's group ghosts is not in its");
    // A tool that says it did, and did not.
    tool('setpriv', 'shift 6; exec "$@"');
    expect(who('node')).toStartWith('126 ');
  });
});

test('no variable of the app\'s is changed on the way', () => {
  file('etc/pt-app-workdir', `${root}\n`);
  const names = ['dir', 'user', 'uid', 'gid', 'name', 'group', 'spec', 'line', 'rest', 'hit', 'IFS'];
  expect(run(['sh', '-c', names.map((n) => `printf '%s ' "$${n}"`).join(';')], Object.fromEntries(names.map((n) => [n, `my-${n}`]))).out.split(' ').slice(0, 10))
    .toEqual(names.slice(0, 10).map((n) => `my-${n}`));
  const set = [...RELEASE_SH.matchAll(/(?:^|[\s;|])([A-Za-z_][A-Za-z0-9_]*)=/g)].map((m) => m[1]!).concat([...RELEASE_SH.matchAll(/read -r (\w+)/g)].map((m) => m[1]!));
  expect(set.filter((n) => !n.startsWith('_pt_rel_') && n !== 'IFS')).toEqual([]);
});
