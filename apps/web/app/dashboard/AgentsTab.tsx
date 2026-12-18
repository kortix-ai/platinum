'use client';
// AGENTS — agent profiles (/v1/secrets/profiles). A profile is a named set of the
// org's AI keys and agent settings; a sandbox created with `profile` gets the keys
// as placeholder env vars the egress proxy swaps for the real ones. One profile is
// the org's default and is preselected in New sandbox.
//
// Keys are stored as ordinary org secrets (placeholder mode, allowed to the
// provider's API host only), so the Secrets page lists them too.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowSquareOut, CaretDown, CaretRight, Plus, Star, PencilSimple, Trash, X } from '@phosphor-icons/react';
import { Button, Dialog, DialogContent, Field, Input, Select, Status, Tooltip, Alert, CodeBlock } from '@/components/ui';
import { reportPageError } from '@/lib/page-error';
import { ProviderLogo, RegionSelect, fits, hostsOf, moveRegion, regionOf, type CatalogProvider, type CatalogVia } from './AgentsProviders';
import { AgentKeyList, type ProfileKey } from './AgentKeyList';
import { ChatgptKey, ChatgptSignIn, type ChatgptLogin } from './ChatgptSignIn';

const AGENT_LOGO: Record<string, string> = {
  'claude-code': '/landing/agents/claude.svg',
  codex: '/landing/agents/codex.svg',
  opencode: '/landing/agents/opencode.svg',
  pi: '/landing/agents/pi.svg',
};

/** The API's limits per provider (agentProfiles/service.ts): several keys, but one ChatGPT login. */
const maxKeys = (provider: string) => (provider === 'chatgpt-token' ? 1 : 5);

type Catalog = {
  agents: { id: string; label: string; providers: string[]; models: string[]; modelEnv?: string; via?: Record<string, CatalogVia> }[];
  providers: CatalogProvider[];
};

function Logo({ src, label, size = 20 }: { src?: string; label: string; size?: number }) {
  // The OpenAI mark is one black path: drawn in the text colour, so it shows on either theme.
  if (src?.endsWith('/openai.svg')) return (
    <span aria-hidden className="shrink-0 bg-zinc-200" style={{ width: size, height: size, mask: `url(${src}) center / contain no-repeat` }} />
  );
  if (src) return <img src={src} alt="" width={size} height={size} className="shrink-0 rounded-[4px]" />;
  return (
    <span aria-hidden className="shrink-0 grid place-items-center rounded-[4px] bg-zinc-800 text-zinc-300 font-medium"
      style={{ width: size, height: size, fontSize: size * 0.55 }}>{label.charAt(0)}</span>
  );
}

function Icon({ label, onClick, children, danger = false, disabled = false, active = false }: any) {
  return (
    <Tooltip content={label}>
      <Button variant={danger ? 'danger-ghost' : 'ghost'} size="sm" icon aria-label={label} onClick={onClick} disabled={disabled}
        className={active ? 'text-amber-400' : undefined}>{children}</Button>
    </Tooltip>
  );
}

/** "acme key" → "acme-key": the secret name a new key is stored under. */
const secretNameFor = (profile: string, provider: string) =>
  `${profile}-${provider}`.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+/, 'k-').slice(0, 64);

