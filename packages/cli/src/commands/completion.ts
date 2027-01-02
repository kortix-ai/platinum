// `pt completion <bash|zsh|fish>` — prints a shell-completion script for the
// top-level commands, plus second-level subcommands for the groups listed in
// SUB. (Full per-subcommand completion is still a follow-up; this covers the
// common `pt <TAB>` case across all three shells.)
import { defineCommand } from 'citty';
import { fail } from '../util';

const TOP = [
  'login',
  'logout',
  'configure',
  'whoami',
  'sandbox',
  'shell',
  'vol',
  'template',
  'app',
  'member',
  'key',
  'org',
  'secret',
  'webhook',
  'browser',
  'api',
  'completion',
];

// Second-level completions. `pt secret` is enumerated because its subcommands
// are how a credential is managed WITHOUT it ever touching a shell history —
// a user who cannot find `update` reaches for `pt api PATCH`, which bypasses
// the SDK projection that keeps a value from ever being printed. Keep in sync
// with commands/secret.ts `subCommands`.
const SUB: Record<string, string[]> = {
  member: ['list', 'ls', 'invite', 'role', 'rm', 'delete', 'invites'],
  secret: ['create', 'list', 'ls', 'get', 'update', 'rotate', 'rm', 'delete', 'bind', 'unbind'],
  vol: ['create', 'list', 'info', 'mounts', 'delete', 'rename', 'limits', 'ls', 'cat', 'cp', 'mv', 'rm',
    'log', 'tag', 'restore', 'fork', 'convert', 'commit', 'pull', 'status'],
  org: ['list', 'ls', 'current', 'create', 'rename'],
  browser: ['create', 'list', 'ls', 'get', 'pause', 'resume', 'cdp-url', 'save-profile', 'profile', 'rm', 'delete', 'events', 'extension', 'credential'],
};

export const completionCommand = defineCommand({
  meta: { name: 'completion', description: 'Output a shell completion script (bash | zsh | fish).' },
  args: { shell: { type: 'positional', required: true, description: 'bash | zsh | fish' } },
  run({ args }) {
    const shell = String(args.shell);
    const words = TOP.join(' ');
    const subs = Object.entries(SUB);
    if (shell === 'bash') {
      process.stdout.write(
`_pt() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${words}" -- "$cur") )
  elif [ "$COMP_CWORD" -eq 2 ]; then
    case "\${COMP_WORDS[1]}" in
${subs.map(([cmd, list]) => `      ${cmd}) COMPREPLY=( $(compgen -W "${list.join(' ')}" -- "$cur") ) ;;`).join('\n')}
    esac
  fi
}
complete -F _pt pt
`);
    } else if (shell === 'zsh') {
      process.stdout.write(
`#compdef pt
_pt() {
  local -a cmds; cmds=(${TOP.map((c) => `'${c}'`).join(' ')})
  if (( CURRENT == 2 )); then
    _describe 'command' cmds
  elif (( CURRENT == 3 )); then
    case "\${words[2]}" in
${subs.map(([cmd, list]) => `      ${cmd}) local -a s; s=(${list.map((x) => `'${x}'`).join(' ')}); _describe 'subcommand' s ;;`).join('\n')}
    esac
  fi
}
compdef _pt pt
`);
    } else if (shell === 'fish') {
      const top = TOP.map((c) => `complete -c pt -n '__fish_use_subcommand' -a '${c}'`);
      const sub = subs.flatMap(([cmd, list]) =>
        list.map((s) => `complete -c pt -n '__fish_seen_subcommand_from ${cmd}' -a '${s}'`));
      process.stdout.write([...top, ...sub].join('\n') + '\n');
    } else {
      fail(new (class extends Error {})(`unknown shell "${shell}" (use bash | zsh | fish)`));
    }
  },
});
