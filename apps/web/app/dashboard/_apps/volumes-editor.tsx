'use client';

// The volumes an app mounts, as rows: which volume, where, which folder of it, and whether the app may write to it.
// Writing needs a shared volume: while a deploy switches over, the old and the new release both mount it. Picking a
// block volume ticks read-only, and unticking it says why it cannot stay that way.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Trash, WarningCircle } from '@phosphor-icons/react';
import { AddIcon } from '@/components/add-icon';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/choice';
import { Combobox } from '@/components/ui/combobox';
import { Input } from '@/components/ui/field';
import { errText, needsReadOnly, volumeName, volumeOf, type OrgVolume, type VolumeRow } from '@/lib/apps';
import { useApps } from './parts';

export type OrgVolumes = { vols: OrgVolume[] | null; error: string; retry: () => void; search: (typed: string) => void };
const PAGE = 200;   // the most the API lists at once

/** The organization's volumes: the newest page, then what is searched for, and the ones `mounted` here wherever they are
 *  in the list. `vols` is null until the page is loaded, and stays null when it could not be. `on` false asks nothing. */
export function useOrgVolumes(on: boolean, mounted: string[]): OrgVolumes {
  const { api } = useApps();
  const [vols, setVols] = useState<OrgVolume[] | null>(null);
  const [more, setMore] = useState(false);   // there are volumes past the page: only then does a search ask the API
  const [failed, setFailed] = useState<Array<{ q: string; why: string }>>([]);   // the requests to repeat; '' is the page
  const asked = useRef(new Set<string>()), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const list = useCallback(async (query: string) => {
    const r = await api.get(`/v1/volumes?${query}`, { quiet: true });
    const found: OrgVolume[] = Array.isArray(r?.volumes) ? r.volumes : [];
    setVols((v) => [...(v ?? []), ...found.filter((f) => !v?.some((x) => x.id === f.id))]);
    return !!r?.next_cursor;
  }, [api]);
  /** One request for the page (no `q`) or a search. Asked once, and again only when it failed. */
  const find = useCallback((q: string) => {
    if (asked.current.has(q)) return;
    asked.current.add(q);
    setFailed((f) => f.filter((x) => x.q !== q));
    list(`limit=${PAGE}${q && `&q=${encodeURIComponent(q)}`}`).then((next) => { if (!q) setMore(next); }, (e) => { asked.current.delete(q); setFailed((f) => [...f, { q, why: errText(e) }]); });
  }, [list]);
  useEffect(() => { if (on) find(''); }, [on, find]);
  const far = more ? mounted.filter((ref) => ref && !volumeOf(vols ?? [], ref)).join('\n') : '';
  useEffect(() => { if (far) far.split('\n').forEach(find); }, [far, find]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const search = (typed: string) => {
    clearTimeout(timer.current);
    const q = typed.trim();
    if (more && q && !volumeOf(vols ?? [], q)) timer.current = setTimeout(() => find(q), 250);
  };
  return { vols, error: failed[0]?.why ?? '', retry: () => failed.forEach((f) => find(f.q)), search };
}

const KIND: Record<string, string> = { sharedfs: 'shared', block: 'block' };

export function VolumesEditor({ rows, org, onChange }: { rows: VolumeRow[]; org: OrgVolumes; onChange: (rows: VolumeRow[]) => void }) {
  const vols = org.vols ?? [];
  const set = (i: number, patch: Partial<VolumeRow>) => onChange(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  // Options are volume ids, the form the API stores; a mount that names one by name selects it all the same.
  const pick = (i: number, id: string) => set(i, { volume: id, ...(volumeOf(vols, id)?.type === 'block' ? { readOnly: true } : {}) });
  const options = vols.map((v) => ({ value: v.id, label: v.name, hint: KIND[v.type ?? ''] }));
  // A volume that is not found (deleted, say) stays mounted as it is: its id shows in place of a choice. Clearing the field
  // picks nothing; Remove takes a mount away.
  const unnamed = (r: VolumeRow) => (!r.volume ? 'Choose a volume' : org.vols ? `${r.volume} (not listed)` : r.volume);
  return (
    <div className="ap-vols" role="group" aria-label="Volumes">
      {rows.length > 0 && <div className="ap-vol-head" aria-hidden><span>Volume</span><span>Mount at</span><span>Folder in the volume</span></div>}
      {rows.map((r, i) => {
        const name = r.volume ? volumeName(vols, r.volume) : `mount ${i + 1}`;
        return (
          <div key={i}>
            <div className="ap-vol-row">
              <Combobox aria-label={`Volume of mount ${i + 1}`} options={options} value={volumeOf(vols, r.volume)?.id ?? null} placeholder={unnamed(r)}
                emptyText="No volume by that name." onInputValueChange={org.search} onValueChange={(id) => { if (id) pick(i, id); }} />
              <Input aria-label={`Where ${name} is mounted`} className="ap-vol-path" value={r.path} placeholder="/data" spellCheck={false} autoComplete="off" autoCapitalize="none" onChange={(e) => set(i, { path: e.target.value })} />
              <Input aria-label={`Folder of ${name} to mount`} className="ap-vol-path" value={r.subdir} placeholder="All of it" spellCheck={false} autoComplete="off" autoCapitalize="none" onChange={(e) => set(i, { subdir: e.target.value })} />
              <Checkbox label="Read-only" checked={r.readOnly} onChange={(e) => set(i, { readOnly: e.target.checked })} />
              <Button variant="ghost" icon aria-label={`Remove ${name}`} onClick={() => onChange(rows.filter((_, k) => k !== i))}><Trash aria-hidden /></Button>
            </div>
            {needsReadOnly(r, vols) && (
              <p className="ap-vol-warn" role="status"><WarningCircle size={14} aria-hidden />{name} is a block volume, so the app can only read it. Writing needs a shared volume.
                <button type="button" className="ap-link hit-area-y-3" onClick={() => set(i, { readOnly: true })}>Make it read-only</button></p>
            )}
          </div>
        );
      })}
      {org.error && <p className="ap-sub ap-danger" role="alert">Could not list the volumes: {org.error} <button type="button" className="ap-link hit-area-y-3" onClick={org.retry}>Try again</button></p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" disabled={!vols.length} loading={!org.vols && !org.error} onClick={() => onChange([...rows, { volume: '', path: '', subdir: '', readOnly: false }])}><AddIcon />Add volume</Button>
        {org.vols && !org.error && !vols.length && <span className="ap-sub">No volumes yet. <a className="ap-link" href="#volumes">Create one</a></span>}
      </div>
    </div>
  );
}
