'use client';

// New app: from a repository or an image to the first deploy on one screen. Everything but the source has a default;
// deploying lands on the deployment's page.

import { useEffect, useState, type FormEvent } from 'react';
import { Rocket } from '@phosphor-icons/react';
import { InlineError } from '@/components/inline-error';
import { PlatinumSelect } from '@/components/platinum-select';
import { Button } from '@/components/ui/button';
import { Field, Input, InputGroup } from '@/components/ui/field';
import { accessForm, accessPatch, accessProblem, cmdProblem, cmdWords, afterDeployHref, envProblem, envValues, errText, extraPortProblem, fmtMem, fmtSleep, limitForm, limitProblem, nameTaken, portForm, portsValue, sleepProblem, sleepValue, slugFrom, slugProblem, SLUG_MAX, TIME_LIMITS, type AccessForm, type App, type EnvRow, type PortForm } from '@/lib/apps';
import { go, hostOf, LinkButton, More, useApps } from './parts';
import { Crumbs } from './app-page';
import { EnvEditor } from './env-editor';
import { AccessFields, BuildFields, Fields, healthPath, LimitFields, PortFields, portProblem, RuntimeFields, SleepFields, SourceKind, type RuntimeForm } from './settings';
import { formOf, SourceFields, sourceOf, sourceProblem, type SourceForm } from './source-fields';

/** The port to begin with. A repository needs none: its Dockerfile says it, or else it is 3000. */
const PORT = { git: '', image: '8080' } as const;
/** The disk of an app whose form says none, in GiB. */
const DISK = 4;

