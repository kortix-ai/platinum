"""The GitLab custom executor (packages/ci-gitlab) against a live API: what it refuses before any VM.

A GitLab job's variables are written by whoever can push its .gitlab-ci.yml, so the executor must not
let them pick the job's credential or its caches. These checks run the executor's real `prepare` stage
(from source, under bun) against the target with the giga key as the operator's shared key, and a
job environment as gitlab-runner hands it (CUSTOM_ENV_*):

* a job whose OIDC token the API refuses fails, and the shared key is never used for it;
* a job that lists its own caches on a runner that does not allow it fails before a VM exists;
* a `{project}` cache tag under the shared key fails (the job could set its own CI_PROJECT_PATH_SLUG).

Each case must exit with gitlab-runner's build-failure code and create nothing. If a case does create a
VM (the executor fell back to the key), the check runs the executor's `cleanup` to delete it, then fails.
Needs bun (the package's TypeScript runs as is under bun): on PATH or in one of gutil.tool_dirs(), since the lane's
giga runs with systemd's default PATH. Skipped without it.
"""
import base64
import json
import os
import re
import subprocess
import tempfile

import gutil as g
from core import Fail, Skip, check

CLI_REL = os.path.join("packages", "ci-gitlab", "src", "cli.ts")
# The lane's giga is a copy of verify/giga alone (preprod-gate.sh stages verify/giga and verify/compat). While it runs,
# lane-roll.sh's remote.sh holds the whole tree of the commit the lane serves at /root/lane-roll/<sha12>/tree.
LANE_ROLL = "/root/lane-roll"
BUILD_FAIL, SYS_FAIL = 11, 12
CREATED = re.compile(r"runner VM (sbx_[A-Za-z0-9_]+)|creating a \S+ \S+ runner VM")


def _b64u(o) -> str:
    return base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")


def fake_token(run_id: str) -> str:
    """A JWT-shaped token no trust admits: unsigned, from an issuer that does not exist."""
    claims = {"iss": "https://gitlab.invalid", "aud": "giga", "sub": f"project_path:giga/{run_id}:ref_type:branch:ref:main",
              "project_path": f"giga/{run_id}", "project_id": "1", "ref_protected": "true"}
    return f"{_b64u({'alg': 'RS256', 'typ': 'JWT'})}.{_b64u(claims)}.c2ln"


def job_env(ctx, state_dir: str, job_id: str, extra: dict) -> dict:
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CUSTOM_ENV_", "PLATINUM_"))}
    env.update({
        "PLATINUM_API_URL": ctx.t.api, "PLATINUM_API_KEY": ctx.t.key, "PLATINUM_STATE_DIR": state_dir,
        "PLATINUM_GITLAB_HELPER_URL": "none", "PLATINUM_START_DOCKER": "0", "PLATINUM_BOOT_TIMEOUT": "120",
        "BUILD_FAILURE_EXIT_CODE": str(BUILD_FAIL), "SYSTEM_FAILURE_EXIT_CODE": str(SYS_FAIL),
        "CUSTOM_ENV_CI_JOB_ID": job_id, "CUSTOM_ENV_CI_SERVER_HOST": "giga.invalid", "CUSTOM_ENV_CI_RUNNER_ID": "1",
        "CUSTOM_ENV_CI_PROJECT_PATH_SLUG": "giga-app", "CUSTOM_ENV_CI_JOB_TIMEOUT": "300",
    })
    env.update(extra)
    return env


def stage(bun: str, cli: str, stage_name: str, env: dict) -> subprocess.CompletedProcess:
    try:
        return subprocess.run([bun, cli, stage_name], env=env, capture_output=True, text=True, timeout=300,
                              cwd=os.path.dirname(cli))
    except (OSError, ValueError) as e:   # the box could not start bun: not the executor's verdict
        raise Skip(f"`{bun} {cli} {stage_name}` did not start: {type(e).__name__}: {e}") from e


def lane_trees(ctx) -> list[str]:
    """The extracted tree of the commit the target serves (GET / sourceVersion git:<sha12>), when this box rolled it."""
    try:
        code, body = g.raw(ctx, "GET", "/", auth=False)
        ver = (json.loads(body).get("sourceVersion") or "") if code == 200 else ""
    except Exception:  # noqa: BLE001 — no version means no lane tree to look in
        ver = ""
    m = re.fullmatch(r"git:([0-9a-f]{12})", ver)
    return [os.path.join(LANE_ROLL, m.group(1), "tree")] if m else []


def executor(ctx) -> tuple[str, str]:
    """(bun, cli.ts) once `bun cli.ts version` runs on this box; else a Skip that says what the box lacks. What the
    box has (a runtime, the package's files, a cwd) is never the executor's verdict, so it is never an ERROR."""
    try:
        bun = g.find_tool("bun")
        if not bun:
            raise Skip(f"no bun on PATH or in {', '.join(g.tool_dirs())} (the executor runs from packages/ci-gitlab/src under bun)")
        cli = g.find_in_repo(CLI_REL, extra=lane_trees(ctx))
        if cli is None:
            raise Skip(f"no {CLI_REL} beside {g.REPO}, under GIGA_REPO/PT_REPO or {LANE_ROLL}/<sha12>/tree")
        cli = str(cli)
        v = subprocess.run([bun, cli, "version"], capture_output=True, text=True, timeout=60, cwd=os.path.dirname(cli))
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        raise Skip(f"the executor cannot start on this box: {type(e).__name__}: {e}") from e
    if v.returncode != 0 or "platinum-gitlab-executor" not in v.stdout:
        tail = " | ".join((v.stderr + v.stdout).strip().splitlines()[-2:])[:300]
        raise Skip(f"`{bun} {cli} version` exit {v.returncode} on this box: {tail}")
    ctx.note(f"bun {bun}, executor {cli}: {v.stdout.strip()}")
    return bun, cli


