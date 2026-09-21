// Directory download for `pt volume get` / `pt volume files download`: a
// directory comes down as one streamed tar from GET .../files/archive and is
// piped into the local `tar`. (Uploads are built by the SDK's batch upload.)

import { spawn } from 'node:child_process';

function run(cmd: string, args: string[], opts: { stdin?: ReadableStream<Uint8Array> | null; cwd?: string } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: process.env, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${stderr.trim().slice(0, 500)}`)));
    if (opts.stdin) {
      (async () => {
        const reader = opts.stdin!.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!child.stdin.write(value)) await new Promise((r) => child.stdin.once('drain', r));
          }
          child.stdin.end();
        } catch (error) { child.kill(); reject(error); }
      })();
    } else child.stdin.end();
  });
}

/** Extract a streamed tar into `dest`. */
export function extractTar(stream: ReadableStream<Uint8Array> | null, dest: string): Promise<void> {
  return run('tar', ['-xf', '-', '-C', dest], { stdin: stream });
}
