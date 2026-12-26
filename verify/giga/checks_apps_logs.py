"""What an app prints (/v1/apps/:id/logs), and the disk it takes in the app's VM."""
from checks_apps import _folder, _until, apps_on
from core import Fail, check

MIB = 1024 * 1024
# 200 MiB of numbered lines of 100 bytes as it starts, then one a second; and an answer for the health check.
APP = r"""const line = (i) => String(i).padStart(99, '0') + '\n';
let n = 0;
while (n < 2097200) { let s = ''; for (let i = 0; i < 10000 && n < 2097200; i++) s += line(n++); require('fs').writeSync(1, s); }
setInterval(() => require('fs').writeSync(1, line(n++)), 1000);
require('http').createServer((_, r) => r.end('ok')).listen(80);
"""


@check("apps.log_file_bounded", "lifecycle", kind="correctness", cost="light", serial=True)
def log_file_bounded(ctx):
    """An app that printed 200 MiB gets the disk back within minutes while it prints on, and its last lines are still
    read. An image whose tools cannot do that (Alpine's) keeps its file whole."""
    with apps_on(ctx) as apps:
        made = {base: apps.create(_folder(ctx, {"Dockerfile": f'FROM node:22-{base}\nCOPY app.js /app.js\nCMD ["node", "/app.js"]\n', "app.js": APP}))
                for base in ("bookworm-slim", "alpine")}
        for a in made.values():
            apps.live(a["id"], a["deployment"]["id"])

        def file(base):
            r = apps.call("POST", f"/{made[base]['id']}/exec", {"cmd": ["stat", "-c", "%s %b", "/var/log/pt-app.log"]})
            size, blocks = map(int, r["stdout"].split())
            return size, blocks * 512

        def last(base, size):
            r = apps.call("GET", f"/{made[base]['id']}/logs?lines=3")
            lines = r["logs"].split("\n")
            if r["truncated"] is not True:
                raise Fail(f"{base}: 3 lines of {size // 100} were not said to be cut: {r['truncated']}")
            if len(lines) != 4 or [int(x) for x in lines[:3]] != list(range(int(lines[0]), int(lines[0]) + 3)) or int(lines[2]) < size // 100 - 1:
                raise Fail(f"{base}: the last 3 lines of {size // 100} are {[x[-12:] for x in lines]}")

        _until("the disk of 200 MiB of log lines to be given back", lambda: file("bookworm-slim")[1] < 64 * MIB, 240, 5)
        size, disk = file("bookworm-slim")
        ctx.metric("app_log_disk_mib", round(disk / MIB, 1))
        if size < 200 * MIB or disk < 31 * MIB:
            raise Fail(f"the trimmed file has {size} bytes and {disk} on disk: want its length kept, and its last 32 MiB")
        last("bookworm-slim", size)
        size, disk = file("alpine")
        if size < 200 * MIB or disk < size:
            raise Fail(f"the Alpine app's file has {size} bytes and {disk} on disk: lines are gone")
        last("alpine", size)
