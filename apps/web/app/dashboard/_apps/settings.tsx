'use client';

// An app's settings: source, runtime, extra port, start and release commands, volumes, sleep when idle, who can open it, auto-deploy, the push webhook,
// delete. Edits wait for Save, and the bar says whether saving redeploys.

import { useRef, useState, type ReactNode, type SyntheticEvent } from 'react';
import { ArrowsClockwise, CopySimple, Eye, EyeSlash, GlobeSimple, Key, LinkBreak, LinkSimple, Password, Rocket, Trash } from '@phosphor-icons/react';
import { PlatinumSelect } from '@/components/platinum-select';
import { Button } from '@/components/ui/button';
import { Checkbox, Switch } from '@/components/ui/choice';
import { Field, Input, Textarea } from '@/components/ui/field';
import { NumberField } from '@/components/ui/number-input';
import {
  accessForm, accessPatch, accessProblem, afterDeployHref, errText, fmtMem, fromFolder, hasSecret, pathLines, cmdWords, cmdLine, cmdProblem, limitForm, limitProblem, RELEASE_MAY_HAVE_RUN, SOURCE_NOT_LIVE, extraPortProblem, portForm, portNameProblem, portsValue, portUrl, sleepForm, sleepProblem, sleepValue, SLEEP_MAX, SLEEP_PRESETS, TIME_LIMITS, usualSize, volumeRows, volumesChanged, volumesProblem, volumesValue, withAnswer, type AccessForm, type App, type PortForm, type LimitForm, type VolumeRow,
} from '@/lib/apps';
import { API_ORIGIN } from '@/lib/site';
import { Ago, Copy, go, SourceMark, useApps, type Change, type Draft } from './parts';
import { formOf, SourceFields, sourceOf, sourceProblem, type SourceForm } from './source-fields';
import { useOrgVolumes, VolumesEditor } from './volumes-editor';

export type RuntimeForm = { port: string; health: string; cpu: string; ram: string; disk: string;
  /** How many VMs run it. None from an API that does not say. */
  vms?: string;
  /** The platform sets that number, in this range. None from an API that cannot. */
  auto?: AutoForm };
export type AutoForm = { on: boolean; min: string; max: string; cpu: string };
export type SettingsDraft = { from: App; name: string; source: SourceForm; run: RuntimeForm; allowAuth: boolean; sleep: string | null; volumes: VolumeRow[]; access: AccessForm; watch: string; extra: PortForm; start: string; release: string; health: string; limits: LimitForm };

export const draftOf = (a: App): SettingsDraft => ({
  from: a, name: a.name ?? '', source: formOf(a.source), allowAuth: !!a.health_allow_auth, sleep: sleepForm(a.sleep_after_minutes), volumes: volumeRows(a.volumes), access: accessForm(a), watch: (a.watch_paths ?? []).join('\n'), extra: portForm(a.ports), start: cmdLine(a.start_cmd), release: cmdLine(a.release_cmd), health: cmdLine(a.health_cmd),
  limits: limitForm(a),
  run: { port: String(a.port ?? ''), health: a.healthPath === null ? '' : a.healthPath || '/', cpu: String(a.cpu ?? ''), ram: String(a.ramMb ?? ''), disk: String(a.diskGb ?? ''), vms: a.replicas === undefined ? undefined : String(a.replicas), auto: autoForm(a) },
});
/** Turned on, it begins with the VMs that there are, and may add two. */
function autoForm({ autoscale: r, replicas: n = 1 }: App): AutoForm | undefined {
  if (r === undefined) return undefined;
  return { on: !!r, min: String(r?.min ?? n), max: String(r?.max ?? Math.min(MAX_VMS, n + 2)), cpu: String(r?.cpu ?? 70) };
}

/** The health path these edits come to. A blank one is `/`, or none at all: for an app that nobody opens, and for one that had an address and no path already. */
export const pathOf = (d: SettingsDraft, typed = d.run.health): string | null =>
  (typed.trim() ? healthPath(typed) : d.access.mode === 'none' || (d.from.healthPath === null && accessForm(d.from).mode !== 'none') ? null : '/');
/** What of an app is asked for with these edits: its health path over HTTP, a port, which its address needs too, and another port, which is an address. */
export const asksFor = (d: SettingsDraft): { http: boolean; port: boolean; extra: boolean } => {
  const open = d.access.mode !== 'none', http = !d.health.trim() && pathOf(d) !== null;
  return { http, port: open || http, extra: open || !!portForm(d.from.ports).name };
};

