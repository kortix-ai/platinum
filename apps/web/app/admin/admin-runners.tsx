'use client';

// runners → live / orgs / abuse: the CI runners across every org, for operators.
//
// Read:  GET  /internal/admin/runners/live.json              (health, live VMs, queue, spawn failures)
//        GET  /internal/admin/runners/orgs.json?range=7d     (usage per org)
// Write: POST /internal/admin/runners/vms/:key/stop          (behind a confirm, with a reason)
//        POST /internal/admin/runners/jobs/:org/:job/resync  (re-read one job from GitHub)
// Abuse: GET  /internal/admin/runners/abuse.json             (flags, fork refusals)
//        POST /internal/admin/runners/abuse/:id/review       (confirmed | dismissed)
// Cache: GET  /internal/admin/runners/cache-storage.json[?org=]   (the shared runner cache: every org, or one)
//        PUT|DELETE /internal/admin/runners/cache-storage/:org/policy   (an org's retention)
//
// API: apps/api/src/api/adminRunners.ts. Typed JSX like admin-card-links.tsx.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Pulse as Activity, Warning as AlertTriangle, ArrowLeft, Check, Clock, Database, HardDrive, ArrowClockwise as RefreshCw, ArrowClockwise as RotateCw, HardDrives as Server, ShieldWarning as ShieldAlert, Square, WebhooksLogo as Webhook, X } from '@phosphor-icons/react';
import {
  FLAG_KINDS, RANGES, dur, durablePct, fmtBytes, healthTones, isAbuseReport, isCacheOrgState, isCacheOverview, isLiveReport, isOrgsReport,
  orgLabel, pct, since, sinceMs, sortFlags, usd, visibleVms,
  type AbuseReport, type CacheNode, type CacheOrgState, type CacheOverview, type LiveReport, type OrgsReport, type RunnersRange, type Tone,
} from '@/lib/runners-admin';

type ApiFetch = (path: string, token: string, opts?: RequestInit) => Promise<Response>;
type Prompt = (props: { title: string; subtitle?: string; label?: string; body?: string; placeholder?: string; confirmLabel?: string }) => Promise<string | null>;

interface Props {
  token: string;
  view: 'live' | 'orgs' | 'abuse' | 'cache';
  apiFetch: ApiFetch;
  uiPrompt: Prompt;
}

const LIVE_POLL_MS = 10_000;
const ORGS_POLL_MS = 60_000;
const TONE: Record<Tone, string> = { ok: 'text-emerald-400', warn: 'text-amber-400', bad: 'text-red-400' };
const STATE_BADGE: Record<string, string> = { busy: 'b-run', idle: 'b-stop', booting: 'b-mut', creating: 'b-mut', reaping: 'b-mut' };

function usePoll<T>(path: string, token: string, ms: number, apiFetch: ApiFetch, guard: (v: unknown) => v is T) {
  const [state, setState] = useState<{ path: string; data: T | null; err: string | null }>({ path, data: null, err: null });
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!path) return;
    const mine = ++seq.current;
    try {
      const r = await apiFetch(path, token);
      const body = await r.json().catch(() => null);
      if (mine !== seq.current) return;
      if (!r.ok) throw new Error((body as any)?.error ?? `HTTP ${r.status}`);
      if (!guard(body)) throw new Error('unexpected response shape');
      setState({ path, data: body, err: null });
    } catch (e) {
      if (mine !== seq.current) return;
      setState((s) => ({ path, data: s.path === path ? s.data : null, err: e instanceof Error ? e.message : String(e) }));
    }
  }, [path, token, apiFetch, guard]);
  useEffect(() => {
    void load();
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, ms);
    window.addEventListener('pt:admin-refresh', load);
    return () => { seq.current++; clearInterval(t); window.removeEventListener('pt:admin-refresh', load); };
  }, [load, ms]);
  const current = state.path === path ? state : { path, data: null, err: null };
  return { ...current, reload: load };
}