export function NewApp() {
  const { api } = useApps();
  const [source, setSource] = useState<SourceForm>(() => formOf());
  const [slug, setSlug] = useState<string | null>(null);   // null: follows the source
  const [run, setRun] = useState<RuntimeForm>({ port: PORT.git, health: '/', cpu: '2', ram: '2048', disk: String(DISK), vms: '1' });
  const [ownPort, setOwnPort] = useState(false);
  const [extra, setExtra] = useState<PortForm>(() => portForm());
  const [env, setEnv] = useState<EnvRow[]>([]);
  const [build, setBuild] = useState<EnvRow[]>([]);
  const [sleep, setSleep] = useState<string | null>(null);   // null: always on
  const [access, setAccess] = useState<AccessForm>(() => accessForm({}));   // public
  const [healthCmd, setHealthCmd] = useState('');   // for an app with no address, in place of a port and a path
  const [limits, setLimits] = useState(() => limitForm());
  const [region, setRegion] = useState('');
  const [regions, setRegions] = useState<Array<{ region: string; label?: string }>>([]);
  const [suffix, setSuffix] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [taken, setTaken] = useState('');   // a name the API refused: marked on the field until it changes

  useEffect(() => {
    api.get('/v1/regions', { quiet: true }).then((r: any) => setRegions(Array.isArray(r) ? r : [])).catch(() => {});
    // The address's ending is the server's setting: read it off an app that exists, rather than guess it.
    api.get('/v1/apps', { quiet: true }).then((r: App[]) => { const a = Array.isArray(r) ? r.find((x) => x.url) : null; if (a) setSuffix(hostOf(a.url).slice(a.slug.length)); }).catch(() => {});
  }, []);

  const name = slug ?? slugFrom(source.kind === 'git' ? source.repo : source.image);
  const nameErr = name && name === taken ? 'That name is taken. Pick another one.' : tried || slug ? slugProblem(name) : null;
  const diskGb = Number(run.disk) || DISK;
  const asked = access.mode !== 'none';
  const portFree = source.kind === 'git' && !run.port;
  const changeSource = (p: Partial<SourceForm>) => { setErr(''); setSource((s) => ({ ...s, ...p })); if (p.kind && !ownPort) setRun((r) => ({ ...r, port: PORT[p.kind!] })); };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setTried(true); setErr('');
    if (sourceProblem(source) || slugProblem(name) || (asked && portProblem(run.port) && !portFree)) return;
    const bad = envProblem(env) || envProblem(build) || accessProblem(access, false) || (asked ? extraPortProblem(extra, run.port, name) || sleepProblem(sleep) : cmdProblem('health', cmdWords(healthCmd)))
      || TIME_LIMITS.map((l) => { const no = limitProblem(limits[l.field], l); return no && `${l.label}: ${no}`; }).find(Boolean);
    if (bad) { setErr(bad); return; }
    setBusy(true);
    try {
      const r = await api.post('/v1/apps', {
        slug: name, source: sourceOf(source), ...(asked ? { ...(portFree ? {} : { port: Number(run.port) }), health_path: healthPath(run.health) } : healthCmd.trim() ? { health_cmd: cmdWords(healthCmd) } : {}), runtime_env: envValues(env), build_env: envValues(build),
        cpu: Number(run.cpu), ram_mb: Number(run.ram), disk_gb: diskGb, ...(Number(run.vms) > 1 ? { replicas: Number(run.vms) } : {}), ...(region ? { region } : {}), ...Object.fromEntries(TIME_LIMITS.flatMap(({ field }) => (limits[field] ? [[field, Number(limits[field])]] : []))), ...(extra.name && asked ? { ports: portsValue(extra) } : {}), ...(sleep !== null && asked ? { sleep_after_minutes: sleepValue(sleep) } : {}), ...accessPatch(access, 'public'),
      }, { quiet: true });
      go(afterDeployHref(r.id, r));
    } catch (x: any) {
      setBusy(false);
      if (nameTaken(x)) setTaken(name); else setErr(errText(x));
    }
  };
  return (
    <form className="ap-form" onSubmit={submit} noValidate>
      <header><Crumbs items={[{ label: 'Apps', href: '#apps' }, { label: 'New app' }]} /><h1 className="ap-h1">Deploy an app</h1></header>
      <Fields busy={busy}>
      <section>
        <SourceKind value={source.kind} onChange={(kind) => changeSource({ kind })} />
        <SourceFields form={source} onChange={changeSource} showErrors={tried} />
      </section>
      <section>
        <Field label="Name" error={nameErr ?? undefined}>
          <InputGroup value={name} maxLength={SLUG_MAX + 10} placeholder="my-app" suffix={suffix || undefined} spellCheck={false} autoComplete="off" autoCapitalize="none" onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[\s_]+/g, '-'))} />
        </Field>
      </section>
      <More label="Variables" count={env.filter((r) => r.key).length}><EnvEditor label="App variables" rows={env} onChange={setEnv} runtime /></More>
      <More label={asked ? 'Port, health check and size' : 'Health check and size'} hint={[!asked ? healthCmd.trim() || 'Its program runs' : portFree ? 'Automatic' : `:${run.port}${healthPath(run.health)}`, `${run.cpu} vCPU`, fmtMem(Number(run.ram)), `${diskGb} GiB disk`].map((x) => x.replaceAll(' ', '\u00a0')).join(', ')}>
        {!asked && <Field label="Health command" optional><Input value={healthCmd} placeholder="pg_isready -q" spellCheck={false} autoComplete="off" autoCapitalize="none" onChange={(e) => setHealthCmd(e.target.value)} /></Field>}
        <RuntimeFields form={run} asked={asked} usual={{ disk: String(DISK) }} anyPort={source.kind === 'git'} onChange={(p) => { if (p.port !== undefined) setOwnPort(!!p.port); setRun((r) => ({ ...r, ...p })); }} />
        <LimitFields value={limits} onChange={setLimits} />
        {regions.length > 1 && <Field label="Region"><PlatinumSelect className="input w-full" value={region} onChange={(e) => setRegion(e.target.value)}><option value="">Any region</option>{regions.map((r) => <option key={r.region} value={r.region}>{r.label || r.region}</option>)}</PlatinumSelect></Field>}
      </More>
      {asked && <More label="Extra port" hint={extra.name && extra.port ? `${extra.name} :${extra.port}` : undefined}><PortFields app={{ slug: name, url: name && suffix ? `https://${name}${suffix}/` : '' }} value={extra} onChange={setExtra} /></More>}
      <More label="Access" hint={{ public: 'Public', password: 'Password', token: 'Token', none: 'No address' }[access.mode]}><AccessFields value={access} stored={false} onChange={setAccess} /></More>
      {asked && <More label="Sleep when idle" hint={sleepProblem(sleep) ? undefined : fmtSleep(sleepValue(sleep))}><SleepFields value={sleep} onChange={setSleep} /></More>}
      {source.kind === 'git' && <More label="Build"><BuildFields form={source} onChange={changeSource} />
        <div className="flex flex-col gap-2"><span className="ui-label">Build variables</span><EnvEditor label="Build variables" rows={build} onChange={setBuild} runtime={false} /></div></More>}
      </Fields>
      <InlineError msg={err} busy={busy} alert className="" />
      <div className="ap-submit"><LinkButton variant="ghost" href="#apps">Cancel</LinkButton><Button type="submit" variant="accent" loading={busy}><Rocket aria-hidden />Deploy</Button></div>
    </form>
  );
}
