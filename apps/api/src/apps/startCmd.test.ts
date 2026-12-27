// A start command on its way to the program: through /etc/pt-env as pt-init reads it and the /sbin/pt-app an image is
// built with, both cut out of infra/scripts/template-from-docker.sh and run by this machine's own sh on a scratch root.
// Run: bun test src/apps/startCmd.test.ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ptAppCmd } from './startCmd';

const BUILD = readFileSync(`${import.meta.dir}/../../../../infra/scripts/template-from-docker.sh`, 'utf8');
const cut = (re: RegExp) => { const m = BUILD.match(re); if (!m) throw new Error(`template-from-docker.sh has no ${re}`); return m[1]!; };
/** What the build writes to /sbin/pt-app. */
const PT_APP = cut(/cat > "\$_pt_app" << EOF\n(#!\/bin\/sh\n# Auto-generated[\s\S]*?\n)EOF\n/);
const EXPORT_ENV = cut(/\n(_pt_export_env_file\(\) \{[\s\S]*?\n\}\n)/);

let root = '';
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'start-cmd-'))); for (const d of ['bin', 'app dir']) mkdirSync(join(root, d)); launcher(); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const file = (path: string, text: string) => writeFileSync(join(root, path), text);
const tool = (path: string, body: string) => { file(path, `#!/bin/sh\n${body}\n`); chmodSync(join(root, path), 0o755); };
/** pt-app as the build writes it for an image whose own command is `echo image`, in "app dir". */
function launcher(): void {
  const r = Bun.spawnSync(['bash', '-c', `cat << EOF\n${PT_APP}EOF\n`], { env: { WORKDIR: `${root}/app dir`, EP: 'echo image' } });
  file('pt-app', r.stdout.toString().replaceAll('/etc/pt-app-user', `${root}/pt-app-user`));
}
/** Start the app as pt-init does, with these variables of its VM. */
function start(env: Record<string, string>) {
  // As the host writes them (hosts/host-agent/cmd/host-agent/main.go encodeEnvValue).
  file('pt-env', Object.entries(env).map(([k, v]) => `${k}=${v.includes('\n') ? `!b64!${Buffer.from(v).toString('base64')}` : v}\n`).join(''));
  const r = Bun.spawnSync(['sh', '-c', `${EXPORT_ENV}\n_pt_export_env_file '${root}/pt-env'\nexec sh '${root}/pt-app'`], { env: { PATH: `${root}/bin:${process.env.PATH}`, FROM_IMAGE: 'yes' }, cwd: '/' });
  return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
}
const run = (cmd: string[], env: Record<string, string> = {}) => start({ ...env, PT_APP_CMD: ptAppCmd(cmd) });

const ARGS = ['a b', '', '$(id)', '`id`', '$HOME', '${PATH}', '*', '~', '; echo no', '&& x', '# no', "it's", "'", "''", '"q"', '\\', '\\n', 'two\nlines', '\n', 'ends in one\n', '\t', ' ', '-x', '--', 'A=b', '!b64!eA==', 'é 日本', '%s'];

describe('the program gets the arguments as given', () => {
  test('whatever is in them: none is read as shell, none is lost', () => {
    expect(run(['printf', '[%s]', ...ARGS])).toEqual({ out: ARGS.map((a) => `[${a}]`).join(''), err: '', code: 0 });
  });
  test('also where only su can change to the image\'s user, which takes them as one string', () => {
    file('pt-app-user', 'web\n');
    tool('bin/id', 'true');
    // Without the tools pt-app tries before it: this machine may have them.
    file('pt-app', readFileSync(join(root, 'pt-app'), 'utf8').replaceAll('command -v setpriv', 'false').replaceAll('command -v runuser', 'false'));
    tool('bin/su', '[ "$1" = web ] || exit 9; shift; exec /bin/sh "$@"');
    expect(run(['printf', '[%s]', ...ARGS])).toEqual({ out: ARGS.map((a) => `[${a}]`).join(''), err: '', code: 0 });
  });
  test('and is itself named by a path with a space, a quote and a dollar in it', () => {
    tool("app dir/it's $1", 'echo "ran $*"');
    expect(run(["./it's $1", 'x y']).out).toBe('ran x y\n');
  });
});

test('it starts where the image starts its own command, with the image\'s environment under the app\'s', () => {
  expect(run(['sh', '-c', 'pwd; echo "$FROM_IMAGE $MODE"'], { MODE: 'live' }).out).toBe(`${root}/app dir\nyes live\n`);
});
test('it runs in place of the image\'s command, which runs when there is none', () => {
  expect(run(['echo', 'mine']).out).toBe('mine\n');
  expect(start({}).out).toBe('image\n');
});
