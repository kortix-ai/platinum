"""Apps on for one organization, and back as it was once whoever asked for it is gone.

A process of its own (checks_apps.py starts it), so that a run that is killed leaves Apps as it found it too: however a
run ends, that closes this process's stdin. `apps_switch.py <target> <org> <seconds>` takes the organization's grant away,
turns the flag on and says "on". At a line on its stdin it grants, and says "granted". When its stdin ends it puts both
back. Its last line says what went wrong: exit 1 if it could not switch, 2 if Apps is not as it was.
"""
import signal
import sys
import time

import core
from checks_agents import _grant, _operator_key, _set

FLAG = "flags.apps_enabled"
BACK_S = 120  # how long a control plane that does not answer is asked again


def _is_on(ctx, key):
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", headers={"Authorization": f"Bearer {key}"})
    row = next((r for r in b["config"] if r["key"] == FLAG), None) if code == 200 and isinstance(b, dict) else None
    if not row:
        raise core.Fail(f"GET /internal/admin/config.json -> {code}, without {FLAG}")
    return row["value"] is True


def _back(*steps):
    for step in steps:
        end = time.monotonic() + BACK_S
        while True:
            try:
                step()
                break
            except core.Fail as e:
                if time.monotonic() > end:
                    print(e, flush=True)
                    sys.exit(2)
                time.sleep(2)


def main(target, org, settled_s):
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):  # sent to a whole group, they would end this one with the run
        signal.signal(s, signal.SIG_IGN)
    ctx = core.Ctx(core.Target.load(target), "apps-switch")
    key = _operator_key(ctx)
    on = _is_on(ctx, key)
    if on:  # a node answers from its own copy, which may be from before the last run put the flag back
        time.sleep(float(settled_s))
        on = _is_on(ctx, key)
    had = _grant(ctx, key, org, {"unset": ["apps"]}).get("apps")
    try:
        _set(ctx, key, FLAG, True)
        print("on", flush=True)
        for _ in sys.stdin:
            _grant(ctx, key, org, {"set": {"apps": 20}})
            print("granted", flush=True)
    finally:
        _back(lambda: _grant(ctx, key, org, {"unset": ["apps"]} if had is None else {"set": {"apps": had}}),
              lambda: _set(ctx, key, FLAG, on))


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except core.Fail as e:
        print(e, flush=True)
        sys.exit(1)