type SettingsBody = Record<string, unknown> & { start_cmd?: string[] | null; release_cmd?: string[] | null; health_cmd?: string[] | null };
/** Whether the form still says the image the app had when it was opened. */
const sameImage = (a: App, d: SettingsDraft) => d.source.kind === 'image' && a.source?.kind === 'image' && d.source.image.trim() === a.source.image;
/** The PATCH for what changed, and nothing else. `deploys`: the change only takes effect through a new release.
 *  The rest does not: the API applies the name, the paths a push has to touch, the number of VMs, sleeping and who can open it to the running app as it is, and the next
 *  release has a new time limit. */
export function settingsPatch(a: App, d: SettingsDraft): { body: SettingsBody; deploys: boolean } {
  const was = draftOf(a), asks = asksFor(d), body: SettingsBody = {};
  if (!fromFolder(a.source) && JSON.stringify(sourceOf(d.source)) !== JSON.stringify(sourceOf(was.source))) body.source = sourceOf(d.source);
  const num = (key: keyof RuntimeForm, to: string) => { if (d.run[key] !== was.run[key] && d.run[key] !== '') body[to] = Number(d.run[key]); };
  if (asks.port) num('port', 'port');
  num('cpu', 'cpu'); num('ram', 'ram_mb'); num('disk', 'disk_gb');
  // Not while a command is asked in its place. One that gets an address is asked for the path the form then shows.
  if (!d.health.trim() && a.source?.kind !== 'static' && (d.run.health.trim() !== was.run.health || (a.healthPath === null && asks.http))) body.health_path = pathOf(d);
  if (asks.http && d.allowAuth !== was.allowAuth) body.health_allow_auth = d.allowAuth;
  if (a.ports !== undefined && asks.extra && JSON.stringify(d.extra) !== JSON.stringify(was.extra)) body.ports = portsValue(d.extra);
  if (a.volumes !== undefined && volumesChanged(d.volumes, was.volumes)) body.volumes = volumesValue(d.volumes);
  if (a.start_cmd !== undefined && d.start.trim() !== was.start.trim()) body.start_cmd = cmdWords(d.start);
  if (a.release_cmd !== undefined && d.release.trim() !== was.release.trim()) body.release_cmd = cmdWords(d.release);
  if (a.health_cmd !== undefined && d.health.trim() !== was.health.trim()) body.health_cmd = cmdWords(d.health);
  // No release has the login of its image: with the same image, another login waits for the next deploy.
  const deploys = Object.keys(body).some((k) => k !== 'source' || !sameImage(a, d));
  for (const { field } of TIME_LIMITS) if (a[field] !== undefined && d.limits[field] !== was.limits[field]) body[field] = d.limits[field] === '' ? null : Number(d.limits[field]);
  const auto = d.run.auto;
  if (!auto?.on) { if (was.run.auto?.on) Object.assign(body, { autoscale: null, replicas: Number(d.run.vms) }); else num('vms', 'replicas'); }
  else if (JSON.stringify(auto) !== JSON.stringify(was.run.auto)) body.autoscale = { min: Number(auto.min), max: Number(auto.max), cpu: Number(auto.cpu) };
  if (a.watch_paths !== undefined && pathLines(d.watch).join('\n') !== was.watch) body.watch_paths = pathLines(d.watch);
  if (d.name.trim() !== was.name) body.name = d.name.trim() || null;
  if (a.sleep_after_minutes !== undefined && d.sleep !== was.sleep) body.sleep_after_minutes = sleepValue(d.sleep);
  if (a.access_mode !== undefined) Object.assign(body, accessPatch(d.access, a.access_mode));
  return { body, deploys };
}
const MOVED = 'The app was given another image while this page was open. It is shown now, and nothing was saved. Check the login, then save again.';
export const healthPath = (v: string) => `/${v.trim().replace(/^\/+/, '')}`;
export const vmsProblem = ({ auto, vms }: RuntimeForm): string | null => (!auto ? null : !auto.on ? (vms ? null : 'Enter the number of VMs.')
  : !auto.min || !auto.max || !auto.cpu ? 'Enter from how many to how many VMs, and the CPU to stay under.'
  : [auto.min, auto.max].some((n) => +n < 1 || +n > MAX_VMS) ? `An app runs in 1 to ${MAX_VMS} VMs.` : +auto.cpu < 10 || +auto.cpu > 90 ? 'Enter a CPU to stay under from 10 to 90.' : Number(auto.min) > Number(auto.max) ? 'An app cannot run from more VMs than to.' : null);
export const portProblem = (v: string) => (/^\d+$/.test(v) && +v >= 1 && +v <= 65535 ? null : 'Enter a port from 1 to 65535.');

