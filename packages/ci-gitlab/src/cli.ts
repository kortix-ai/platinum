#!/usr/bin/env node
// Entry point: wires process signals, stdio and exit codes to main().
import { main } from './main.ts';

const ac = new AbortController();
// gitlab-runner signals the stage process when a job is cancelled or times
// out: stop the script in the VM rather than dying and leaving it running.
let signals = 0;
const onSignal = (sig: string) => {
  if (++signals > 1) process.exit(143);
  process.stderr.write(`\n[platinum] ${sig} received\n`);
  ac.abort();
};
process.on('SIGTERM', () => onSignal('SIGTERM'));
process.on('SIGINT', () => onSignal('SIGINT'));
const io = {
  stdout: (b: Uint8Array | string) => { process.stdout.write(b); },
  stderr: (b: Uint8Array | string) => { process.stderr.write(b); },
};
main(process.argv.slice(2), process.env, io, ac.signal).then((code) => {
  // Let stdout drain before exiting (a piped stdout writes asynchronously).
  process.stdout.write('', () => process.exit(code));
});
