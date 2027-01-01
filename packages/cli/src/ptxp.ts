#!/usr/bin/env node
// ptxp — the Platinum Experience: cloud-first development on boxes that share
// one home. The same CLI as `pt`, with `pt box` as its top level:
//   ptxp              onboarding (or your box, once you have one)
//   ptxp attach       ptxp fork main exp      ptxp scale 5      ptxp local cp mac:~/x .
// docs/internal/ptxp.md is the design.
export {};
const argv = process.argv;
const first = argv[2];
// Commands that stay what they are in `pt`.
const SHARED = new Set(['local', 'login', 'logout', 'whoami', 'update', 'upgrade', 'completion', 'config']);
if (first === undefined) process.env.PT_EXPERIENCE = '1';
else if (first === '--version' || first === '-V') { /* main prints it */ }
else {
  // Flags in front stay in front, as in `pt --profile p box exec`: between box and its command they are refused.
  let at = 2;
  while (argv[at]?.startsWith('-') && argv[at] !== '--') at += ['--profile', '--api-url', '--output', '-o'].includes(argv[at]!) ? 2 : 1;
  if (argv[at] === undefined) at = 2;   // flags and nothing else: `ptxp --help`
  if (!SHARED.has(argv[at]!) && argv[at] !== 'box') argv.splice(at, 0, 'box');
}
process.env.PT_PROGRAM = 'ptxp';
await import('./main');
