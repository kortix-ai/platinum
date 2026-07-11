// `pt completion <bash|zsh|fish>` — prints a shell-completion script for the
// top-level commands. (Deep per-subcommand completion is a follow-up; this
// covers the common `pt <TAB>` case across all three shells.)
import { defineCommand } from 'citty';
import { fail } from '../util';

const TOP = ['login', 'logout', 'configure', 'whoami', 'sandbox', 'template', 'volume', 'app', 'key', 'webhook', 'api', 'completion'];

export const completionCommand = defineCommand({
  meta: { name: 'completion', description: 'Output a shell completion script (bash | zsh | fish).' },
  args: { shell: { type: 'positional', required: true, description: 'bash | zsh | fish' } },
  run({ args }) {
    const shell = String(args.shell);
    const words = TOP.join(' ');
    if (shell === 'bash') {
      process.stdout.write(
`_pt() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${words}" -- "$cur") )
  fi
}
complete -F _pt pt
`);
    } else if (shell === 'zsh') {
      process.stdout.write(
`#compdef pt
_pt() {
  local -a cmds; cmds=(${TOP.map((c) => `'${c}'`).join(' ')})
  if (( CURRENT == 2 )); then _describe 'command' cmds; fi
}
compdef _pt pt
`);
    } else if (shell === 'fish') {
      process.stdout.write(TOP.map((c) => `complete -c pt -n '__fish_use_subcommand' -a '${c}'`).join('\n') + '\n');
    } else {
      fail(new (class extends Error {})(`unknown shell "${shell}" (use bash | zsh | fish)`));
    }
  },
});
