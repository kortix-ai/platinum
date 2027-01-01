// The sandbox routes an agent run uses, served by this machine: exec, processes
// and files, with the guest's absolute paths moved under a directory. What it
// leaves out is the sandbox itself (host routing, the egress proxy).
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SandboxRequest } from './guest';

export function localSandbox(root: string, env: Record<string, string>) {
  const procs = new Map<string, { child: ChildProcess; cmd: string[] }>();
  const local = (s: string) => s.replaceAll('/var/lib/platinum', join(root, 'var')).replaceAll('/workspace', join(root, 'workspace'));
  const answer = (status: number, body: unknown) => ({ status, bytes: new TextEncoder().encode(JSON.stringify(body)) });
  let n = 0;
  mkdirSync(join(root, 'workspace'), { recursive: true });

  const request: SandboxRequest = async (method, path, o = {}) => {
    const json = o.json as any;
    const file = o.query?.path === undefined ? '' : local(String(o.query.path));
    if (path === '/exec') {
      const r = spawnSync(json.cmd[0], json.cmd.slice(1).map(local), { env, encoding: 'utf8' });
      return answer(200, { result: { exit_code: r.status, stdout: r.stdout, stderr: r.stderr } });
    }
    if (path === '/processes' && method === 'POST') {
      const child = spawn(json.cmd[0], json.cmd.slice(1).map(local), { env, detached: true, stdio: ['pipe', 'ignore', 'inherit'] });
      const handle = `p_${String(++n).padStart(16, '0')}`;
      procs.set(handle, { child, cmd: json.cmd });
      return answer(201, { handle, pid: child.pid });
    }
    if (path === '/processes') {
      return answer(200, { procs: [...procs].map(([handle, p]) => ({ handle, cmd: p.cmd, running: p.child.exitCode === null && p.child.signalCode === null })) });
    }
    const proc = /^\/processes\/(p_\d+)(\/stdin)?$/.exec(path);
    if (proc) {
      const p = procs.get(proc[1]!);
      if (!p) return answer(404, { error: 'no such process', code: 'process_not_found' });
      if (method === 'DELETE') { try { process.kill(-p.child.pid!, 'SIGKILL'); } catch { /* gone */ } return answer(200, {}); }
      if (p.child.exitCode !== null) return answer(409, { error: 'exited', code: 'process_not_running' });
      p.child.stdin!.write(json.data);
      return answer(200, { written: json.data.length });
    }
    if (path === '/files/list') {
      return existsSync(file) ? answer(200, { entries: readdirSync(file).map((name) => ({ name })) }) : answer(404, { error: 'no such file or directory' });
    }
    if (path === '/files' && method === 'PUT') {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, local(new TextDecoder().decode(o.bytes)));
      return answer(200, {});
    }
    if (path === '/files') {
      if (!existsSync(file)) return answer(404, { error: 'no such file or directory', code: 'path_not_found' });
      const offset = Number(o.query!.offset);
      return { status: 206, bytes: new Uint8Array(readFileSync(file).subarray(offset, offset + Number(o.query!.limit))) };
    }
    throw new Error(`localSandbox has no ${method} ${path}`);
  };
  const killAll = () => { for (const p of procs.values()) try { process.kill(-p.child.pid!, 'SIGKILL'); } catch { /* gone */ } };
  return { request, killAll };
}