export function Settings({ app, form, change: send }: { app: App; form: Draft<SettingsDraft>; change: Change<App> }) {
  const { api, ui } = useApps();
  const { draft, saving, err } = form;
  const [resets, setResets] = useState(0);   // Discard remounts the fields that keep a choice of their own
  const d = draft ?? draftOf(app);
  const change = (p: Partial<SettingsDraft>) => {
    const next = { ...d, ...p };
    // A mount row still blank, a secret about to be typed and a password without its user name are kept, though there is nothing of them to save yet.
    const begun = next.volumes.length !== volumeRows(next.from.volumes).length || (next.access.secret !== null && !!next.from.has_access_secret) || (next.source.kind === 'image' && !!next.source.password);
    form.edit(begun || Object.keys(settingsPatch(next.from, next).body).length ? next : null);
  };
  const { body, deploys } = settingsPatch(d.from, d), asks = asksFor(d);
  const live = ['replicas', 'autoscale', 'watch_paths', 'sleep_after_minutes', 'access_mode', 'access_secret'].some((k) => k in body), timed = TIME_LIMITS.some((l) => l.field in body);
  /** What of this is used by the next deploy, which saving it does not bring. */
  const later = deploys ? undefined : timed ? `${body.source ? 'The login and the time limits count from the next deploy.' : 'A new time limit counts from the next deploy.'}${live ? ' The rest applies at once.' : ''}`
    : body.source ? 'Saving does not redeploy the app. The login is used from the next deploy.' : undefined;
  // A static site's files are served with no VM: nothing listens, sleeps, mounts a volume or runs a command.
  const isGit = app.source?.kind === 'git', hasVm = app.source?.kind !== 'static';
  const org = useOrgVolumes(hasVm && app.volumes !== undefined, d.volumes.map((r) => r.volume));

  const save = async () => {
    // A password without its user name is in no edit yet, and is not left out without a word.
    const problem = (body.source || (d.source.kind === 'image' && d.source.password) ? sourceProblem(d.source) : null) || (asks.port ? portProblem(d.run.port) : null) || vmsProblem(d.run) || (hasVm && app.ports !== undefined && asks.extra ? extraPortProblem(d.extra, asks.port ? d.run.port : '', app.slug) : null) || cmdProblem('start', body.start_cmd) || cmdProblem('release', body.release_cmd) || cmdProblem('health', body.health_cmd) || TIME_LIMITS.map((l) => limitProblem(d.limits[l.field], l)).find(Boolean) || (d.access.mode === 'none' ? null : sleepProblem(d.sleep)) || accessProblem(d.access, !!d.from.has_access_secret) || (body.volumes ? volumesProblem(d.volumes, org.vols ?? []) : null);
    if (problem) { form.refuse(problem); return; }
    // A password is saved with its image, to be for no other. One that this form did not change must still be the app's: the
    // API would take it for a new one, and deploy the old image again.
    const keeps = sameImage(d.from, d) && !!body.source && 'image' in (body.source as object);
    const met: { app?: App } = {};
    const r = await form.save(async () => {
      if (keeps) {
        const seen = await api.get(`/v1/apps/${app.id}`, { quiet: true }) as App;
        if (!sameImage(seen, d)) { met.app = seen; throw new Error(MOVED); }
      }
      return api.patch(`/v1/apps/${app.id}`, body, { quiet: true });
    }, withAnswer) as any;
    if (met.app) {
      // What was typed stays, beside the source the app has by now.
      form.edit({ ...d, from: { ...d.from, source: met.app.source }, source: { ...formOf(met.app.source), user: d.source.user, password: d.source.password } });
      form.refuse(MOVED);
      return;
    }
    if (r?.source_not_live) ui.toast.info(SOURCE_NOT_LIVE);
    if (r?.deployment?.id || r?.redeploy_queued) go(afterDeployHref(app.id, r));
    else if (r) ui.toast.success('Saved');
  };
  const [auto, setAuto] = useState<boolean | null>(null);   // the switch while its save is on the way
  const toggle = async (on: boolean) => {
    setAuto(on);
    try { await send(() => api.patch(`/v1/apps/${app.id}`, { auto_deploy: on }, { quiet: true }), withAnswer); ui.toast.success(on ? 'Auto-deploy is on' : 'Auto-deploy is off'); } catch (e) { ui.toast.error(errText(e)); }
    setAuto(null);
  };
  const del = async () => {
    let gone: any;
    if (!await ui.confirm({
      title: `Delete ${app.slug}?`, body: 'The app stops, its URL goes away, and its deployments and variables are deleted. This cannot be undone.', confirmWord: app.slug, confirmLabel: 'Delete', danger: true,
      action: async () => { gone = await api.del(`/v1/apps/${app.id}`, { quiet: true }); },
    })) return;
    ui.toast.success(`${app.slug} was deleted`);
    if (gone?.release_cmd_may_have_run) ui.toast.info(RELEASE_MAY_HAVE_RUN);
    go('#apps');
  };
  return (
    <div className="ap-form">
      <Fields busy={saving}>
      {fromFolder(app.source) ? <section><h2 className="ap-h">Source</h2>
        <p className="ap-meta-item"><SourceMark source={app.source} /><span>Deployed from a folder with <code>pt app deploy</code></span></p>
      </section> : <section><h2 className="ap-h">Source</h2>
        <SourceKind value={d.source.kind} onChange={(kind) => change({ source: { ...d.source, kind } })} />
        <SourceFields form={d.source} onChange={(p) => change({ source: { ...d.source, ...p } })} />
        {d.source.kind === 'git' && <BuildFields form={d.source} onChange={(p) => change({ source: { ...d.source, ...p } })} />}
      </section>}
      {isGit && app.auto_deploy !== undefined && <section>
        <Switch label={<span className="font-medium">Deploy every push to {app.source?.kind === 'git' && app.source.ref ? app.source.ref : 'the default branch'}</span>} checked={auto ?? app.auto_deploy} disabled={auto !== null} onChange={(e) => toggle(e.target.checked)} />
        {app.watch_paths !== undefined && (auto ?? app.auto_deploy) && <Field label="Only when these files change" optional>
          <Textarea className="ap-cmd" rows={Math.min(8, Math.max(2, d.watch.split('\n').length))} value={d.watch} placeholder={'apps/web\npackages/ui'} spellCheck={false} autoComplete="off" autoCapitalize="off" onChange={(e) => change({ watch: e.target.value })} /></Field>}
        {app.git_webhook && <Webhook hook={app.git_webhook} />}
      </section>}
      {isGit && app.auto_deploy === undefined && app.git_webhook && <section><h2 className="ap-h">Deploy on push</h2><Webhook hook={app.git_webhook} /></section>}
      {app.deploy_hook !== undefined && <DeployHook app={app} change={send} />}
      {hasVm && <section><h2 className="ap-h">Runtime</h2><RuntimeFields form={d.run} port={asks.port} path={!d.health.trim()} noPath={pathOf(d, '') === null ? 'None: its program runs' : undefined} pathHelp={asks.http && pathOf(d, '') === null ? 'Leave it empty if the app answers no HTTP.' : undefined} usual={usualSize(app)} onChange={(p) => change({ run: { ...d.run, ...p } })} />
        {asks.http && app.health_allow_auth !== undefined && <Checkbox label="Healthy on 401 and 403 too" checked={d.allowAuth} onChange={(e) => change({ allowAuth: e.target.checked })} />}</section>}
      {hasVm && app.ports !== undefined && asks.extra && <section><h2 className="ap-h">Extra port</h2>
        <PortFields app={app} value={d.extra} onChange={(extra) => change({ extra })} /></section>}
      {hasVm && app.start_cmd !== undefined && <CommandField label="Start command" value={d.start} placeholder="The image’s own command" onChange={(start) => change({ start })} />}
      {hasVm && app.release_cmd !== undefined && <CommandField label="Release command" value={d.release} placeholder="npm run migrate" onChange={(release) => change({ release })} />}
      {hasVm && app.health_cmd !== undefined && <CommandField label="Health command" value={d.health} placeholder="pg_isready -q" onChange={(health) => change({ health })} />}
      {hasVm && app.start_timeout_minutes !== undefined && <section><h2 className="ap-h">Time limits</h2><LimitFields value={d.limits} onChange={(limits) => change({ limits })} /></section>}
      {hasVm && app.volumes !== undefined && <section><h2 className="ap-h">Volumes</h2>
        <VolumesEditor rows={d.volumes} org={org} onChange={(volumes) => change({ volumes })} />
        {isGit && body.volumes !== undefined && !app.git_webhook?.via_github_app && <p className="ap-sub" role="status">The push webhook’s secret changes with the mounts. After saving, update the secret in the repository’s webhook settings.</p>}</section>}
      {hasVm && app.sleep_after_minutes !== undefined && d.access.mode !== 'none' && <section><h2 className="ap-h">Sleep when idle</h2>
        <SleepFields key={resets} value={d.sleep} onChange={(sleep) => change({ sleep })} /></section>}
      {app.access_mode !== undefined && <section><h2 className="ap-h">Access</h2>
        <AccessFields value={d.access} stored={!!d.from.has_access_secret} onChange={(access) => change({ access })} /></section>}
      <section><h2 className="ap-h">Display name</h2><Input aria-label="Display name" value={d.name} maxLength={128} placeholder={app.slug} onChange={(e) => change({ name: e.target.value })} /></section>
      </Fields>
      <SaveBar show={Object.keys(body).length > 0 || !!err} busy={saving} deploys={deploys && app.state !== 'stopped' && !!app.deployments?.length} live={live} say={later} err={err} onSave={save} onReset={() => { form.edit(null); setResets((n) => n + 1); }} />
      <section className="ap-delete"><h2 className="ap-h">Delete app</h2><Button variant="danger-outline" onClick={del}>Delete</Button></section>
    </div>
  );
}

