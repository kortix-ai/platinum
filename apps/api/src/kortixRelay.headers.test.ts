import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Execute the actual checked-in service's Bun argv, not an in-process Headers
// object: Bun rejects oversized headers before the application sees them.
for (const unit of ['platinum-control-plane.service','platinum-control-plane@.service']) {
  test(`${unit} admits 65536-byte relay metadata and refuses over128KiB`, async () => {
    const source = readFileSync(resolve(import.meta.dir,'../../../infra/systemd',unit),'utf8');
    const exec = source.split('\n').find(s=>s.startsWith('ExecStart='));
    if (!exec) throw new Error('missing ExecStart');
    const args = exec.slice('ExecStart='.length).split(' ').slice(1);
    const script = 'const s=Bun.serve({hostname:"127.0.0.1",port:0,fetch:r=>new Response(String(r.headers.get("x-kortix-relay-meta")?.length))});console.log(s.port);';
    const proc=Bun.spawn([process.execPath,...args.slice(0,args.indexOf('run')),'-e',script],{stdout:'pipe',stderr:'pipe'});
    const reader=proc.stdout.getReader();
    try {
      const first=await reader.read(); const port=Number(new TextDecoder().decode(first.value).trim());
      expect(port).toBeGreaterThan(0);
      const good=await fetch(`http://127.0.0.1:${port}`,{headers:{'x-kortix-relay-meta':'x'.repeat(65536)}});
      expect(good.status).toBe(200);expect(await good.text()).toBe('65536');
      const bad=await fetch(`http://127.0.0.1:${port}`,{headers:{'x-kortix-relay-meta':'x'.repeat(131073)}});
      expect(bad.status).toBe(431);
    } finally { proc.kill(); await proc.exited; reader.releaseLock(); }
  });
}
