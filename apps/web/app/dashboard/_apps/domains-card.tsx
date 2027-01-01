'use client';

// Where the app answers: its Platinum address, and the domains of your own pointed at it. A new domain shows the two
// DNS records to add; Verify checks them. Each action applies at once, so this lives on the Overview, not in Settings.

import { useEffect, useState, type FormEvent } from 'react';
import { CaretRight, Trash } from '@phosphor-icons/react';
import { AddIcon } from '@/components/add-icon';
import { InlineError } from '@/components/inline-error';
import { Badge } from '@/components/ui/feedback';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/field';
import {
  DOMAINS_MAX, dnsRecords, domainLive, domainNeedsDns, domainState, errText, extraUrls, hostnameProblem, normalizeHostname, type App, type AppCustomDomain, type DnsInstructions,
} from '@/lib/apps';
import { Copy, hostOf, NewTab, StaleNote, useApps, useDraft, useLive } from './parts';

/** An app's domains and what is being done to them. AppPage holds it, above the tabs, so a check on its way is still on
 *  its way after a look at the logs. */
export function useDomains(appId: string) {
  const { api, ui } = useApps();
  const base = `/v1/apps/${encodeURIComponent(appId)}/domains`;
  // While a domain waits on DNS: look again now and then, so its verification shows up without a reload.
  const live = useLive<AppCustomDomain[]>(`domains:${appId}`, async () => { const r = await api.get(base, { quiet: true }); return Array.isArray(r) ? r : []; },
    (rows) => (rows?.some((d) => d.status === 'pending') ? 15_000 : null));
  const name = useDraft<string>(live.change);
  const [checks, setChecks] = useState<Record<string, { busy: boolean; why: string }>>({});   // by domain id: a check on its way, or why the last one failed
  return {
    ...live, name, checks,
    add: async () => {
      const problem = hostnameProblem(name.draft ?? '');
      if (problem) name.refuse(problem);
      else await name.save(() => api.post(base, { hostname: normalizeHostname(name.draft!) }, { quiet: true }), (rows: AppCustomDomain[] = [], d: any) => (d?.id ? [...rows.filter((x) => x.id !== d.id), d] : rows));
    },
    verify: async (d: AppCustomDomain) => {
      const say = (busy: boolean, why = '') => setChecks((c) => ({ ...c, [d.id]: { busy, why } }));
      let listed = false;   // removed meanwhile, here or elsewhere: its check changes nothing
      say(true);
      try {
        await live.change(() => api.post(`${base}/${d.id}/verify`, {}, { quiet: true }), (rows, now: any) => { listed = !!rows?.some((x) => x.id === d.id); return rows?.map((x) => (x.id === now?.id ? now : x)); });
        say(false);
        if (listed) ui.toast.success(`${d.hostname} is verified and serves the app`);
      } catch (e) { say(false, errText(e)); }
    },
    remove: async (d: AppCustomDomain) => {
      if (await ui.confirm({
        title: `Remove ${d.hostname}?`, body: 'The app stops answering on it. Its DNS records stay at your provider until you remove them there.', confirmLabel: 'Remove', danger: true,
        action: () => live.change(() => api.del(`${base}/${d.id}`, { quiet: true }), (rows) => rows?.filter((x) => x.id !== d.id)),
      })) ui.toast.success(`${d.hostname} was removed`);
    },
  };
}
type DomainsState = ReturnType<typeof useDomains>;

