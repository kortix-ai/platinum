'use client';

// An API key bound to one app (apps/api/src/appScope.ts): which app, in the form that makes the key, what the key can do
// besides what its name says, and how its scope reads in the list of keys.

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { errText, type App } from '@/lib/apps';

type KeyApp = Pick<App, 'id' | 'slug' | 'name'>;
export type KeyApps = { list: KeyApp[] | null; error: string; load: () => void };

/** The organization's apps, or null until they are there; asked for again when `who` is signed in changes. `on` false asks nothing. */
export function useKeyApps(api: any, on: boolean, who?: unknown): KeyApps {
  const [list, setList] = useState<KeyApp[] | null>(null), [error, setError] = useState('');
  const load = useCallback(() => {
    setError('');
    api.get('/v1/apps', { quiet: true }).then((r: unknown) => setList(Array.isArray(r) ? r : []), (e: unknown) => setError(errText(e)));
  }, [api]);
  useEffect(() => { setList(null); if (on) load(); }, [on, load, who]);
  return { list, error, load };
}

/** The scope of a key bound to the app `id`. */
export const appScope = (id: string, readOnly: boolean) => `app:${id}${readOnly ? ':read' : ''}`;
/** How such a scope reads: by the app's name in its address, or its id once the app is gone. Null: it is another scope. */
export function appScopeLabel(scope: string, apps: KeyApp[] | null): string | null {
  const [, id, read] = /^app:([^:]+)(:read)?$/.exec(scope) ?? [];
  return id ? `app ${apps?.find((a) => a.id === id)?.slug ?? id}${read ? ': read' : ''}` : null;
}

export function AppKeyApp({ apps: { list, error, load }, value, onChange }: { apps: KeyApps; value: string | null; onChange: (id: string | null) => void }) {
  if (error) return <p role="alert" className="text-[12px] text-red-400">Your apps could not be loaded: {error} <Button variant="ghost" size="sm" onClick={load}>Try again</Button></p>;
  if (list && !list.length) return <p className="text-[12px] text-zinc-500">You have no app yet. A key like this is for one that is there.</p>;
  return (
    <Combobox aria-label="App" options={(list ?? []).map((a) => ({ value: a.id, label: a.slug, hint: a.name && a.name !== a.slug ? a.name : undefined }))}
      value={value} placeholder="Pick an app" emptyText={list ? 'No app by that name.' : 'Loading your apps…'} onValueChange={onChange} />
  );
}

export const AppKeyCan = ({ readOnly }: { readOnly: boolean }) => (
  <div className="text-[12px] text-zinc-500 space-y-1.5">
    {readOnly ? <p>Sees this app, its releases, logs and metrics, and nothing else in the organization. Of its variables it sees the names, not the values.</p> : <>
      <p>Deploys this app, changes its settings and runs commands in it. Nothing else in the organization.</p>
      <p>Because it runs commands in the app, it can read all its variables, secret ones too, and all that is on its disks.</p>
      <p>It can raise the app’s machine size and its number of VMs, within your organization’s limits.</p>
    </>}
  </div>
);
