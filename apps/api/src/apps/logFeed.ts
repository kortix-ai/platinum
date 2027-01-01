// Tells the telemetry process which VMs run apps, whose they are and which
// secrets their lines may hold (telemetry/logReader.ts reads them).
//
// Every few seconds the region leader sends the whole list, in parts of a few
// thousand, so a VM that is not on it is read no more, and a leader that stops
// sending has its process stop reading. All of it comes from this region's own tables. Secrets go over a
// socket only root can open, once for each release that process has not seen, and
// are kept in memory there.
//
// Nothing waits for it. It is one query for each part, over VMs that run, and none
// at all where no store is configured.
import { type SQL, and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, sandboxes } from '../db/schema';
import { hostDialIp } from '../invmAgent';
import { myDatacenters } from '../regions';
import type { FeedVm, Secrets } from '../telemetry/logReader';
import { handOver } from '../telemetry/client';
import { LAST_MS, MiB } from '../telemetry/limits';
import { LAST_LINES, LOG_FEED, type LastLines, type LogFeed, type LogFeedAnswer } from '../telemetry/logs';
import { VSOCK_PROXY_PORT_EXPORT } from '../vsockTls';
import { releaseSecrets } from './env';
import { appDeployments, appVms } from './schema';

export const FEED_EVERY_MS = 5_000;
/** VMs in one part of the list. Under 2 MiB, and about as many as the process can look at in ten seconds: with more, each is looked at less often. */
const PART = 5_000;
/** Releases whose secrets go with one feed, and their size: with the list it stays under FEED_BYTES. The next feed brings the others. */
const MAX_RELEASES = 200, MAX_SECRETS = 4 * MiB;

/** The VMs of apps that run in this region, by id, from the one after `after` on. A release command's VM is none: its output is the release's log. */
export async function vmsToRead(after = '', limit = PART): Promise<FeedVm[]> {
  const dcs = myDatacenters();
  const which = and(gt(sandboxes.id, after), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt), dcs ? inArray(hosts.region, dcs) : undefined);
  return (await vmsWhere(which, limit)).map((r) => r.vm);
}
async function vmsWhere(which: SQL | undefined, limit = 1): Promise<{ vm: FeedVm; runs: boolean }[]> {
  const rows = await db.select({
    sandbox: sandboxes.id, org: appDeployments.orgId, app: appVms.appId, release: appDeployments.seq, deployment: appDeployments.id,
    started: sql<string>`coalesce(${sandboxes.startedAt}, ${sandboxes.createdAt})::text`, leaving: sql<boolean>`${appVms.state} = 'draining'`, state: sandboxes.state,
    public_ip: hosts.publicIp, internal_ip: hosts.internalIp, proxy_via: sql<string | null>`${hosts}.proxy_via`,
  }).from(appVms)
    .innerJoin(appDeployments, and(eq(appDeployments.id, appVms.deploymentId), eq(appDeployments.appId, appVms.appId)))
    // The VM's own org as well: a row that names another org's VM is not read.
    .innerJoin(sandboxes, and(eq(sandboxes.id, appVms.sandboxId), eq(sandboxes.orgId, appDeployments.orgId)))
    .innerJoin(hosts, eq(hosts.id, sandboxes.hostId))
    .where(which).orderBy(sandboxes.id).limit(limit);
  return rows.map(({ public_ip, internal_ip, proxy_via, state, ...vm }) => {
    const ip = hostDialIp({ public_ip, internal_ip, proxy_via });
    return { vm: { ...vm, host: ip ? `https://${ip}:${VSOCK_PROXY_PORT_EXPORT}` : null }, runs: state === 'running' };
  });
}

/** What the lines of these releases may hold and must not show. null for one that cannot be decrypted. */
export async function secretsFor(deployments: string[]): Promise<Secrets> {
  if (!deployments.length) return {};
  const rows = await db.select({ id: appDeployments.id, buildEnv: appDeployments.buildEnv, envSnapshot: appDeployments.envSnapshot, source: appDeployments.source })
    .from(appDeployments).where(inArray(appDeployments.id, deployments.slice(0, MAX_RELEASES)));
  const out: Secrets = {};
  let size = 0;
  for (const d of rows) {
    const secrets = releaseSecrets(d), more = secrets ? Buffer.byteLength(JSON.stringify(secrets)) : 0;
    if (size && size + more > MAX_SECRETS) break;
    out[d.id] = secrets; size += more;
  }
  return out;
}

/** One round: every VM once, and after each part the secrets the process says it lacks. One that breaks off leaves out nobody: the next begins anew. */
export async function feedLogs(send: (feed: LogFeed) => Promise<LogFeedAnswer>, part = PART): Promise<void> {
  for (let after = '', first = true, last = false; !last; first = false) {
    const vms = await vmsToRead(after, part);
    last = vms.length < part;
    after = vms.at(-1)?.sandbox ?? after;
    const { need } = await send({ vms, page: { first, last } });
    if (need.length) await send({ vms: [], secrets: await secretsFor(need), page: { first: false, last: false } });
  }
}

/** To the telemetry process beside this one. */
export async function toProcess<T>(route: string, what: object, timeoutMs: number): Promise<T> {
  const res = await handOver(route, Buffer.from(JSON.stringify(what)), { timeoutMs });
  if (!res) throw new Error('the telemetry process cannot be reached');
  if (!res.ok) { await res.body?.cancel(); throw new Error(`the telemetry process answered HTTP ${res.status}`); }
  return await res.json() as T;
}

/**
 * A VM is about to be deleted, or stopped so that it boots anew: have what it printed last read first. It ends within
 * LAST_MS whatever is slow or dead, and never throws. Only a failed release's VM is worth waiting for: its last lines
 * say why. Everyone else goes on at once, and the read races with the VM's end.
 */
export async function lastLines(sandboxId: string): Promise<void> {
  if (!process.env.PT_TELEMETRY_WRITE_URL) return;
  const read = (async () => {
    const [at] = await vmsWhere(eq(sandboxes.id, sandboxId));
    if (!at) return;
    const secrets = (await secretsFor([at.vm.deployment]))[at.vm.deployment] ?? null;
    await toProcess(LAST_LINES, { ...at, secrets } satisfies LastLines, LAST_MS);
  })().catch((e) => console.warn(`[apps] the last lines of ${sandboxId}: ${`${e?.message ?? e}`.slice(0, 200)}`));
  await Promise.race([read, Bun.sleep(LAST_MS)]);
}

export function startLogFeed(isLeader: () => boolean): void {
  if (!process.env.PT_TELEMETRY_WRITE_URL) return;
  let feeding = false, said = '';
  setInterval(() => {
    if (feeding || !isLeader()) return;
    feeding = true;
    void feedLogs((feed) => toProcess(LOG_FEED, feed, FEED_EVERY_MS)).then(() => { said = ''; }, (e) => {
      // The process restarts, or is not there: the logs wait in the VMs. Once for each fault.
      const why = `${e?.message ?? e}`.slice(0, 200);
      if (why !== said) console.warn(`[apps] log feed: ${said = why}`);
    }).finally(() => { feeding = false; });
  }, FEED_EVERY_MS).unref();
}
