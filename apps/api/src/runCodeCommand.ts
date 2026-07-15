export type RunCodeLanguage = 'python' | 'bash' | 'node' | 'sh';

/** Build argv without involving a shell in the control plane. */
export function runCodeCommand(
  lang: RunCodeLanguage,
  code: string,
  envArgs: string[] = [],
): string[] {
  switch (lang) {
    case 'python': return [...envArgs, 'python3', '-c', code];
    case 'node':   return [...envArgs, 'node', '-e', code];
    case 'bash':   return [...envArgs, 'bash', '-c', code];
    case 'sh':     return [...envArgs, 'sh', '-c', code];
  }
}
