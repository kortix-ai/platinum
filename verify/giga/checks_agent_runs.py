"""Agent runs: a coding agent started in a sandbox, steered while it works, followed to its end.

One sandbox from `pt-agents`, the template with the agents installed, whose model is the scripted
endpoint of apps/api/src/agentRuns/fakeModel.fixture.mjs running inside it: every agent CLI is the
real one and no model account is used. For each agent the check starts a run, sends a message once
the agent has called its first tool, and asserts that the answer carries both messages, that the
events are numbered without a gap, and that a stream opened halfway gives exactly the rest.
"""
import json
import os
import time
import urllib.request

from core import Fail, check
from checks_agent_profiles import granted
from checks_agents import agents_on, _operator_key

_FAKE_MODEL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "apps", "api", "src", "agentRuns", "fakeModel.fixture.mjs")
_URL = "http://127.0.0.1:8899"
_MODELS = {"claude-code": "claude-sonnet-5-5", "codex": "gpt-5.2-codex",
           "opencode": "anthropic/claude-sonnet-5-5", "pi": "anthropic/claude-sonnet-5-5"}
_ENDED = ("completed", "failed", "cancelled")
IMAGE_S = 900             # the first create in an organization builds the template
RUN_S = 180


def _ok(ctx, method, path, body=None, want=(200, 201, 202), **kw):
    code, b, _ = ctx.req(method, path, body, **kw)
    if code not in want:
        raise Fail(f"{method} {path.split('?')[0]} -> {code}: {str(b)[:300]}")
    return b


def _follow(ctx, run, after=0, on_event=None):
    """The run's events from its live stream, up to the one that ends it."""
    req = urllib.request.Request(f"{ctx.t.api.rstrip('/')}{run}/events?after={after}", headers={
        "Authorization": f"Bearer {ctx.t.key}", "Accept": "text/event-stream", "User-Agent": "giga-eval/1"})
    seen = []
    with urllib.request.urlopen(req, timeout=RUN_S) as r:
        for raw in r:
            line = raw.decode().rstrip("\n")
            if not line.startswith("data: "):
                continue
            e = json.loads(line[6:])
            seen.append(e)
            if on_event:
                on_event(e)
            if e.get("type") == "status" and e.get("status") in _ENDED:
                return seen
    raise Fail(f"the stream closed before the run ended; saw {[e.get('type') for e in seen]}")


@check("agents.run_steer", "agents", kind="correctness", cost="heavy", serial=True)
def agents_run_steer(ctx):
    """Claude Code, Codex, OpenCode and PI each run in a pt-agents sandbox, take a message mid-run and stream every event once."""
    if not _operator_key(ctx) and 404 in [ctx.req("GET", p, retry_503=False)[0] for p in ("/v1/agents?limit=1", "/v1/secrets/profiles/catalog")]:
        code, _, _ = ctx.req("GET", "/v1/sandboxes/sbx_none/agent-runs", retry_503=False)
        if code != 404:
            raise Fail(f"agents or agent profiles are off (404) but agent-runs answers {code}")
        ctx.note("agents or agent profiles are off here: asserted the off contract")
        return
    with agents_on(ctx), granted(ctx, agentProfiles=True):
        env = {"ANTHROPIC_API_KEY": "giga-not-a-key", "OPENAI_API_KEY": "giga-not-a-key",
               "ANTHROPIC_BASE_URL": _URL, "OPENAI_BASE_URL": f"{_URL}/v1"}
        end = time.monotonic() + IMAGE_S
        while True:
            code, box, _ = ctx.req("POST", "/v1/sandboxes", {"template": "pt-agents", "envVars": env, "ttl_seconds": 1800}, timeout=120)
            if code in (200, 201, 202):
                break
            if not (isinstance(box, dict) and box.get("code") == "image_build_pending") or time.monotonic() > end:
                raise Fail(f"create from pt-agents -> {code}: {str(box)[:300]}")
            time.sleep(5)
        sbx = f"/v1/sandboxes/{box['id']}"
        try:
            end = time.monotonic() + 120
            while _ok(ctx, "GET", sbx).get("state") != "running":
                if time.monotonic() > end:
                    raise Fail("the sandbox is not running after 120 s")
                time.sleep(0.5)
            files = {
                "/opt/fake/model.mjs": open(_FAKE_MODEL, "rb").read(),
                "/root/.config/opencode/opencode.json": json.dumps({"provider": {"anthropic": {"options": {"baseURL": f"{_URL}/v1"}}}}).encode(),
                "/root/.pi/agent/models.json": json.dumps({"providers": {"anthropic": {"baseUrl": _URL}}}).encode(),
            }
            for path, data in files.items():
                _ok(ctx, "PUT", f"{sbx}/files?path={path}", data=data, headers={"Content-Type": "application/octet-stream"})
            _ok(ctx, "POST", f"{sbx}/processes", {"cmd": ["node", "/opt/fake/model.mjs", "8899", "4"]})
            time.sleep(1)

            for agent, model in _MODELS.items():
                t0 = time.monotonic()
                run = _ok(ctx, "POST", f"{sbx}/agent-runs", {"agent": agent, "prompt": "say: one", "model": model})
                route = f"{sbx}/agent-runs/{run['id']}"

                def steer(e):
                    if e.get("type") == "tool_call":
                        _ok(ctx, "POST", f"{route}/messages", {"text": "say: two"})
                events = _follow(ctx, route, on_event=steer)
                ctx.metric(f"{agent}_run_ms", [round((time.monotonic() - t0) * 1000)])
                if events[-1]["status"] != "completed":
                    raise Fail(f"{agent} ended {events[-1]['status']}: {[e for e in events if e.get('type') == 'error']}")
                answer = [e["text"] for e in events if e.get("type") == "message"][-1]
                if answer != "heard: say: one | say: two":
                    raise Fail(f"{agent}: the message sent mid-run did not reach the model; it answered {answer!r}")
                if [e["seq"] for e in events] != list(range(1, len(events) + 1)):
                    raise Fail(f"{agent}: event numbers have a gap: {[e['seq'] for e in events]}")
                half = len(events) // 2
                if _follow(ctx, route, after=events[half - 1]["cursor"]) != events[half:]:
                    raise Fail(f"{agent}: a stream resumed at event {half} does not give exactly the rest")
        finally:
            ctx.req("DELETE", sbx)
