// The shell hook: a new terminal window opens on your box.
//
// A guarded block in ~/.zshrc (and ~/.bashrc when bash is the login shell).
// It costs one `[[ ]]` when it does not apply, and it can never lock you out
// of your own computer: any failure, Ctrl-C while connecting, or no network
// falls through to the local shell.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOOK_BEGIN, HOOK_END } from './spec';

const home = () => process.env.HOME || homedir();
const OFF = () => join(home(), '.config', 'platinum', 'hook-off');

function block(shell: 'zsh' | 'bash'): string {
  const interactive = shell === 'zsh' ? '-o interactive' : '$- == *i*';
  return [
    HOOK_BEGIN,
    '# New terminal windows open on your Platinum box. Local shell: PT_LOCAL=1, or `ptxp hook off`.',
    `if [[ ${interactive} && -z "$PT_LOCAL" && -z "$PT_INSIDE" && -z "$SSH_CONNECTION" && -z "$TMUX" \\`,
    '      && -z "$CLAUDECODE" && -z "$CODEX_SANDBOX" && -z "$INSIDE_EMACS" && -z "$TERMINAL_EMULATOR" \\',
    '      && "$TERM_PROGRAM" != "vscode" && "${SHLVL:-1}" -le 1 && ! -e "$HOME/.config/platinum/hook-off" ]] \\',
    '   && command -v ptxp >/dev/null 2>&1; then',
    '  export PT_INSIDE=1',
    '  if ptxp attach --from-hook; then exit; fi',
    '  unset PT_INSIDE',
    '  printf "\\033[2mplatinum: staying local\\033[0m\\n"',
    'fi',
    HOOK_END,
  ].join('\n');
}

function rcFiles(): Array<{ path: string; shell: 'zsh' | 'bash' }> {
  const out: Array<{ path: string; shell: 'zsh' | 'bash' }> = [{ path: join(home(), '.zshrc'), shell: 'zsh' }];
  if ((process.env.SHELL ?? '').endsWith('bash')) out.push({ path: join(home(), '.bashrc'), shell: 'bash' });
  return out;
}

function strip(text: string): string {
  const re = new RegExp(`\\n?${HOOK_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${HOOK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`, 'g');
  return text.replace(re, '\n');
}

/** Installs (or refreshes) the block at the END of each rc file, after anything that sets PATH. */
export function installHook(): string[] {
  const done: string[] = [];
  for (const { path, shell } of rcFiles()) {
    const cur = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const next = strip(cur).replace(/\n+$/, '') + '\n\n' + block(shell) + '\n';
    if (next !== cur) writeFileSync(path, next);
    done.push(path);
  }
  rmSync(OFF(), { force: true });
  return done;
}

export function uninstallHook(): string[] {
  const done: string[] = [];
  for (const { path } of rcFiles()) {
    if (!existsSync(path)) continue;
    const cur = readFileSync(path, 'utf8');
    const next = strip(cur);
    if (next !== cur) { writeFileSync(path, next.replace(/\n{3,}$/, '\n')); done.push(path); }
  }
  return done;
}

export function setHookEnabled(on: boolean): void {
  if (on) rmSync(OFF(), { force: true });
  else { mkdirSync(join(home(), '.config', 'platinum'), { recursive: true }); writeFileSync(OFF(), ''); }
}

export function hookState(): 'on' | 'off' | 'absent' {
  const installed = rcFiles().some(({ path }) => existsSync(path) && readFileSync(path, 'utf8').includes(HOOK_BEGIN));
  if (!installed) return 'absent';
  return existsSync(OFF()) ? 'off' : 'on';
}