export function AgentsTab({ api, me, authedAt, ui }: any) {
  const { confirm, toast } = ui;
  const canManage = me?.role === 'admin' || me?.orgRole === 'owner' || me?.orgRole === 'admin';
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [profiles, setProfiles] = useState<any[] | null>(null);
  const [secrets, setSecrets] = useState<any[]>([]);
  const [selId, setSelId] = useState<string>('');
  const [open, setOpen] = useState<Record<string, boolean>>({ 'claude-code': true });
  const [err, setErr] = useState('');
  const [nameDlg, setNameDlg] = useState<null | { mode: 'new' | 'rename'; value: string }>(null);
  const [keyDlg, setKeyDlg] = useState<null | { provider: string }>(null);
  const [logins, setLogins] = useState<ChatgptLogin[]>([]);
  const [signIn, setSignIn] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [cat, list, sec, cgl] = await Promise.all([
        catalog ? Promise.resolve(catalog) : api.get('/v1/secrets/profiles/catalog', { quiet: true }),
        api.get('/v1/secrets/profiles', { quiet: true }),
        api.get('/v1/secrets?limit=200', { quiet: true }).catch(() => ({ items: [] })),
        api.get('/v1/secrets/profiles/chatgpt-logins', { quiet: true }).catch(() => ({ items: [] })),
      ]);
      setCatalog(cat); setProfiles(list?.items ?? []); setSecrets(sec?.items ?? []); setLogins(cgl?.items ?? []); setErr('');
    } catch (e: any) { setErr(reportPageError(e, String(e?.body?.error || e?.message || e))); }
  }, [api, catalog]);
  useEffect(() => { refresh(); }, [authedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const profile = useMemo(() => {
    const ps = profiles || [];
    return ps.find(p => p.id === selId) ?? ps.find(p => p.is_default) ?? ps[0] ?? null;
  }, [profiles, selId]);

  const patch = async (body: any, done?: string) => {
    if (!profile) return;
    try {
      await api.patch(`/v1/secrets/profiles/${profile.id}`, body);
      if (done) toast.success(done);
      await refresh();
    } catch { /* toasted */ }
  };

  const changeRegion = async (p: CatalogProvider, region: string) => {
    try {
      await moveRegion(api, profile, p, region);
      toast.success(`${p.label.replace(/ API key$/, '')} moved to ${region}`);
    } catch { /* toasted */ }
    await refresh();
  };

  const saveName = async () => {
    if (!nameDlg) return;
    const name = nameDlg.value.trim();
    try {
      if (nameDlg.mode === 'new') {
        const p = await api.post('/v1/secrets/profiles', { name });
        setSelId(p.id);
        toast.success(`Profile ${name} created`);
      } else {
        await api.patch(`/v1/secrets/profiles/${profile.id}`, { name });
      }
      setNameDlg(null);
      await refresh();
    } catch { /* toasted */ }
  };

  const del = async () => {
    if (!profile) return;
    if (!await confirm({
      title: `Delete ${profile.name}?`,
      body: 'Sandboxes already created with it keep their keys. The keys themselves stay on the Secrets page.',
      confirmLabel: 'Delete', danger: true,
    })) return;
    try {
      await api.del(`/v1/secrets/profiles/${profile.id}`);
      setSelId('');
      toast.success(`${profile.name} deleted`);
      await refresh();
    } catch { /* toasted */ }
  };

  if (err) return <Alert variant="destructive" title="Could not load agent profiles.">{err}</Alert>;
  if (!catalog || profiles == null) return <div className="text-zinc-500 text-[13px] py-10">Loading…</div>;

  const providerById = (id: string) => catalog.providers.find(p => p.id === id);
  const keyOf = (provider: string) => profile?.keys?.[provider];
  const hasKey = (provider: string) => !!keyOf(provider)?.secret_name;
  const liveKeys = (provider: string): ProfileKey[] => (keyOf(provider)?.list ?? []).filter((k: ProfileKey) => k.secret_name);

  return (
    <div className="max-w-[920px]">
      <p className="text-zinc-400 text-[13px] mb-5">
        The AI keys your sandboxes use. A sandbox created with a profile gets each key as an env var holding a
        placeholder; the real key is added on the way out, so nothing inside the sandbox can read it.
      </p>

      {profiles.length === 0 ? (
        <div className="border border-zinc-800 rounded-md p-8 text-center">
          <div className="text-zinc-200 text-[15px] mb-1">No agent profiles yet.</div>
          <div className="text-zinc-500 text-[13px] mb-4">
            {canManage ? 'Create one, connect a key, and pass its name when you create a sandbox.' : 'An owner or admin creates these.'}
          </div>
          {canManage && <Button variant="accent" onClick={() => setNameDlg({ mode: 'new', value: 'default' })}><Plus size={14} />New profile</Button>}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1 mb-6">
            <div className="w-[240px] mr-2">
              <Select aria-label="Profile" value={profile?.id ?? ''} onValueChange={setSelId}
                options={profiles.map(p => ({ value: p.id, label: p.is_default ? `★ ${p.name}` : p.name }))} />
            </div>
            {canManage && <>
              <Icon label={profile?.is_default ? 'Default profile' : 'Make default'} active={profile?.is_default}
                disabled={profile?.is_default} onClick={() => patch({ is_default: true }, `${profile.name} is now the default`)}>
                <Star size={16} weight={profile?.is_default ? 'fill' : 'regular'} />
              </Icon>
              <Icon label="Rename" onClick={() => setNameDlg({ mode: 'rename', value: profile.name })}><PencilSimple size={16} /></Icon>
              <Icon label="New profile" onClick={() => setNameDlg({ mode: 'new', value: '' })}><Plus size={16} /></Icon>
              <Icon label="Delete profile" danger onClick={del}><Trash size={16} /></Icon>
            </>}
          </div>

          <div className="flex flex-col gap-3">
            {catalog.agents.map(agent => {
              const settings = profile?.agents?.[agent.id] ?? {};
              const connected = agent.providers.filter(hasKey);
              const using = settings.provider && hasKey(settings.provider) ? settings.provider : connected[0];
              const via = using ? agent.via?.[using] : undefined;
              const leftOut = (via?.excludes ?? []).filter(hasKey).map(id => providerById(id)!);
              const isOpen = !!open[agent.id];
              const isDefault = profile?.default_agent === agent.id;
              return (
                <div key={agent.id} className="border border-zinc-800 rounded-md bg-zinc-950">
                  <div className="flex items-center gap-3 px-4 py-3 cursor-pointer select-none"
                    onClick={() => setOpen(o => ({ ...o, [agent.id]: !o[agent.id] }))}>
                    {isOpen ? <CaretDown size={14} className="text-zinc-500" /> : <CaretRight size={14} className="text-zinc-500" />}
                    <Logo src={AGENT_LOGO[agent.id]} label={agent.label} />
                    <span className="text-zinc-100 text-[14px] font-medium">{agent.label}</span>
                    {using === 'chatgpt' && logins.find(l => l.secret_id === keyOf(using)?.secret_id)?.status === 'signed_out'
                      ? <Status tone="warn">signed out</Status> : using
                      ? <Status tone="ok">{providerById(using)?.label.replace(/ API key$/, '')}</Status>
                      : <Status tone="neutral">no key</Status>}
                    <span className="ml-auto" onClick={e => e.stopPropagation()}>
                      {canManage && (
                        <Icon label={isDefault ? 'Default agent' : 'Make default agent'} active={isDefault}
                          onClick={() => patch({ default_agent: isDefault ? null : agent.id })}>
                          <Star size={16} weight={isDefault ? 'fill' : 'regular'} />
                        </Icon>
                      )}
                    </span>
                  </div>

                  {isOpen && (
                    <div className="border-t border-zinc-900">
                      <div className="flex items-center justify-between px-4 pt-3 pb-1 text-[12px] text-zinc-500">
                        <span>Key</span>
                        {agent.providers.length > 1 && <span>one at a time</span>}
                      </div>
                      {agent.providers.map(pid => {
                        const p = providerById(pid)!;
                        const k = keyOf(pid);
                        const live = hasKey(pid);
                        const chosen = using === pid;
                        const many = liveKeys(pid).length > 1;
                        return (
                          <React.Fragment key={pid}>
                          <div className="flex items-center gap-3 px-4 py-2.5 border-t border-zinc-900 first-of-type:border-t-0">
                            {agent.providers.length > 1 && (
                              <input type="radio" name={`${agent.id}-provider`} checked={chosen} disabled={!live || !canManage}
                                aria-label={`Use ${p.label}`}
                                onChange={() => patch({ agents: { [agent.id]: { provider: pid } } })} />
                            )}
                            <ProviderLogo id={pid} label={p.label} />
                            <span className="text-zinc-200 text-[13px]">{p.label}</span>
                            {live && !p.signIn && <code className="text-[11px] text-zinc-500">{p.env}</code>}
                            {k && !live && <Status tone="warn">key deleted</Status>}
                            <span className="ml-auto flex items-center gap-3">
                              {p.signIn ? (
                                <ChatgptKey connected={live} login={logins.find(l => l.secret_id === k?.secret_id)} canManage={canManage}
                                  onSignIn={() => setSignIn(true)} onDisconnect={() => patch({ keys: { [pid]: null } }, `${p.label} disconnected`)} />
                              ) : live ? (
                                <>
                                  {p.region && (
                                    <span className="w-[150px]">
                                      <RegionSelect provider={p} value={regionOf(p, profile)} disabled={!canManage}
                                        onChange={region => changeRegion(p, region)} />
                                    </span>
                                  )}
                                  {!many && <span className="text-[12px] text-zinc-400 font-mono">{k.secret_name}</span>}
                                  {canManage && liveKeys(pid).length < maxKeys(pid) && <Icon label="Add another key, used when this one runs out" onClick={() => setKeyDlg({ provider: pid })}><Plus size={14} /></Icon>}
                                  {canManage && !many && <Icon label="Disconnect" onClick={() => patch({ keys: { [pid]: null } }, `${p.label} disconnected`)}><X size={14} /></Icon>}
                                </>
                              ) : (
                                <>
                                  <a href={p.keyUrl} target="_blank" rel="noreferrer"
                                    className="text-[12px] text-zinc-400 hover:text-zinc-200 inline-flex items-center gap-1">
                                    Get a key <ArrowSquareOut size={12} />
                                  </a>
                                  {canManage && <Icon label={`Add ${p.label}`} onClick={() => setKeyDlg({ provider: pid })}><Plus size={14} /></Icon>}
                                </>
                              )}
                            </span>
                          </div>
                          {many && <AgentKeyList keys={liveKeys(pid)} canManage={canManage}
                            onChange={ids => patch({ keys: { [pid]: ids } })} />}
                          </React.Fragment>
                        );
                      })}
                      <div className="px-4 py-3 border-t border-zinc-900">
                        <div className="text-[12px] text-zinc-500 mb-1.5">Default model</div>
                        <ModelInput agent={via?.models ? { ...agent, models: via.models } : agent} fallback={via && (via.defaultModel ?? 'the provider’s default')} value={settings.model ?? ''} disabled={!canManage}
                          onSave={(model: string) => patch({ agents: { [agent.id]: { ...settings, provider: settings.provider || using, model } } }, `${agent.label} model saved`)} />
                        {agent.modelEnv
                          ? <div className="text-[11px] text-zinc-600 mt-1.5">Set as <code>{agent.modelEnv}</code> in the sandbox.</div>
                          : <div className="text-[11px] text-zinc-600 mt-1.5">Saved with the profile; {agent.label} reads its model from its own config.</div>}
                        {leftOut.map(p => (
                          <div key={p.id} className="text-[11px] text-zinc-500 mt-1.5">
                            <code>{p.env}</code> is left out of sandboxes while {agent.label} uses {providerById(using!)?.label.replace(/ API key$/, '')}.
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {profile && <UseIt name={profile.name} />}
        </>
      )}

      {nameDlg && (
        <Dialog open onOpenChange={o => { if (!o) setNameDlg(null); }}>
          <DialogContent title={nameDlg.mode === 'new' ? 'New agent profile' : 'Rename profile'}
            actions={<>
              <Button variant="ghost" onClick={() => setNameDlg(null)}>Cancel</Button>
              <Button variant="accent" disabled={!nameDlg.value.trim()} onClick={saveName}>{nameDlg.mode === 'new' ? 'Create' : 'Save'}</Button>
            </>}>
            <Field label="Name" help="Lowercase letters, digits, - and _. You pass it as profile when you create a sandbox.">
              <Input autoFocus value={nameDlg.value} placeholder="client-x"
                onChange={e => setNameDlg({ ...nameDlg, value: e.target.value.toLowerCase() })}
                onKeyDown={e => { if (e.key === 'Enter' && nameDlg.value.trim()) saveName(); }} />
            </Field>
          </DialogContent>
        </Dialog>
      )}

      {signIn && profile && (
        <ChatgptSignIn api={api} toast={toast} profile={profile} onClose={() => setSignIn(false)}
          onDone={async () => { setSignIn(false); await refresh(); }} />
      )}

      {keyDlg && profile && (
        <AddKey api={api} toast={toast} profile={profile} provider={providerById(keyDlg.provider)!}
          current={liveKeys(keyDlg.provider).map(k => k.secret_id)}
          secrets={secrets} onClose={() => setKeyDlg(null)} onDone={async () => { setKeyDlg(null); await refresh(); }} />
      )}
    </div>
  );
}

function ModelInput({ agent, value, fallback, disabled, onSave }: any) {
  const [v, setV] = useState(value);
  useEffect(() => { setV(value); }, [value]);
  const listId = `models-${agent.id}`;
  return (
    <div className="flex gap-2">
      <Input list={listId} value={v} disabled={disabled} placeholder={fallback ?? agent.models[0] ?? 'the agent’s own default'}
        onChange={e => setV(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && v !== value) onSave(v); }} />
      <datalist id={listId}>{agent.models.map((m: string) => <option key={m} value={m} />)}</datalist>
      {v !== value && <Button onClick={() => onSave(v)}>Save</Button>}
    </div>
  );
}

/** Paste a new key (stored as a placeholder-mode secret for the provider's host), or pick a secret that already fits. */
function AddKey({ api, toast, profile, provider, current, secrets, onClose, onDone }: any) {
  // `current`: the provider's keys so far; a new one goes last. Its secret needs a name of its own.
  const base = secretNameFor(profile.name, provider.id);
  const taken = new Set(secrets.map((s: any) => s.name));
  let newName = base;
  for (let n = 2; taken.has(newName); n++) newName = `${base.slice(0, 60)}-${n}`;
  const [region, setRegion] = useState<string | undefined>(() => regionOf(provider, profile));
  const hosts = hostsOf(provider, region);
  const fitting = secrets.filter((s: any) => !current.includes(s.id) && fits(s, provider, region));
  const [pick, setPick] = useState<string>('new');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      let id = pick;
      if (pick === 'new') {
        const s = await api.post('/v1/secrets', {
          name: newName, mode: 'placeholder', allow: hosts, headers: provider.headers, value: value.trim(),
          description: `${provider.label} for agent profile ${profile.name}`,
        });
        id = s.id;
      }
      await api.patch(`/v1/secrets/profiles/${profile.id}`, {
        keys: { [provider.id]: [...current, id] }, ...(region && { provider_settings: { [provider.id]: { region } } }),
      });
      toast.success(`${provider.label} connected to ${profile.name}`);
      await onDone();
    } catch { /* toasted */ } finally { setBusy(false); }
  };
  return (
    <Dialog open onOpenChange={o => { if (!o) onClose(); }}>
      <DialogContent title={`Add ${provider.label}`}
        description={current.length
          ? `Used when the account of the key before it runs out of credit. Sandboxes keep the same ${provider.env}.`
          : `Sandboxes see ${provider.env} as a placeholder. The real key is only sent to ${hosts.join(', ')}.`}
        actions={<>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="accent" loading={busy} disabled={pick === 'new' && !value.trim()} onClick={save}>Connect</Button>
        </>}>
        <div className="flex flex-col gap-4">
          {/* A further key is for the region the others are on. */}
          {provider.region && !current.length && (
            <Field label="Region">
              <RegionSelect provider={provider} value={region} onChange={r => { setRegion(r); setPick('new'); }} />
            </Field>
          )}
          {fitting.length > 0 && (
            <Field label="Key">
              <Select value={pick} onValueChange={setPick}
                options={[{ value: 'new', label: 'Paste a new key' }, ...fitting.map((s: any) => ({ value: s.id, label: `Use secret ${s.name}` }))]} />
            </Field>
          )}
          {pick === 'new' && (
            <Field label="API key" help={<>Stored encrypted as the secret <code>{newName}</code>. <a className="underline" href={provider.keyUrl} target="_blank" rel="noreferrer">Get a key</a></>}>
              <Input autoFocus type="password" autoComplete="off" value={value} onChange={e => setValue(e.target.value)} placeholder="Paste the key" />
            </Field>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function UseIt({ name }: { name: string }) {
  const code = `curl -X POST "$PT_API_URL/v1/sandboxes" \\
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \\
  -d '{"profile": "${name}"}'

# inside the sandbox
claude -p "fix the failing test"`;
  return (
    <div className="mt-8">
      <div className="text-zinc-200 text-[14px] font-medium mb-2">Use it</div>
      <CodeBlock code={code} lang="bash" />
    </div>
  );
}