/** A form's fields, locked while what they say is being sent: an edit then would be shown, not sent, and lost. `inert`
 *  is the browser's lock; what gets past it (an older browser, a click already on its way) stops here. */
export function Fields({ busy, children }: { busy: boolean; children: ReactNode }) {
  const stop = busy ? (e: SyntheticEvent) => { e.preventDefault(); e.stopPropagation(); } : undefined;
  return <div className="ap-fields" inert={busy} onClickCapture={stop} onChangeCapture={stop} onKeyDownCapture={stop}>{children}</div>;
}

/** Another port the app answers on, at an address of its own. */
export function PortFields({ app, value, onChange }: { app: Pick<App, 'slug' | 'url'>; value: PortForm; onChange: (v: PortForm) => void }) {
  const bad = portNameProblem(value.name, app.slug), url = bad ? '' : portUrl(app, value.name);
  return (
    <>
      <div className="ap-two ap-two-even">
        <Field label="Name" error={bad ?? undefined}><Input value={value.name} placeholder="admin" spellCheck={false} autoComplete="off" autoCapitalize="none" onChange={(e) => onChange({ ...value, name: e.target.value.trim().toLowerCase() })} /></Field>
        <Field label="Port"><Input value={value.port} placeholder="9000" inputMode="numeric" onChange={(e) => onChange({ ...value, port: e.target.value.replace(/\D/g, '') })} /></Field>
      </div>
      {url && <div className="ap-header"><code>{url}</code><Copy value={url} what="Address" /></div>}
      {url && <p className="ap-sub" role="status">Whoever can open the app can open this address too.</p>}
    </>
  );
}