function Th({ children, num = false, title }: { children?: ReactNode; num?: boolean; title?: string }) {
  return <th className={`whitespace-nowrap ${num ? 'text-right' : ''}`} title={title}>{children}</th>;
}
function Num({ children, dim = false, className = '' }: { children: ReactNode; dim?: boolean; className?: string }) {
  return <td className={`whitespace-nowrap text-right tabular-nums ${dim ? 'text-zinc-500' : 'text-zinc-300'} ${className}`}>{children}</td>;
}
function Section({ icon, title, right, children }: { icon?: ReactNode; title: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-b border-zinc-800 last:border-b-0">
      <div className="flex items-center gap-2 px-4 py-2 text-[11px] uppercase tracking-wider text-zinc-500">
        {icon}<span>{title}</span><span className="ml-auto normal-case tracking-normal">{right}</span>
      </div>
      {children}
    </section>
  );
}
const Empty = ({ children }: { children: ReactNode }) => <div className="px-4 pb-4 text-xs text-zinc-500">{children}</div>;

function Stat({ icon, label, value, tone, title }: { icon: ReactNode; label: string; value: ReactNode; tone: Tone; title: string }) {
  return (
    <div className="flex min-w-[11rem] flex-1 items-center gap-3 px-4 py-3" title={title}>
      <span className={TONE[tone]}>{icon}</span>
      <div>
        <div className="text-[11px] text-zinc-500">{label}</div>
        <div className={`text-sm tabular-nums ${TONE[tone]}`}>{value}</div>
      </div>
    </div>
  );
}

