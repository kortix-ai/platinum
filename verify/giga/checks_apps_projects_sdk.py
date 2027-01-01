"""Projects as an SDK user handles them. Beside checks_apps_projects.py, which asks the API itself."""
import json

from checks_apps import _name, _named, _sdk, apps_on
from checks_cli_volume_labels import _cli
from core import Fail, check

# An app without a source: nothing is deployed, so this needs no VM.
SDK_PROJECTS = """
const { Platinum } = await import(process.argv[2]);
const pt = new Platinum({ token: process.env.PLATINUM_API_KEY, apiUrl: process.env.PLATINUM_API_URL });
const say = (step, saw) => console.log(JSON.stringify({ step, ...saw }));
const name = process.argv[3], { projects } = pt.apps;
const p = await projects.create({ name });
let app;
try {
  say('taken', await projects.create({ name }).then(() => ({}), (e) => ({ status: e.status, code: e.code })));
  await projects.update(p.id, { runtime_env: { A: '1', T: { value: 'shh', secret: true } } });
  await projects.update(p.id, { env_mode: 'merge', runtime_env: { A: null, B: '2' } });
  say('env', { env: (await projects.get(p.id)).runtime_env });
  app = await pt.apps.create({ slug: name, port: 80, project_id: p.id });
  const has = (await projects.list()).find((q) => q.id === p.id).apps.map((a) => a.slug);
  say('inside', { app: app.project_id === p.id, list: has.length === 1 && has[0] === name });
  say('deploy', await projects.deploy(p.id));
  say('kept', await projects.delete(p.id).then(() => ({}), (e) => ({ status: e.status, code: e.code })));
  say('out', { project: (await pt.apps.update(app.id, { project_id: null })).project_id });
} finally {
  if (app) await pt.apps.delete(app.id);
  say('gone', { deleted: (await projects.delete(p.id)).deleted });
}
"""


@check("apps.sdk_ts_projects", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_ts_projects(ctx):
    """This revision's TypeScript SDK makes a project, shares variables, puts an app in it and takes it out; a project with an app is not deleted, and one without is."""
    slug = _name(ctx)
    with _cli() as cli, apps_on(ctx) as apps:
        code, saw, err = _sdk(cli, ctx, SDK_PROJECTS, slug)
        _named(apps, slug)  # still there only if the flow stopped half way
    want = {"taken": {"status": 409, "code": "project_name_taken"}, "env": {"env": {"T": {"secret": True}, "B": {"secret": False, "value": "2"}}},
            "inside": {"app": True, "list": True}, "deploy": {"deployments": [], "refused": []}, "kept": {"status": 409, "code": "project_has_apps"},
            "out": {"project": None}, "gone": {"deleted": True}}
    ctx.metric("apps_sdk_ts_project_steps", sum(saw.get(k) == v for k, v in want.items()))
    if code or saw != want:
        raise Fail(f"exit {code}, saw {json.dumps(saw)[:400]}: {err}")