/** How long the app may take to start, and its release command to run. Empty: the usual time. */
export const LimitFields = ({ value, onChange }: { value: LimitForm; onChange: (v: LimitForm) => void }) => (
  <div className="ap-two ap-two-even">{TIME_LIMITS.map((l) => <Field key={l.field} label={l.label} error={limitProblem(value[l.field], l) ?? undefined}>
    <Input value={value[l.field]} placeholder={String(l.usual)} inputMode="numeric" onChange={(e) => onChange({ ...value, [l.field]: e.target.value })} /></Field>)}</div>
);

const CommandField = ({ label, value, placeholder, onChange }: { label: string; value: string; placeholder: string; onChange: (v: string) => void }) => (
  <section><h2 className="ap-h">{label}</h2>
    <Textarea aria-label={label} className="ap-cmd" rows={Math.min(8, value.split('\n').length)} value={value} placeholder={placeholder} spellCheck={false} autoComplete="off" autoCapitalize="off" onChange={(e) => onChange(e.target.value)} /></section>
);

const SLEEP_CHOICES: Array<[string, string | null]> = [['Always on', null], ...SLEEP_PRESETS.map((n): [string, string] => [n % 60 ? `${n} min` : `${n / 60} h`, String(n)])];
/** Always on, a usual wait, or any other number of minutes. */
export function SleepFields({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const [own, setOwn] = useState(false);   // "Other" was picked: its field stays open while the minutes are typed
  const other = own || (value !== null && !SLEEP_CHOICES.some(([, v]) => v === value));
  const pick = (v: string | null, o = false) => { setOwn(o); onChange(v); };
  return (
    <>
      <div className="ap-presets" role="group" aria-label="Sleep after">
        {SLEEP_CHOICES.map(([label, v]) => <button key={label} type="button" aria-pressed={!other && value === v} onClick={() => pick(v)}>{label}</button>)}
        <button type="button" aria-pressed={other} onClick={() => pick(value ?? '30', true)}>Other</button>
      </div>
      {other && <Field label="Minutes idle" error={sleepProblem(value) ?? undefined}>
        <Input className="ap-sleep-min" value={value ?? ''} placeholder={`1 to ${SLEEP_MAX}`} inputMode="numeric" onChange={(e) => onChange(e.target.value)} /></Field>}
      {value !== null && <p className="ap-sub" role="status">Background jobs stop while your app sleeps.</p>}
    </>
  );
}

const ACCESS_MODES = [['public', 'Public', GlobeSimple], ['password', 'Password', Password], ['token', 'Token', Key], ['none', 'No address', LinkBreak]] as const;
/** How a client sends the token (apps/api/src/apps/access.ts). */
const TOKEN_HEADER = 'x-pt-app-token: YOUR_TOKEN';
/** Anyone, whoever has the secret, or nobody. A stored one shows as dots until it is replaced. */
export function AccessFields({ value, stored, onChange }: { value: AccessForm; stored: boolean; onChange: (v: AccessForm) => void }) {
  const [show, setShow] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const kept = stored && value.secret === null;
  const swap = (secret: string | null) => { setShow(false); onChange({ ...value, secret }); requestAnimationFrame(() => (box.current?.querySelector('input, button') as HTMLElement | null)?.focus()); };
  return (
    <>
      <div className="ap-presets" role="group" aria-label="Access">
        {ACCESS_MODES.map(([mode, label, Icon]) => <button key={mode} type="button" aria-pressed={value.mode === mode} onClick={() => onChange({ ...value, mode })}><Icon size={16} aria-hidden />{label}</button>)}
      </div>
      {value.mode === 'none' && <p className="ap-sub" role="status">Nobody can open it. For workers, bots and databases.</p>}
      {hasSecret(value.mode) && <div className="ap-secret" ref={box}>
        {kept
          ? <div className="ap-env-sealed"><span aria-label={`Stored ${value.mode}`}>••••••••••</span><Button variant="ghost" size="sm" aria-label={`Replace the ${value.mode}`} onClick={() => swap('')}>Replace</Button></div>
          : <><Input aria-label={value.mode === 'token' ? 'Token' : 'Password'} type={show ? 'text' : 'password'} value={value.secret ?? ''} placeholder="8 to 512 characters" autoComplete="new-password" spellCheck={false} onChange={(e) => onChange({ ...value, secret: e.target.value })} />
            <Button variant="ghost" icon aria-label={`${show ? 'Hide' : 'Show'} the ${value.mode}`} onClick={() => setShow(!show)}>{show ? <EyeSlash aria-hidden /> : <Eye aria-hidden />}</Button>
            {stored && <Button variant="ghost" onClick={() => swap(null)}>Cancel</Button>}</>}
      </div>}
      {value.mode === 'token' && <div className="ap-header"><code>{TOKEN_HEADER}</code><Copy value={TOKEN_HEADER} what="Header" /></div>}
    </>
  );
}

/** Stays in view while there is something to save, and says what saving does, or why it was refused. `say` and `label`: in other words than usual. */
export function SaveBar({ show, busy, deploys, live, say, label, err, onSave, onReset }: { show: boolean; busy: boolean; deploys: boolean; live?: boolean; say?: string; label?: string; err?: string; onSave: () => void; onReset: () => void }) {
  if (!show) return null;
  return (
    <div className="ap-save">
      {err ? <p key="err" role="alert" className="ap-danger">{err}</p> : <p>{say ?? (deploys ? 'Saving redeploys the app. The live release serves until the new one is healthy.' : live ? 'Saving applies at once, without a redeploy.' : 'You have unsaved changes.')}</p>}
      <div className="flex gap-2"><Button variant="ghost" disabled={busy} onClick={onReset}>Discard</Button>
        <Button variant="accent" loading={busy} onClick={onSave}>{deploys && <Rocket aria-hidden />}{label ?? (deploys ? 'Save and redeploy' : 'Save')}</Button></div>
    </div>
  );
}

export function BuildFields({ form, onChange }: { form: SourceForm; onChange: (p: Partial<SourceForm>) => void }) {
  return (
    <div className="ap-two ap-two-even">
      <Field label="Subdirectory" optional><Input value={form.subdir} placeholder="apps/web" spellCheck={false} autoComplete="off" autoCapitalize="none" onChange={(e) => onChange({ subdir: e.target.value })} /></Field>
      <Field label="Dockerfile" optional><Input value={form.dockerfile} placeholder="Found automatically" spellCheck={false} autoComplete="off" autoCapitalize="none" onChange={(e) => onChange({ dockerfile: e.target.value })} /></Field>
    </div>
  );
}

/** As many as the API runs of one app. */
const MAX_VMS = 10;
const CPUS = [1, 2, 4, 8, 16], RAMS = [384, 512, 1024, 2048, 4096, 8192, 16384, 32768];
/** The usual sizes, plus the app's own when it has another one. */
const withOwn = (xs: number[], v: string) => (v && !xs.includes(+v) ? [...xs, +v].sort((a, b) => a - b) : xs);
/** How many VMs: a number, or a range in which the platform sets it. In the columns of the size above it. */
function VmsFields({ vms, auto, onChange }: { vms: string; auto: AutoForm; onChange: (p: Partial<RuntimeForm>) => void }) {
  const change = (p: Partial<AutoForm>) => onChange({ auto: { ...auto, ...p } });
  return (
    <div className="ap-three">
      <div className={auto.on ? 'ui-field col-span-full' : 'ui-field'}><span className="ui-label" aria-hidden>VMs</span>
        <Switch className="ap-auto" label="Automatic" aria-label="Automatic number of VMs" checked={auto.on} onChange={(e) => change({ on: e.target.checked })} /></div>
      {auto.on ? <>
        <SizeField id="ap-vms-min" label="From" min={1} max={MAX_VMS} value={auto.min} onChange={(min) => change({ min })} />
        <SizeField id="ap-vms-max" label="To" min={1} max={MAX_VMS} value={auto.max} onChange={(max) => change({ max })} />
        <SizeField id="ap-vms-cpu" label="CPU under (%)" min={10} max={90} value={auto.cpu} onChange={(cpu) => change({ cpu })} />
      </> : <SizeField id="ap-vms" label="Number" min={1} max={MAX_VMS} value={vms} onChange={(n) => onChange({ vms: n })} />}
    </div>
  );
}
/** `asked` false: nothing opens the app, so it needs neither a port nor a path; `port` or `path` false: not that one. `noPath`: what a blank path means, when that is not `/`.
 *  `anyPort`: it may be left to the Dockerfile. `usual`: what a field that is not set stands for, shown in it. */
export function RuntimeFields({ form, onChange, asked = true, port = true, path = true, noPath = '/', pathHelp, anyPort = false, usual = {} }: { form: RuntimeForm; asked?: boolean; port?: boolean; path?: boolean; noPath?: string; pathHelp?: string; onChange: (p: Partial<RuntimeForm>) => void; anyPort?: boolean; usual?: { cpu?: string; ram?: string; disk?: string } }) {
  return (
    <>
      {asked && (port || path) && <div className={port && path ? 'ap-two ap-two-even' : undefined}>
        {port && <Field label="Port" error={(anyPort && !form.port ? null : portProblem(form.port)) ?? undefined}><Input value={form.port} placeholder={anyPort ? 'From the Dockerfile' : undefined} inputMode="numeric" onChange={(e) => onChange({ port: e.target.value.replace(/\D/g, '') })} /></Field>}
        {path && <Field label="Health path" help={pathHelp}><Input value={form.health} placeholder={noPath} spellCheck={false} autoCapitalize="none" onChange={(e) => onChange({ health: e.target.value })} /></Field>}
      </div>}
      <div className={form.vms !== undefined && !form.auto ? 'ap-three ap-four' : 'ap-three'}>
        <Field label="CPU"><PlatinumSelect className="input w-full" value={form.cpu} onChange={(e) => onChange({ cpu: e.target.value })}>
          {!form.cpu && <option value="">{usual.cpu ?? 'Default'}</option>}{withOwn(CPUS, form.cpu).map((n) => <option key={n} value={n}>{`${n} vCPU`}</option>)}</PlatinumSelect></Field>
        <Field label="Memory"><PlatinumSelect className="input w-full" value={form.ram} onChange={(e) => onChange({ ram: e.target.value })}>
          {!form.ram && <option value="">{usual.ram ?? 'Default'}</option>}{withOwn(RAMS, form.ram).map((n) => <option key={n} value={n}>{fmtMem(n)}</option>)}</PlatinumSelect></Field>
        <SizeField id="ap-disk" label="Disk (GiB)" min={2} max={100} value={form.disk} usual={usual.disk} onChange={(disk) => onChange({ disk })} />
        {form.vms !== undefined && !form.auto && <SizeField id="ap-vms" label="VMs" min={1} max={MAX_VMS} value={form.vms} onChange={(vms) => onChange({ vms })} />}
      </div>
      {form.vms !== undefined && form.auto && <VmsFields vms={form.vms} auto={form.auto} onChange={onChange} />}
    </>
  );
}
const SizeField = ({ id, label, min, max, value, usual, onChange }: { id: string; label: string; min: number; max: number; value: string; usual?: string; onChange: (v: string) => void }) => (
  <div className="ui-field"><label className="ui-label" htmlFor={id}>{label}</label><NumberField id={id} min={min} max={max} value={value} placeholder={usual} onChange={(e: any) => onChange(String(e.target.value))} /></div>
);

export function SourceKind({ value, onChange }: { value: SourceForm['kind']; onChange: (k: SourceForm['kind']) => void }) {
  const opts = [['git', 'Repository'], ['image', 'Docker image']] as const;
  return (
    <div className="ap-kind" role="radiogroup" aria-label="Deploy from">
      {opts.map(([k, label]) => (
        <button key={k} type="button" role="radio" aria-checked={value === k} tabIndex={value === k ? 0 : -1} data-k={k} onClick={() => onChange(k)}
          onKeyDown={(e) => { if (!e.key.startsWith('Arrow')) return; e.preventDefault(); const n = k === 'git' ? 'image' : 'git'; onChange(n); (e.currentTarget.parentElement?.querySelector(`[data-k="${n}"]`) as HTMLElement | null)?.focus(); }}>
          <KindMark kind={k} />{label}
        </button>
      ))}
    </div>
  );
}
function KindMark({ kind }: { kind: SourceForm['kind'] }) {
  const mask = `url(https://cdn.simpleicons.org/${kind === 'git' ? 'github' : 'docker'}) center / contain no-repeat`;
  return <span aria-hidden className="inline-block size-[18px] shrink-0 bg-current" style={{ mask, WebkitMask: mask }} />;
}

/** A secret address that deploys the app when something POSTs to it. The API answers it once, so it is shown until the page is left. On the
 *  API's own host, and first with its key in a header: what a request passes on its way can log its address. */
function DeployHook({ app, change }: { app: App; change: Change<App> }) {
  const { api, ui } = useApps();
  const [url, setUrl] = useState(''), [bare, key] = url.split('?key='), [busy, setBusy] = useState(false);
  const hook = app.deploy_hook, at = `/v1/apps/${app.id}/deploy-hook`;
  const make = async () => {
    const r = await change(() => api.post(at, {}, { quiet: true }), (a, r: any) => a && { ...a, deploy_hook: { created_at: r.created_at } }) as any;
    setUrl(API_ORIGIN.replace(/\/+$/, '') + r.path);
  };
  const create = async () => { setBusy(true); try { await make(); } catch (e) { ui.toast.error(errText(e)); } setBusy(false); };
  const replace = () => ui.confirm({ title: 'Replace the deploy hook?', body: 'You get a new address. The one you have now stops working at once.', confirmLabel: 'Replace', action: make });
  const remove = () => ui.confirm({ title: 'Remove the deploy hook?', body: 'Its address stops working at once.', confirmLabel: 'Remove', danger: true,
    action: async () => { await change(() => api.del(at, { quiet: true }), (a) => a && { ...a, deploy_hook: null }); setUrl(''); } });
  return (
    <section><h2 className="ap-h">Deploy hook</h2>
      {!hook ? <div><Button loading={busy} onClick={create}><LinkSimple aria-hidden />Create deploy hook</Button></div> : <div className="ap-hooks">
        {url && <><p className="ap-sub" role="status">Copy it now, it is not shown again. Use the address only in a tool that cannot send a header.</p>
          {[['Command', `curl -X POST -H "Authorization: Bearer ${key}" ${bare}`], ['Address', url]].map(([what, value]) => <div key={what} className="ap-hook"><span>{what}</span><code>{value}</code><Copy value={value} what={what} /></div>)}</>}
        <div className="flex flex-wrap items-center gap-2"><span className="ap-sub">Created <Ago at={hook.created_at} /></span>
          <Button variant="ghost" size="sm" onClick={replace}><ArrowsClockwise aria-hidden />Replace</Button><Button variant="ghost" size="sm" onClick={remove}><Trash aria-hidden />Remove</Button></div></div>}
    </section>
  );
}

/** What to paste into the repository's webhook settings. A reader without write access gets no secret. */
function Webhook({ hook }: { hook: NonNullable<App['git_webhook']> }) {
  const { ui } = useApps();
  const [show, setShow] = useState(false), [own, setOwn] = useState(false);
  const url = window.location.origin + hook.path;
  const copy = (v: string, what: string) => navigator.clipboard.writeText(v).then(() => ui.toast.success(`${what} copied`)).catch(() => {});
  const row = (label: string, value: string, shown: ReactNode, more?: ReactNode) => (
    <div className="ap-hook"><span>{label}</span><code>{shown}</code><span className="flex">{more}<Button variant="ghost" size="sm" icon aria-label={`Copy ${label.toLowerCase()}`} onClick={() => copy(value, label)}><CopySimple aria-hidden /></Button></span></div>
  );
  // GitHub does not say whether the App's webhook is on, so the repository's own stays at hand.
  if (hook.via_github_app && !own) return (
    <div className="ap-hooks">
      <p className="ap-sub">The GitHub App is set up to send this repository’s pushes. If they do not arrive, its webhook may be off.</p>
      <div><Button variant="ghost" size="sm" onClick={() => setOwn(true)}>Add a webhook instead</Button></div>
    </div>
  );
  return (
    <div className="ap-hooks">
      <p className="ap-sub">Pushes reach Platinum through a webhook. Add one in the repository’s settings with these values, the JSON content type and the push event.</p>
      {row('Payload URL', url, url)}
      {hook.secret && row('Secret', hook.secret, show ? hook.secret : '••••••••••••••••', <Button variant="ghost" size="sm" icon aria-label={show ? 'Hide secret' : 'Show secret'} onClick={() => setShow(!show)}>{show ? <EyeSlash aria-hidden /> : <Eye aria-hidden />}</Button>)}
    </div>
  );
}
