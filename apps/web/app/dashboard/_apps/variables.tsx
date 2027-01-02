'use client';

// An app's variables. Saving starts a deployment, because a running app keeps the values it started with.

import { SOURCE_NOT_LIVE, afterDeployHref, buildRows, envChanged, envProblem, envValues, runtimePatch, runtimeRows, withAnswer, type App, type EnvRow } from '@/lib/apps';
import { go, useApps, type Draft } from './parts';
import { EnvEditor } from './env-editor';
import { Fields, SaveBar } from './settings';

/** Edits in progress, with what they started from: a save compares against that, not against what a poll brought in. */
export type EnvDraft = { from: App; run: EnvRow[]; build: EnvRow[] };

export function Variables({ app, form }: { app: App; form: Draft<EnvDraft> }) {
  const { api, ui } = useApps();
  const { draft, saving, err } = form;
  const from = draft?.from ?? app;
  const base = { run: runtimeRows(from.runtime_env), build: buildRows(from) };
  const { run, build } = draft ?? base;
  const change = (p: Partial<Pick<EnvDraft, 'run' | 'build'>>) => {
    const next = { from, run, build, ...p };
    form.edit(next.run.length !== base.run.length || next.build.length !== base.build.length || envChanged(next.run, base.run) || envChanged(next.build, base.build) ? next : null);
  };
  const save = async () => {
    const problem = envProblem(run) || envProblem(build);
    if (problem) { form.refuse(problem); return; }
    const r = await form.save(() => api.patch(`/v1/apps/${app.id}`, {
        ...(envChanged(run, base.run) ? { runtime_env: runtimePatch(from.runtime_env, run) } : {}),
        ...(envChanged(build, base.build) ? { build_env: from.build_env ? runtimePatch(from.build_env, build) : envValues(build) } : {}),
      }, { quiet: true }), withAnswer) as any;
    if (r?.source_not_live) ui.toast.info(SOURCE_NOT_LIVE);
    if (r?.deployment?.id || r?.redeploy_queued) go(afterDeployHref(app.id, r));
    else if (r) ui.toast.success('Saved. The next deployment uses these values.');
  };
  const live = app.state !== 'stopped' && !!app.deployments?.length;
  return (
    <div className="ap-form ap-form-wide">
      <Fields busy={saving}>
      <section><h2 className="ap-h">App variables</h2><p className="ap-sub">The app reads these while it runs. The port to listen on is set as PORT.</p>
        <EnvEditor label="App variables" rows={run} runtime onChange={(rows) => change({ run: rows })} /></section>
      <section><h2 className="ap-h">Build variables</h2><p className="ap-sub">Only the build sees these.</p>
        <EnvEditor label="Build variables" rows={build} runtime={!!app.build_env} onChange={(rows) => change({ build: rows })} /></section>
      </Fields>
      <SaveBar show={!!draft} busy={saving} deploys={live} err={err} onSave={save} onReset={() => form.edit(null)} />
      {!draft && <p className="ap-sub">{live ? 'Saving a change redeploys the app. The live release keeps serving until the new one is healthy.' : 'Changes apply the next time the app is deployed or started.'}</p>}
    </div>
  );
}
