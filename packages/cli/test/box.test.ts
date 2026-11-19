// The Platinum Experience, the parts that run on this computer: the shell
// hook, the repo planner, the portable configs, and the embedded skill.
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let home: string;
const realHome = process.env.HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pt-box-home-'));
  process.env.HOME = home;
});
afterEach(() => {
  process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});

// os.homedir() is read at module load in scan.ts, so modules that use it are
// imported fresh per test through a query string.
async function fresh<T>(path: string): Promise<T> {
  return import(`${path}?t=${Math.random()}`) as Promise<T>;
}

describe('skill', () => {
  test('the embedded skill is the published SKILL.md', async () => {
    const { SKILL_MD } = await import('../src/commands/box/skill');
    const file = readFileSync(join(import.meta.dir, '../../../skills/platinum-experience/SKILL.md'), 'utf8');
    expect(SKILL_MD).toBe(file);
  });
});

describe('shell hook', () => {
  // These tests write rc files. They must only ever write the temporary HOME:
  // an earlier version followed os.homedir() and edited the real ~/.zshrc.
  test('never touches the real home', async () => {
    const { userInfo } = await import('node:os');
    const real = join(userInfo().homedir, '.zshrc');
    const before = (() => { try { return readFileSync(real, 'utf8'); } catch { return null; } })();
    const { installHook, uninstallHook, setHookEnabled } = await import('../src/commands/box/hook');
    installHook(); setHookEnabled(false); setHookEnabled(true); uninstallHook();
    const after = (() => { try { return readFileSync(real, 'utf8'); } catch { return null; } })();
    expect(after).toBe(before);
  });

  test('installs once at the end, survives re-install, and uninstalls cleanly', async () => {
    const { installHook, uninstallHook, hookState, setHookEnabled } = await import('../src/commands/box/hook');
    const rc = join(home, '.zshrc');
    writeFileSync(rc, 'export PATH="/opt/homebrew/bin:$PATH"\nalias ll="ls -la"\n');
    expect(hookState()).toBe('absent');
    installHook();
    installHook();
    const text = readFileSync(rc, 'utf8');
    expect(text.split('# >>> platinum experience >>>').length).toBe(2);
    expect(text.indexOf('alias ll')).toBeLessThan(text.indexOf('platinum experience'));
    expect(hookState()).toBe('on');
    setHookEnabled(false);
    expect(hookState()).toBe('off');
    uninstallHook();
    expect(readFileSync(rc, 'utf8')).not.toContain('platinum');
    expect(readFileSync(rc, 'utf8')).toContain('alias ll="ls -la"');
  });

  test('the block is valid zsh and stays local when PT_LOCAL is set', async () => {
    const { installHook, uninstallHook } = await import('../src/commands/box/hook');
    installHook();
    const zsh = spawnSync('zsh', ['-n', join(home, '.zshrc')]);
    if (zsh.error) return; // no zsh on this runner
    expect(zsh.status).toBe(0);
    // An interactive shell with the hook and a `pt` that would fail: it must fall through.
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'pt'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const r = spawnSync('zsh', ['-i', '-c', 'echo still-local'], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SHLVL: '0', TERM: 'dumb' }, encoding: 'utf8' });
    expect(r.stdout).toContain('still-local');
    uninstallHook();
  });
});

describe('repo planner', () => {
  test('finds local-only commits, uncommitted work, untracked files and env files, and skips heavy dirs', async () => {
    const { findRepos, planRepo } = await import('../src/commands/box/migrate');
    const root = join(home, 'code');
    const remote = join(home, 'remote.git');
    const repo = join(root, 'app');
    const g = (cwd: string, ...a: string[]) => {
      const r = spawnSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout;
    };
    mkdirSync(repo, { recursive: true });
    g(home, 'init', '-q', '--bare', remote);
    g(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n.env.local\ndist\n');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'one');
    g(repo, 'remote', 'add', 'origin', remote); g(repo, 'push', '-q', 'origin', 'main');
    writeFileSync(join(repo, 'a.txt'), 'two\n'); g(repo, 'commit', '-qam', 'two');   // local only
    writeFileSync(join(repo, 'a.txt'), 'three\n');                                 // uncommitted
    writeFileSync(join(repo, 'new.ts'), 'x');                                      // untracked
    writeFileSync(join(repo, '.env.local'), 'K=v');                                // ignored, kept
    mkdirSync(join(repo, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(repo, 'node_modules', 'x', 'i.js'), '');                   // ignored, heavy
    mkdirSync(join(repo, 'dist')); writeFileSync(join(repo, 'dist', 'out.js'), '');

    expect(findRepos(root)).toEqual([repo]);
    const p = planRepo(repo, home);
    expect(p.dest).toBe('/work/code/app');
    expect(p.branch).toBe('main');
    expect(p.localOnlyCommits).toBe(1);
    expect(p.dirty).toBe(1);
    expect(p.untracked).toEqual(['new.ts']);
    expect(p.ignoredKept).toEqual(['.env.local']);
  });
});

describe('portable configs', () => {
  test('gitconfig keeps identity and aliases, drops macOS helpers, routes GitHub over https', async () => {
    writeFileSync(join(home, '.gitconfig'), [
      '[user]', '\tname = Dev', '\temail = dev@example.com',
      '[alias]', '\tco = checkout',
      '[credential]', '\thelper = osxkeychain',
      '[gpg "ssh"]', '\tprogram = /Applications/1Password.app/Contents/MacOS/op-ssh-sign',
      '[core]', '\teditor = code --wait',
    ].join('\n'));
    const { KINDS } = await fresh<typeof import('../src/commands/box/scan')>('../src/commands/box/scan');
    const out = KINDS.find((k) => k.id === 'git')!.generated![0].read()!.toString();
    expect(out).toContain('email = dev@example.com');
    expect(out).toContain('co = checkout');
    expect(out).not.toContain('osxkeychain');
    expect(out).not.toContain('op-ssh-sign');
    expect(out).not.toContain('code --wait');
    expect(out).toContain('insteadOf = git@github.com:');
  });

  test('aliases come along; secrets and macOS paths do not', async () => {
    writeFileSync(join(home, '.zshrc'), [
      'alias gs="git status"',
      'alias o="open -a Finder"',
      'export EDITOR=vim',
      'export OPENAI_API_KEY=sk-123',
      'export PATH="/opt/homebrew/bin:$PATH"',
    ].join('\n'));
    const { KINDS } = await fresh<typeof import('../src/commands/box/scan')>('../src/commands/box/scan');
    const out = KINDS.find((k) => k.id === 'shell')!.generated![0].read()!.toString();
    expect(out).toContain('alias gs="git status"');
    expect(out).toContain('export EDITOR=vim');
    expect(out).not.toContain('sk-123');
    expect(out).not.toContain('open -a');
    expect(out).not.toContain('homebrew');
  });
});

describe('box image', () => {
  test('the spec installs every agent and the bootstrap, as dev', async () => {
    const { templateSpec, BOOTSTRAP } = await import('../src/commands/box/spec');
    const cmd = String((templateSpec().steps as any[])[0].cmd);
    for (const pkg of ['@anthropic-ai/claude-code', '@openai/codex', 'opencode-ai', '@mariozechner/pi-coding-agent', ' gh', 'tmux', 'zsh']) expect(cmd).toContain(pkg);
    expect(cmd).toContain('useradd -m -s /usr/bin/zsh -u 1000 dev');
    const sh = spawnSync('sh', ['-n'], { input: BOOTSTRAP });
    expect(sh.status).toBe(0);
  });
});
