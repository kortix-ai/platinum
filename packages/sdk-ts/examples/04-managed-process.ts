// Start something that OUTLIVES the call that started it, then tail it.
//
// `exec()` SIGKILLs its process group when the RPC returns, which is why
// example 03 has to daemonize its server with `setsid` and then loses both its
// output and its exit code. A managed process is owned by the guest agent's
// registry instead: it keeps running, its output accumulates in a ring buffer,
// and every read is by absolute byte offset — so the tail below survives a
// dropped connection without re-reading or losing a window.
//
//   PT_API_URL=… PT_TOKEN=… bun examples/04-managed-process.ts

import { Platinum, isManagedProcessesUnsupported } from '../src/index';

const dn = new Platinum({ token: process.env.PT_TOKEN!, url: process.env.PT_API_URL });

const sbx = await dn.sandboxes.create({ template: 'pt-base' }, { waitForRunning: true });
console.log('created', sbx.id);

try {
  const p = await sbx.process.start({
    cmd: ['sh', '-c', 'for i in 1 2 3 4 5; do echo "tick $i"; sleep 1; done; echo done >&2; exit 7'],
  });
  console.log('started', p.handle, 'pid', p.pid);

  // The handle is all you need to reconnect — persist it and a fresh process on
  // another machine can pick the same stream up from the offset it last saw.
  for await (const ev of p.stream()) {
    if (ev.type === 'stdout')    process.stdout.write(ev.text);
    if (ev.type === 'stderr')    process.stderr.write(ev.text);
    // A hole in the log, printed where it happened rather than silently
    // concatenated away: the ring buffer evicted these bytes before we read them.
    if (ev.type === 'gap')       console.log(`… ${ev.dropped} bytes dropped …`);
    if (ev.type === 'reconnect') console.log(`… resuming at ${ev.stdout_offset} (${ev.reason}) …`);
    if (ev.type === 'exit')      console.log('exit_code', ev.exit_code);
  }

  // Exited records stay readable for the retention window (10 min by default),
  // so a client that was offline at the exit still gets the status and the tail.
  console.log('still listed:', (await sbx.process.list()).map((r) => `${r.handle} running=${r.running}`));
} catch (e) {
  if (isManagedProcessesUnsupported(e)) {
    console.error('this template\'s in-VM agent predates managed processes — rebuild it, or use sbx.exec()');
  } else throw e;
} finally {
  await sbx.delete();
  console.log('deleted', sbx.id);
}