@check("ci_gitlab.refuses_before_vm", "meta", kind="correctness", cost="light")
def refuses_before_vm(ctx):
    """The GitLab executor fails closed: a refused OIDC token never falls back to the shared key, and a
    job cannot replace the operator's caches or name a cache after a project it did not prove; each
    case is a build failure with no VM created."""
    bun, cli = executor(ctx)
    cases = [
        ("refused OIDC token", {"CUSTOM_ENV_PLATINUM_ID_TOKEN": fake_token(ctx.run_id)}, "refused this job's OIDC token|never falls back"),
        ("job cache list", {"PLATINUM_RUNNER_CACHES": "giga-ops:/ci-cache/ops",
                            "CUSTOM_ENV_PLATINUM_RUNNER_CACHES": "other-project-deps:/ci-cache/ops"}, "PLATINUM_JOB_CACHES"),
        ("{project} under the shared key", {"PLATINUM_RUNNER_CACHES": "{project}-deps:/ci-cache/deps",
                                            "CUSTOM_ENV_CI_PROJECT_PATH_SLUG": "victim-app"}, r"\{project\}"),
    ]
    errs = []
    with tempfile.TemporaryDirectory(prefix="giga-ci-gitlab-") as d:
        for i, (name, extra, want) in enumerate(cases):
            env = job_env(ctx, os.path.join(d, "state"), f"{ctx.run_id}-{i}"[:60], extra)
            p = stage(bun, cli, "prepare", env)
            out = p.stderr + p.stdout
            created = CREATED.search(out)
            if created:
                c = stage(bun, cli, "cleanup", env)   # deletes the VM the executor made
                for sid in re.findall(r"runner VM (sbx_[A-Za-z0-9_]+)", out + c.stderr):
                    ctx.adopt(sid)
                errs.append(f"{name}: prepare created a runner VM (exit {p.returncode})")
                continue
            if "falling back to PLATINUM_API_KEY" in out:
                errs.append(f"{name}: the executor fell back to the shared key")
            if p.returncode != BUILD_FAIL and not (name.startswith("refused") and p.returncode == SYS_FAIL):
                errs.append(f"{name}: exit {p.returncode}, wanted the build-failure code {BUILD_FAIL}")
            if not re.search(want, out):
                tail = " | ".join(out.strip().splitlines()[-2:])[:300]
                errs.append(f"{name}: wanted /{want}/ in the job log, got: {tail}")
    if errs:
        raise Fail("; ".join(errs))
    ctx.note(f"{len(cases)} cases refused before any VM")


@check("ci_gitlab.refused_token_gets_no_vm", "meta", kind="correctness", cost="light")
def refused_token_gets_no_vm(ctx):
    """The API half of the executor's refuse-before-VM, over HTTP alone (no bun, no package files): a job's OIDC
    token that no trust admits is refused at POST /v1/auth/oidc/exchange with a 4xx and no key, and the same
    token presented as a bearer cannot create a runner VM. The executor turns that refusal into a build failure
    and never falls back to the shared key (ci_gitlab.refuses_before_vm, packages/ci-gitlab test/trust.test.ts)."""
    token = fake_token(ctx.run_id)
    js = {"Content-Type": "application/json"}
    code, body = g.raw(ctx, "POST", "/v1/auth/oidc/exchange", data=json.dumps({"token": token}).encode(),
                       headers=js, auth=False)
    ctx.calls.append(("POST", "/v1/auth/oidc/exchange", code))
    text = body.decode("utf-8", "replace") if isinstance(body, bytes) else str(body)
    errs = []
    if not 400 <= code < 500 or code == 429:
        errs.append(f"the exchange answered {code} to a token no trust admits, wanted a 4xx refusal: {text[:200]}")
    if re.search(r"pt_(live|test)_[A-Za-z0-9]", text) or '"api_key"' in text:
        errs.append("the refused exchange carried an API key")
    code2, body2 = g.raw(ctx, "POST", "/v1/sandboxes", data=json.dumps({"template": ctx.t.template}).encode(),
                         headers={**js, "Authorization": f"Bearer {token}"}, auth=False)
    ctx.calls.append(("POST", "/v1/sandboxes", code2))
    if 200 <= code2 < 300:
        sid = re.search(r"sbx_[A-Za-z0-9_]+", body2.decode("utf-8", "replace"))
        if sid:
            ctx.adopt(sid.group(0))
        errs.append(f"the refused token created a sandbox ({code2})")
    elif code2 not in (401, 403):
        errs.append(f"create with the refused token as a bearer answered {code2}, wanted 401 or 403: "
                    f"{body2.decode('utf-8', 'replace')[:200]}")
    if errs:
        raise Fail("; ".join(errs))
    ctx.note(f"exchange refused {code}; create with the token refused {code2}; no VM")