export function Domains({ app, domains }: { app: App; domains: DomainsState }) {
  const { data, error, reload } = domains;
  useEffect(() => { if (data) reload(); }, []);   // eslint-disable-line react-hooks/exhaustive-deps -- back on this tab: look again
  // A control plane without custom domains has no such route. "app not found" is the app's own 404, and is said.
  if (error?.status === 404 && !data && error?.body?.error !== 'app not found') return null;
  const newest = data?.filter((d) => d.status === 'pending').at(-1)?.id;
  return (
    <section>
      <div className="ap-hrow"><h2 className="ap-h">Domains</h2></div>
      <ul className="ap-domains">
        {app.url && <li className="ap-domain"><span className="ap-domain-host">{hostOf(app.url)}</span><span className="ap-domain-kind">Platinum address</span><Copy value={app.url} what="Address" /></li>}
        {extraUrls(app).map(([name, url]) => <li key={name} className="ap-domain"><span className="ap-domain-host">{hostOf(url)}</span><span className="ap-domain-kind">Port {app.ports?.[name]}</span><Copy value={url} what="Address" /></li>)}
        {data?.map((d) => <DomainRow key={d.id} d={d} domains={domains} fresh={d.id === newest} />)}
      </ul>
      {error && <StaleNote error={error} retry={reload} />}
      {app.access_mode === 'none' ? <p className="ap-sub ap-domain-max">This app has no address, so a domain leads nowhere.</p> : (data?.length ?? 0) < DOMAINS_MAX ? <AddDomain domains={domains} /> : <p className="ap-sub ap-domain-max">An app can have {DOMAINS_MAX} domains. Remove one to add another.</p>}
    </section>
  );
}

/** `fresh`: the pending domain added last. */
function DomainRow({ d, domains, fresh }: { d: AppCustomDomain; domains: DomainsState; fresh: boolean }) {
  const s = domainState(d), wrong = domainNeedsDns(d), { busy, why } = domains.checks[d.id] ?? { busy: false, why: '' };
  const [shown, setShown] = useState<boolean | null>(null);   // null: open for the one being set up and for any that broke, not for every one that waits
  const open = shown ?? (wrong && (fresh || d.status !== 'pending'));
  return (
    <li className="ap-domain-item">
      <div className="ap-domain">
        {domainLive(d)
          ? <a className="ap-domain-host ap-link" href={`https://${d.hostname}`} target="_blank" rel="noopener noreferrer">{d.hostname}<NewTab /></a>
          : <span className="ap-domain-host">{d.hostname}</span>}
        <Badge tone={s.tone}>{s.label}</Badge>
        <span className="ap-domain-act">
          <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setShown(!open)}><CaretRight size={12} weight="bold" aria-hidden className="ap-caret" data-open={open || undefined} />DNS records</Button>
          {wrong && <Button size="sm" loading={busy} onClick={() => domains.verify(d)}>Verify</Button>}
          <Button variant="ghost" size="sm" icon aria-label={`Remove ${d.hostname}`} disabled={busy} onClick={() => domains.remove(d)}><Trash aria-hidden /></Button>
        </span>
      </div>
      {wrong && (why || d.reason?.message) && <p className="ap-domain-why" role="status">{why || d.reason?.message}</p>}
      {open && <Records dns={d.dns_instructions} />}
    </li>
  );
}

/** The two records, each value one click from the clipboard. */
function Records({ dns }: { dns: DnsInstructions }) {
  return (
    <div className="ap-dns">
      <div className="ap-dns-rows" role="table" aria-label="DNS records">
        <div className="ap-dns-row ap-dns-head" role="row"><span role="columnheader">Type</span><span role="columnheader">Name</span><span role="columnheader">Value</span></div>
        {dnsRecords(dns).map((r) => (
          <div key={r.type} className="ap-dns-row" role="row">
            <span role="cell">{r.type}</span>
            <span role="cell" className="ap-dns-v" data-label="Name"><code>{r.host}</code><Copy value={r.host} what={`${r.type} name`} /></span>
            <span role="cell" className="ap-dns-v" data-label="Value"><code>{r.value}</code><Copy value={r.value} what={`${r.type} value`} /></span>
          </div>
        ))}
      </div>
      {dns.is_apex && dns.apex_note && <p className="ap-sub">{dns.apex_note}</p>}
    </div>
  );
}

function AddDomain({ domains: { name, add } }: { domains: DomainsState }) {
  return (
    <>
      <form className="ap-domain-add" onSubmit={(e: FormEvent) => { e.preventDefault(); if (!name.saving) add(); }} noValidate>
        <Input aria-label="Domain" value={name.draft ?? ''} readOnly={name.saving} placeholder="www.example.com" spellCheck={false} autoComplete="off" autoCapitalize="none" aria-invalid={name.err ? true : undefined}
          onChange={(e) => { if (!name.saving) name.edit(e.target.value); }} />
        <Button type="submit" loading={name.saving}><AddIcon />Add domain</Button>
      </form>
      <InlineError msg={name.err} busy={name.saving} alert className="" />
    </>
  );
}
