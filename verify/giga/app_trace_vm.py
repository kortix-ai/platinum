"""An app of a check's own whose VM sends traces from inside, as an app that people run does.

It sends with what the platform told the VM. A release tells it in PT_APP_OTEL, and the image's pt-init makes the SDK's
variables of that. An image that a host built before it knew of them leaves it unread: there the check asks the control
plane's own code what it would tell this VM (apps/traceVars.ts) and gives it that, and notes so in its result (GAVE).

The VM's key is in this process and in the VM: never on a command line, in an answer or in what a check prints.
"""
import base64
import json
import re

import gutil as g
from chaos import db
from checks_apps import IMAGE
from core import Fail, Skip
from cp_copy import refuse_production, with_copy

GAVE = "the check gave the VM its key; its image was built by a host that does not pass it on yet"
TOLD = "/tmp/giga-traces"
NOWHERE = "this installation gives its apps nowhere to send traces yet"

# In the VM: send the batch in $3... (base64). $1 wrong: with the last digit of the key changed. $2 gzip: the batch is that.
SEND = r"""
if [ -n "$OTEL_EXPORTER_OTLP_TRACES_ENDPOINT" ]; then U="$OTEL_EXPORTER_OTLP_TRACES_ENDPOINT" H="$OTEL_EXPORTER_OTLP_TRACES_HEADERS"
elif [ -f TOLD ]; then { read -r U; read -r H; } < TOLD
else echo none; exit 0; fi
K="${H#*=}" WHO="$1" AS="$2" F="$(mktemp)"; shift 2
[ "$WHO" != wrong ] || case "$K" in *0) K="${K%?}1" ;; *) K="${K%?}0" ;; esac
printf %s "$@" | base64 -d > "$F"
printf '%s: %s\n' "${H%%=*}" "$K" | curl -sS -m 20 -w ' %{http_code} %{time_total}' -H @- -H 'content-type: application/json' ${AS:+-H "content-encoding: $AS"} --data-binary "@$F" "$U"
C=$?; rm -f "$F"; exit $C
""".replace("TOLD", TOLD)

# Beside a copy of the control plane, with its modules and its settings: what a release that tells its VMs would tell this one.
ASK = r"""
code = 'const { traceVars } = await import(process.cwd() + "/src/apps/traceVars.ts"); console.log(JSON.stringify(traceVars(process.env.GIGA_URL, process.env.GIGA_VM)));'
r = subprocess.run([read('cmdline')[0], '-e', code], cwd=os.readlink('/proc/%s/cwd' % pid), env={**env, 'GIGA_URL': A['url'], 'GIGA_VM': A['vm']}, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)
if r.returncode: end('what it tells a VM exited with %s' % r.returncode)
seen.update(json.loads(r.stdout.splitlines()[-1]))
"""


def no_key(text):
    return re.sub(r"pttr_\w+", "pttr_...", text)


class TraceVm:
    """`app` and its `vm`. `gave` once this check gave the VM what no release told it."""

    def __init__(self, ctx, apps):
        self.ctx, self.apps, self.gave = ctx, apps, False
        self.app = apps.create({"kind": "image", "image": IMAGE})
        apps.live(self.app["id"], self.app["deployment"]["id"])
        self.vm = apps.call("GET", f"/{self.app['id']}")["currentSandboxId"]

    def send(self, body, encoding="", wrong=False):
        """(status, answer, seconds) of a batch sent from inside, as this VM or with a wrong key."""
        data = base64.b64encode(body).decode()
        words = [data[i:i + 4096] for i in range(0, len(data), 4096)]  # the longest word that exec takes
        cmd = ["sh", "-c", SEND, "sh", "wrong" if wrong else "own", encoding, *words]
        said = self._exec(cmd)
        if said.strip() == "none" and not self.gave:
            self._give()
            said = self._exec(cmd)
        try:
            answer, code, took = said.rsplit(" ", 2)
            return int(code), answer, float(took)
        except ValueError:
            raise Fail(f"a batch sent from an app's VM: {said[:300]}") from None

    def _exec(self, cmd):
        r = self.apps.call("POST", f"/{self.app['id']}/vms/{self.vm}/exec", {"cmd": cmd, "timeout_ms": 30_000})
        if r["exit_code"] != 0:
            raise Fail(f"a batch sent from an app's VM: exit {r['exit_code']}: {no_key(r['stdout'] + ' ' + r['stderr'])[:300]}")
        return no_key(r["stdout"])

    def _give(self):
        # Goes once every host builds images that pass on what a release tells its VMs: from then on a VM that was told nothing is a fault.
        try:
            refuse_production(self.ctx)
            row = db(self.ctx, f"SELECT id FROM app_vms WHERE sandbox_id = '{self.vm}'")
        except Skip as e:
            raise Skip(f"{NOWHERE}, and {e}") from None
        if not row:
            raise Fail(f"the app's VM {self.vm} is not in app_vms")
        told = with_copy(self.ctx, "", ASK, url=self.ctx.t.api.rstrip("/") + "/v1/otlp/v1/traces", vm=row[0][0])
        code, _ = g.raw(self.ctx, "PUT", f"/v1/sandboxes/{self.vm}/files?path={TOLD}",
                        data=f"{told['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']}\n{told['OTEL_EXPORTER_OTLP_TRACES_HEADERS']}\n".encode())
        if code not in (200, 201, 204):
            raise Fail(f"PUT {TOLD} in an app's VM -> HTTP {code}")
        self.gave = True
        self.ctx.note(GAVE)
