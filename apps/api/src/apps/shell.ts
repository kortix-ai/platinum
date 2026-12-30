// GET /v1/apps/:id/shell: a shell in one of the VMs that serve an app, over a WebSocket.
//
// The way to the guest is the one of a sandbox's terminal (server.ts), and so are its limits. An app's own is here: what
// the caller is told, and when it ends. A sandbox's terminal ends with the sandbox. An app goes on in another VM, and a
// shell that is left in the one before would show, and change, what no visitor sees any more. It also ends when
// whoever opened it may open no other (apps/shellAccess.ts).
//
// A binary message is the terminal's bytes, either way. A text message from us is one JSON object:
//   {"type":"opened","vm":…,"other_vms":0,"deployment":…,"release":12}   before all else
//   {"type":"ended","reason":"replaced","release":13}                    after all else, unless the shell itself ended
import { eq } from 'drizzle-orm';
import { appsEnabled } from '../config';
import { dbGlobal } from '../db/global';
import { apps } from './schema';
import { servingVms } from './serving';
import { mayStillOpen, type Opener } from './shellAccess';
import { sleepMinutesOf } from './sleep';

export type AppShell = { app: string; vm: string; others: number; deployment: string | null; release: number | null; opener: Opener };
export type ShellEnd = { reason: 'deleted' | 'access' | 'stopped' | 'replaced' | 'vm_replaced' | 'sleeping' | 'vm_down'; release?: number };

const LOOK_MS = 5_000;
/** How long a caller whose shell is over waits to hear why. */
const LAST_LOOK_MS = 3_000;

/** Why the shell is over: its VM is not the app's any more, or who opened it may not. Null while neither. */
export async function shellEnd(s: AppShell): Promise<ShellEnd | null> {
  const [app] = await dbGlobal.select().from(apps).where(eq(apps.id, s.app)).limit(1);
  if (!app || app.deletedAt) return { reason: 'deleted' };
  // Without Apps the organization opens no other either: /v1/apps is a 404 to it.
  if (!appsEnabled(app.orgId) || !await mayStillOpen(s.opener, app.orgId)) return { reason: 'access' };
  if (app.stoppedAt) return { reason: 'stopped' };
  if (app.currentDeploymentId !== s.deployment) return { reason: 'replaced', ...(app.currentSeq === null ? {} : { release: app.currentSeq }) };
  const vm = (await servingVms(app)).find((v) => v.id === s.vm);
  if (!vm) return { reason: 'vm_replaced' };
  if (vm.state === 'running') return null;
  return { reason: sleepMinutesOf(app) > 0 && (vm.state === 'stopped' || vm.state === 'stopping') ? 'sleeping' : 'vm_down' };
}

type Socket = { data: unknown; send(text: string): unknown; close(code?: number, reason?: string): void };
type Data = { shell?: AppShell; look?: ReturnType<typeof setTimeout>; over?: boolean };

const end = (ws: Socket, e: ShellEnd) => {
  (ws.data as Data).over = true;
  ws.send(JSON.stringify({ type: 'ended', ...e }));
  ws.close(1000, e.reason);
};

/** Of a socket that has just opened: say what it is of, and look from now on whether it still is. Not a shell of an app: nothing. */
export function shellOpened(ws: Socket): void {
  const d = ws.data as Data, s = d.shell;
  if (!s) return;
  ws.send(JSON.stringify({ type: 'opened', vm: s.vm, other_vms: s.others, deployment: s.deployment, release: s.release }));
  const look = async () => {
    // A database that does not answer ends nobody's shell.
    const e = await shellEnd(s).catch(() => null);
    if (d.over) return;
    if (e) end(ws, e); else d.look = setTimeout(look, LOOK_MS);
  };
  d.look = setTimeout(look, LOOK_MS);
}

/** The guest's side has ended: the shell by itself, or with its VM. True when the socket is closed already, and was told why if there is a reason. */
export async function shellCutOff(ws: Socket): Promise<boolean> {
  const d = ws.data as Data;
  if (!d.shell || d.over) return !!d.over;
  // Not known in time: closed as a shell that ended by itself.
  const e = await Promise.race([shellEnd(d.shell).catch(() => null), Bun.sleep(LAST_LOOK_MS).then(() => null)]);
  if (e && !d.over) end(ws, e);
  return !!d.over;
}

/** The socket is closed. */
export function shellClosed(data: unknown): void {
  const d = data as Data | null;
  if (!d?.shell) return;
  d.over = true;
  clearTimeout(d.look);
}
