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
Needs bun on PATH (the package's TypeScript runs as is under bun); skipped without it.
"""
import base64
import json
import os
import re
import shutil
import subprocess
import tempfile

from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "ci-gitlab", "src", "cli.ts"))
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


def stage(bun: str, stage_name: str, env: dict) -> subprocess.CompletedProcess:
    return subprocess.run([bun, CLI, stage_name], env=env, capture_output=True, text=True, timeout=300)


@check("ci_gitlab.refuses_before_vm", "meta", kind="correctness", cost="light")
def refuses_before_vm(ctx):
    """The GitLab executor fails closed: a refused OIDC token never falls back to the shared key, and a
    job cannot replace the operator's caches or name a cache after a project it did not prove; each
    case is a build failure with no VM created."""
    bun = shutil.which("bun")
    if not bun:
        raise Skip("no bun on PATH (the executor runs from packages/ci-gitlab/src under bun)")
    if not os.path.isfile(CLI):
        raise Skip(f"no {CLI} in this checkout")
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
            p = stage(bun, "prepare", env)
            out = p.stderr + p.stdout
            created = CREATED.search(out)
            if created:
                c = stage(bun, "cleanup", env)   # deletes the VM the executor made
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