function LiveView({ r, now, act, busy }: { r: LiveReport; now: number; act: (kind: 'stop' | 'resync', a: string, b?: string) => void; busy: string | null }) {
  const [f, setF] = useState<{ org?: string; state?: string; pool?: string }>({});
  const vms = useMemo(() => visibleVms(r.vms.live, f), [r, f]);
  const tones = healthTones(r, now);
  const h = r.health;
  const orgs = useMemo(() => [...new Map(r.vms.live.map((v) => [v.org_id, orgLabel(v)])).entries()], [r]);
  const chip = (key: 'state' | 'pool', c: { key: string; n: number }) => (
    <button key={`${key}:${c.key}`} type="button" onClick={() => setF((x) => ({ ...x, [key]: x[key] === c.key ? undefined : c.key }))}
      className={`badge ${f[key] === c.key ? 'b-run' : 'b-mut'}`}>{c.key} {c.n}</button>
  );
  return (
    <>
      <div className="flex flex-wrap divide-x divide-zinc-800 border-b border-zinc-800">
        <Stat icon={<AlertTriangle size={16} />} label={`spawn failures, last ${Math.round(h.window_ms / 60_000)} min`} tone={tones.spawns}
          value={<>{h.spawn_failures} of {h.spawns} <span className="text-zinc-500">({pct(h.spawn_failure_rate)})</span></>}
          title={`${h.refusals} job(s) refused a machine (label the org cannot run) in the same window`} />
        <Stat icon={<Clock size={16} />} label="queue time p90" tone={tones.queue} value={dur(h.queue_p90_ms)}
          title={`over ${h.queue_samples} jobs: started in the window, or still queued`} />
        <Stat icon={<Webhook size={16} />} label="last webhook delivery" tone={tones.webhooks} value={since(h.webhooks.last_at, now)}
          title={`${h.webhooks.last_hour} in the last hour, ${h.webhooks.last_day} in the last day: ${h.webhooks.by_kind.map((k) => `${k.kind} ${k.n}`).join(', ') || 'none'}`} />
        <Stat icon={<Activity size={16} />} label="live runner VMs" tone="ok" value={r.vms.live.length}
          title={r.vms.by_state.map((s) => `${s.key} ${s.n}`).join(', ')} />
      </div>

      <Section title={`runner VMs · ${vms.length}`} right={
        <div className="flex flex-wrap items-center gap-1">
          {r.vms.by_state.map((c) => chip('state', c))}
          {r.vms.by_pool.length > 1 && r.vms.by_pool.map((c) => chip('pool', c))}
          {orgs.length > 1 && (
            <select className="ml-2 bg-zinc-950 text-xs text-zinc-300" value={f.org ?? ''} aria-label="filter by org"
              onChange={(e) => setF((x) => ({ ...x, org: e.target.value || undefined }))}>
              <option value="">every org</option>
              {orgs.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          )}
        </div>
      }>
        {vms.length === 0 ? <Empty>no live runner VMs</Empty> : (
          <div className="table-scroll" role="region" aria-label="runner VMs" tabIndex={0}>
            <table className="w-full text-xs data-table">
              <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
                <Th>org</Th><Th>repo</Th><Th>label</Th><Th>state</Th><Th>pool</Th><Th num>age</Th><Th>job</Th><Th>sandbox</Th><Th>why</Th><Th />
              </tr></thead>
              <tbody className="divide-y divide-zinc-900">
                {vms.map((v) => (
                  <tr key={v.key}>
                    <td className="max-w-[12rem] truncate text-zinc-200" title={v.org_id}>{orgLabel(v)}</td>
                    <td className="max-w-[14rem] truncate text-zinc-300" title={v.runner_name}>{v.repo}</td>
                    <td className="whitespace-nowrap font-mono text-[11px] text-zinc-400">{v.label}</td>
                    <td className="whitespace-nowrap">
                      <span className={`badge ${STATE_BADGE[v.state] ?? 'b-mut'}`}>{v.state}</span>
                      {v.stuck && <span className="ml-2 text-amber-400" title="stuck">{v.stuck}</span>}
                    </td>
                    <td className="whitespace-nowrap text-zinc-400">{v.pool}</td>
                    <Num>{dur(v.age_ms)}</Num>
                    <td className="whitespace-nowrap font-mono text-[11px] text-zinc-400">{v.job_id ?? '—'}</td>
                    <td className="whitespace-nowrap font-mono text-[11px] text-zinc-500" title={v.host_id ?? ''}>
                      {v.sandbox_id ? `${v.sandbox_id.slice(0, 14)} · ${v.sandbox_state ?? 'missing'}` : 'not created yet'}
                    </td>
                    <td className="max-w-[14rem] truncate text-zinc-500" title={v.reason ?? ''}>{v.reason ?? v.spawn_why ?? '—'}</td>
                    <td className="whitespace-nowrap text-right">
                      {v.state !== 'reaping' && (
                        <button type="button" className="btn-ghost text-xs" disabled={busy === v.key} onClick={() => act('stop', v.key)}
                          title="move it to reaping: the controller deregisters the runner and deletes its sandbox">
                          <Square size={12} className="inline" /> stop
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title={`queued jobs · ${r.queue.length}`} right="oldest first, the last 24 h">
        {r.queue.length === 0 ? <Empty>nothing waiting for a runner</Empty> : (
          <div className="table-scroll" role="region" aria-label="queued jobs" tabIndex={0}>
            <table className="w-full text-xs data-table">
              <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
                <Th>org</Th><Th>repo</Th><Th>job</Th><Th>label</Th><Th>status</Th><Th num>waiting</Th><Th>seen via</Th><Th>refused</Th><Th />
              </tr></thead>
              <tbody className="divide-y divide-zinc-900">
                {r.queue.map((j) => (
                  <tr key={`${j.org_id}:${j.job_id}`}>
                    <td className="max-w-[12rem] truncate text-zinc-200" title={j.org_id}>{orgLabel(j)}</td>
                    <td className="max-w-[14rem] truncate text-zinc-300">{j.repo}</td>
                    <td className="max-w-[16rem] truncate text-zinc-300" title={`${j.workflow ?? ''} · job ${j.job_id} · run ${j.run_id}`}>
                      {j.html_url ? <a href={j.html_url} target="_blank" rel="noreferrer" className="hover:underline">{j.name}</a> : j.name}
                    </td>
                    <td className="whitespace-nowrap font-mono text-[11px] text-zinc-400">{j.label}</td>
                    <td className="whitespace-nowrap text-zinc-400">{j.status}</td>
                    <Num className={j.age_ms > 5 * 60_000 ? '!text-amber-400' : ''}>{dur(j.age_ms)}</Num>
                    <td className="whitespace-nowrap text-zinc-500">{j.seen_via ?? '—'}</td>
                    <td className="max-w-[16rem] truncate text-amber-400/80" title={j.refusal ?? ''}>{j.refusal ?? ''}</td>
                    <td className="whitespace-nowrap text-right">
                      <button type="button" className="btn-ghost text-xs" disabled={busy === `${j.org_id}:${j.job_id}`}
                        onClick={() => act('resync', j.org_id, j.job_id)}
                        title="re-read the job from GitHub: settles a job GitHub already finished, wakes the controller for one still queued">
                        <RotateCw size={12} className="inline" /> resync
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title="spawn failures · last 24 h" right={`${r.failures.length} shown`}>
        {r.failure_reasons.length === 0 ? <Empty>no spawn failures</Empty> : (
          <div className="table-scroll" role="region" aria-label="spawn failures" tabIndex={0}>
            <table className="w-full text-xs data-table">
              <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left"><Th>reason</Th><Th num>times</Th><Th num>orgs</Th><Th>latest</Th></tr></thead>
              <tbody className="divide-y divide-zinc-900">
                {r.failure_reasons.map((x) => (
                  <tr key={x.reason}>
                    <td className="max-w-[36rem] truncate text-zinc-300" title={x.reason}>{x.reason}</td>
                    <Num>{x.n}</Num><Num>{x.orgs}</Num>
                    <td className="whitespace-nowrap text-zinc-500">{since(x.last_at, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <table className="mt-2 w-full text-xs data-table">
              <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left"><Th>when</Th><Th>org</Th><Th>repo</Th><Th>label</Th><Th num title="0: the job was refused a machine, no spawn tried">attempts</Th><Th>reason</Th></tr></thead>
              <tbody className="divide-y divide-zinc-900">
                {r.failures.map((x) => (
                  <tr key={x.id}>
                    <td className="whitespace-nowrap text-zinc-500">{since(x.failed_at, now)}</td>
                    <td className="max-w-[12rem] truncate text-zinc-200" title={x.org_id}>{orgLabel(x)}</td>
                    <td className="max-w-[14rem] truncate text-zinc-300">{x.repo}</td>
                    <td className="whitespace-nowrap font-mono text-[11px] text-zinc-400">{x.label}</td>
                    <Num dim={x.attempts === 0}>{x.attempts}</Num>
                    <td className="max-w-[30rem] truncate text-zinc-400" title={x.reason}>{x.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </>
  );
}

function OrgsView({ r, now }: { r: OrgsReport; now: number }) {
  if (r.orgs.length === 0) return <Empty>no org has runners in this range</Empty>;
  return (
    <div className="table-scroll" role="region" aria-label="runner usage per org" tabIndex={0}>
      <table className="w-full text-xs data-table">
        <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
          <Th>org</Th><Th num title="enabled of granted">repos</Th><Th num>live VMs</Th><Th num>jobs</Th><Th num>failed</Th>
          <Th num title="finished jobs, started to completed">job min</Th><Th num>vCPU min</Th><Th num title="job minutes at the catalog list price">list $</Th>
          <Th num title="runner VM lifetime in the range, boot and idle included">VM min</Th>
          <Th num title="started jobs that ran on our runners">queue p90</Th>
          <Th num title="spawns that failed · jobs refused a machine">failures · refused</Th>
          <Th>last delivery</Th><Th>last job</Th>
        </tr></thead>
        <tbody className="divide-y divide-zinc-900">
          {r.orgs.map((o) => (
            <tr key={o.org_id}>
              <td className="max-w-[14rem] truncate text-zinc-200" title={o.org_id}>
                {orgLabel(o)}
                {o.installations === 0 && <span className="ml-2 badge b-mut">no installation</span>}
                {o.installations_suspended > 0 && <span className="ml-2 badge b-stop">suspended at GitHub</span>}
              </td>
              <Num dim={o.repos_enabled === 0}>{o.repos_enabled} / {o.repos}</Num>
              <Num dim={o.live_vms === 0}>{o.live_vms}</Num>
              <Num dim={o.jobs === 0}>{o.jobs}</Num>
              <Num dim={o.failed === 0}>{o.failed}</Num>
              <Num>{o.job_minutes.toFixed(1)}</Num>
              <Num dim>{o.vcpu_minutes.toFixed(0)}</Num>
              <Num>{usd(o.list_usd)}</Num>
              <Num dim>{o.vm_minutes.toFixed(1)}</Num>
              <Num dim>{dur(o.queue_p90_ms)}</Num>
              <Num dim={o.spawn_failures + o.refusals === 0} className={o.spawn_failures > 0 ? '!text-amber-400' : ''}>{o.spawn_failures} · {o.refusals}</Num>
              <td className="whitespace-nowrap text-zinc-500">{since(o.last_delivery_at, now)}</td>
              <td className="whitespace-nowrap text-zinc-500">{since(o.last_job_at, now)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AbuseView({ r, now, act, busy }: { r: AbuseReport; now: number; act: (kind: 'stop' | 'review', a: string, b?: string) => void; busy: string | null }) {
  const flags = sortFlags(r.flags);
  return (
    <>
      <Section icon={<ShieldAlert size={12} />} title={`flags · ${flags.filter((f) => !f.reviewed_at).length} open`} right="open first; reviewed ones for 30 days">
        {flags.length === 0 ? <Empty>no flags</Empty> : (
          <div className="table-scroll" role="region" aria-label="abuse flags" tabIndex={0}>
            <table className="w-full text-xs data-table">
              <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
                <Th>flagged</Th><Th>org</Th><Th>kind</Th><Th>repo</Th><Th>what the guard saw</Th><Th>VM</Th><Th>review</Th>
              </tr></thead>
              <tbody className="divide-y divide-zinc-900">
                {flags.map((f) => (
                  <tr key={f.id} className={f.reviewed_at ? 'opacity-60' : ''}>
                    <td className="whitespace-nowrap text-zinc-500">{since(f.flagged_at, now)}</td>
                    <td className="max-w-[12rem] truncate text-zinc-200" title={f.org_id}>
                      {orgLabel(f)}{f.org_suspended && <span className="ml-2 badge b-stop">suspended</span>}
                    </td>
                    <td><span className={`badge ${f.kind === 'cpu' ? 'b-stop' : 'b-mut'}`} title={FLAG_KINDS[f.kind] ?? f.kind}>{f.kind}</span></td>
                    <td className="max-w-[14rem] truncate text-zinc-300" title={`${f.label}${f.job_id ? ` · job ${f.job_id}` : ''}`}>{f.repo}</td>
                    <td className="max-w-[28rem] truncate text-zinc-400" title={f.detail}>{f.detail}</td>
                    <td className="whitespace-nowrap font-mono text-[11px] text-zinc-500">
                      {f.vm_state ?? 'gone'}
                      {f.vm_state && !['reaping', 'done', 'failed'].includes(f.vm_state) && (
                        <button type="button" className="btn-ghost ml-2 text-xs" disabled={busy === f.sandbox_id} onClick={() => act('stop', f.sandbox_id)}>
                          <Square size={12} className="inline" /> stop
                        </button>
                      )}
                    </td>
                    <td className="whitespace-nowrap">
                      {f.reviewed_at ? <span className="text-zinc-500">{f.resolution} · {since(f.reviewed_at, now)}</span> : (
                        <>
                          <button type="button" className="btn-ghost text-xs" disabled={busy === f.id} onClick={() => act('review', f.id, 'confirmed')}
                            title="it was abuse: suspend the org from orgs → flags if it should stop running"><Check size={12} className="inline" /> confirm</button>
                          <button type="button" className="btn-ghost text-xs" disabled={busy === f.id} onClick={() => act('review', f.id, 'dismissed')}>
                            <X size={12} className="inline" /> dismiss</button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <Section title="fork pull requests refused · last 24 h" right="public repositories only; limits.org_overrides[org].runnerForkPrs allows them">
        {r.fork_refusals.length === 0 ? <Empty>none refused</Empty> : (
          <div className="table-scroll" role="region" aria-label="fork refusals" tabIndex={0}>
            <table className="w-full text-xs data-table">
              <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left"><Th>org</Th><Th num>jobs refused</Th><Th num>repos</Th><Th>latest</Th></tr></thead>
              <tbody className="divide-y divide-zinc-900">
                {r.fork_refusals.map((x) => (
                  <tr key={x.org_id}>
                    <td className="max-w-[14rem] truncate text-zinc-200" title={x.org_id}>{orgLabel(x)}</td>
                    <Num>{x.refused}</Num><Num>{x.repos}</Num>
                    <td className="whitespace-nowrap text-zinc-500">{since(x.last_at, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </>
  );
}

// Shared runner cache: saves land on a cache node's disk, then upload to
// object storage; uploaded entries survive losing any node.
function CacheStats({ t, now, retention }: { t: CacheOverview['totals']; now: number; retention?: ReactNode }) {
  return (
    <div className="flex flex-wrap border-b border-zinc-800">
      <Stat icon={<Database size={14} />} label="entries" value={`${t.entries} · ${fmtBytes(t.bytes)}`} tone="ok" title="committed entries and their size" />
      <Stat icon={<HardDrive size={14} />} label="durable" value={`${fmtBytes(t.durableBytes)} · ${durablePct(t.durableBytes, t.bytes)}`} tone="ok"
        title="in object storage: survives losing any cache node" />
      <Stat icon={<AlertTriangle size={14} />} label="not uploaded" value={t.pendingEntries ? `${t.pendingEntries} · ${fmtBytes(t.pendingBytes)}` : '0'}
        tone={t.pendingEntries ? 'warn' : 'ok'} title={t.oldestPendingAt ? `oldest ${sinceMs(t.oldestPendingAt, now)}` : 'nothing at risk'} />
      {retention}
    </div>
  );
}

function CacheNodes({ nodes, now }: { nodes: CacheNode[]; now: number }) {
  return (
    <Section icon={<Server size={12} />} title="cache nodes">
      {nodes.length === 0 ? <Empty>no node holds an entry</Empty> : (
        <div className="table-scroll" role="region" aria-label="entries per cache node" tabIndex={0}>
          <table className="w-full text-xs data-table">
            <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
              <Th>node</Th><Th num>saved here</Th><Th num>not uploaded</Th><Th num>oldest</Th><Th>last upload error</Th>
            </tr></thead>
            <tbody className="divide-y divide-zinc-900">
              {nodes.map((n) => (
                <tr key={n.node}>
                  <td className="font-mono text-zinc-200">{n.node}</td>
                  <Num>{n.entries} · {fmtBytes(n.bytes)}</Num>
                  <Num dim={n.pendingEntries === 0} className={n.pendingEntries > 0 ? '!text-amber-400' : ''}>{n.pendingEntries ? `${n.pendingEntries} · ${fmtBytes(n.pendingBytes)}` : '0'}</Num>
                  <Num dim>{sinceMs(n.oldestPendingAt, now)}</Num>
                  <td className="max-w-[24rem] truncate font-mono text-zinc-500" title={n.lastError ?? ''}>{n.lastError ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function CacheOverviewView({ r, now, open }: { r: CacheOverview; now: number; open: (org: string) => void }) {
  if (r.totals.entries === 0) {
    return <Empty>no entries in the shared cache. A cache that keeps its entries on each host (the default) leaves this empty.</Empty>;
  }
  return (
    <>
      <CacheStats t={r.totals} now={now} />
      <CacheNodes nodes={r.nodes} now={now} />
      <Section icon={<Database size={12} />} title="orgs">
        <div className="table-scroll" role="region" aria-label="shared cache per org" tabIndex={0}>
          <table className="w-full text-xs data-table">
            <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
              <Th>org</Th><Th num>entries</Th><Th num>size</Th><Th num>durable</Th><Th num>not uploaded</Th><Th num>retention</Th>
            </tr></thead>
            <tbody className="divide-y divide-zinc-900">
              {r.orgs.map((o) => (
                <tr key={o.orgId}>
                  <td className="max-w-[14rem] truncate">
                    <button type="button" className="text-zinc-200 underline-offset-2 hover:underline" title={o.orgId} onClick={() => open(o.orgId)}>
                      {o.orgName || o.orgId}
                    </button>
                  </td>
                  <Num>{o.entries}</Num>
                  <Num>{fmtBytes(o.bytes)}</Num>
                  <Num dim>{durablePct(o.durableBytes, o.bytes)}</Num>
                  <Num dim={o.pendingEntries === 0} className={o.pendingEntries > 0 ? '!text-amber-400' : ''}>{o.pendingEntries ? fmtBytes(o.pendingBytes) : '0'}</Num>
                  <Num dim>{o.retentionDays ? `${o.retentionDays} d` : 'default'}</Num>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
    </>
  );
}

function CacheOrgView({ r, now, act, busy, back }: { r: CacheOrgState; now: number; act: (kind: 'retention' | 'clear', a: string) => void; busy: string | null; back: () => void }) {
  const p = r.policy;
  return (
    <>
      <div className="flex items-center gap-2 border-b border-zinc-800 px-4 py-2 text-xs">
        <button type="button" className="btn-ghost text-xs" onClick={back}><ArrowLeft size={12} className="inline" /> all orgs</button>
        <span className="font-mono text-zinc-400">{r.orgId}</span>
      </div>
      <CacheStats t={r.totals} now={now} retention={
        <div className="flex min-w-[11rem] flex-1 items-center gap-3 px-4 py-3">
          <Clock size={14} className="text-zinc-400" />
          <div>
            <div className="text-[11px] text-zinc-500">retention</div>
            <div className="text-sm tabular-nums text-zinc-300">{p ? `${p.retentionDays} days` : 'cache default'}</div>
          </div>
          <button type="button" className="btn-ghost ml-auto text-xs" disabled={busy === r.orgId} onClick={() => act('retention', r.orgId)}>set</button>
          {p && <button type="button" className="btn-ghost text-xs" disabled={busy === r.orgId} onClick={() => act('clear', r.orgId)}>default</button>}
        </div>
      } />
      <CacheNodes nodes={r.nodes} now={now} />
      <Section icon={<Database size={12} />} title="repositories">
        {r.repos.length === 0 ? <Empty>no entries for this org</Empty> : (
          <div className="table-scroll" role="region" aria-label="shared cache per repository" tabIndex={0}>
            <table className="w-full text-xs data-table">
              <thead className="bg-zinc-950 text-zinc-500"><tr className="text-left">
                <Th>repository</Th><Th num>entries</Th><Th num>size</Th><Th num>durable</Th><Th num>last used</Th>
              </tr></thead>
              <tbody className="divide-y divide-zinc-900">
                {r.repos.map((x) => (
                  <tr key={x.repoId}>
                    <td className="font-mono text-zinc-200" title={`repository id ${x.repoId}`}>{x.repo ?? `#${x.repoId}`}</td>
                    <Num>{x.entries}</Num>
                    <Num>{fmtBytes(x.bytes)}</Num>
                    <Num dim>{durablePct(x.durableBytes, x.bytes)}</Num>
                    <Num dim>{sinceMs(x.lastUsedAt, now)}</Num>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </>
  );
}

export default function RunnersAdminView({ token, view, apiFetch, uiPrompt }: Props) {
  const [range, setRange] = useState<RunnersRange>('7d');
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const live = usePoll(view === 'live' ? '/internal/admin/runners/live.json' : '', token, LIVE_POLL_MS, apiFetch, isLiveReport);
  const orgs = usePoll(view === 'orgs' ? `/internal/admin/runners/orgs.json?range=${range}` : '', token, ORGS_POLL_MS, apiFetch, isOrgsReport);
  const abuse = usePoll(view === 'abuse' ? '/internal/admin/runners/abuse.json' : '', token, ORGS_POLL_MS, apiFetch, isAbuseReport);
  const [cacheOrg, setCacheOrg] = useState<string | null>(null);
  const cacheAll = usePoll(view === 'cache' && !cacheOrg ? '/internal/admin/runners/cache-storage.json' : '', token, ORGS_POLL_MS, apiFetch, isCacheOverview);
  const cacheOne = usePoll(view === 'cache' && cacheOrg ? `/internal/admin/runners/cache-storage.json?org=${encodeURIComponent(cacheOrg)}` : '', token, LIVE_POLL_MS, apiFetch, isCacheOrgState);
  const cur = view === 'live' ? live : view === 'orgs' ? orgs : view === 'abuse' ? abuse : cacheOrg ? cacheOne : cacheAll;
  const now = Date.now();

  const act = useCallback(async (kind: 'stop' | 'resync' | 'review' | 'retention' | 'clear', a: string, b?: string) => {
    let path = '', body: unknown, method = 'POST';
    if (kind === 'retention') {
      const days = await uiPrompt({
        title: 'Cache retention', subtitle: a, label: 'Days an entry may go unrestored', confirmLabel: 'Set retention', placeholder: '30',
        body: 'The cache nodes delete an entry not restored for this many days, in object storage too. Their next sweep applies it.',
      });
      if (!days?.trim()) return;
      path = `/internal/admin/runners/cache-storage/${encodeURIComponent(a)}/policy`;
      body = { retentionDays: Number(days.trim()) };
      method = 'PUT';
    } else if (kind === 'clear') {
      path = `/internal/admin/runners/cache-storage/${encodeURIComponent(a)}/policy`;
      method = 'DELETE';
    } else if (kind === 'stop') {
      const reason = await uiPrompt({
        title: 'Stop this runner VM?', subtitle: a, label: 'Reason (kept in the audit log)', confirmLabel: 'Stop VM', placeholder: 'stuck booting',
        body: 'The controller deregisters the runner at GitHub and deletes its sandbox. A job running on it fails at GitHub as a lost runner.',
      });
      if (!reason?.trim()) return;
      path = `/internal/admin/runners/vms/${encodeURIComponent(a)}/stop`;
      body = { reason: reason.trim() };
    } else if (kind === 'review') {
      path = `/internal/admin/runners/abuse/${encodeURIComponent(a)}/review`;
      body = { resolution: b };
    } else {
      path = `/internal/admin/runners/jobs/${encodeURIComponent(a)}/${encodeURIComponent(b!)}/resync`;
    }
    const key = kind === 'resync' ? `${a}:${b}` : a;
    setBusy(key);
    try {
      const r = await apiFetch(path, token, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      const res = await r.json().catch(() => ({})) as any;
      if (!r.ok) setNote({ ok: false, text: res.error ?? `HTTP ${r.status}` });
      else setNote({ ok: true, text: kind === 'stop' ? 'VM moved to reaping' : kind === 'review' ? `flag ${res.resolution}`
        : kind === 'retention' ? `retention ${res.retentionDays} days` : kind === 'clear' ? 'retention back to the cache default'
        : `job ${res.job_id}: ${res.before} → ${res.after}${res.woke ? ' (controller woken)' : ''}` });
      void cur.reload();
    } finally { setBusy(null); }
  }, [apiFetch, token, uiPrompt, cur]);

  return (
    <div>
      <div className="flex items-center gap-2 border-b border-zinc-800 px-4 py-2 text-xs">
        {view === 'orgs' && RANGES.map((x) => (
          <button key={x} type="button" onClick={() => setRange(x)} className={`badge ${range === x ? 'b-run' : 'b-mut'}`}>{x}</button>
        ))}
        {note && <span className={note.ok ? 'text-emerald-400' : 'text-red-400'} role="status">{note.text}</span>}
        <button type="button" className="btn-ghost ml-auto text-xs" onClick={() => void cur.reload()} aria-label="refresh">
          <RefreshCw size={12} className="inline" /> refresh
        </button>
      </div>
      {cur.err && <div role="alert" className="px-4 py-2 text-xs text-red-400">{cur.err}</div>}
      {!cur.data && !cur.err && <div className="p-6 text-center text-xs text-zinc-500" role="status">loading…</div>}
      {view === 'live' && live.data && <LiveView r={live.data} now={now} act={act} busy={busy} />}
      {view === 'orgs' && orgs.data && <OrgsView r={orgs.data} now={now} />}
      {view === 'abuse' && abuse.data && <AbuseView r={abuse.data} now={now} act={act} busy={busy} />}
      {view === 'cache' && !cacheOrg && cacheAll.data && <CacheOverviewView r={cacheAll.data} now={now} open={setCacheOrg} />}
      {view === 'cache' && cacheOrg && cacheOne.data && <CacheOrgView r={cacheOne.data} now={now} act={act} busy={busy} back={() => setCacheOrg(null)} />}
    </div>
  );
}
