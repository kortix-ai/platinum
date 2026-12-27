"""What an app prints (/v1/apps/:id/logs), and the disk it takes in the app's VM."""
import json

from checks_apps import _folder, _until, apps_on
from core import Fail, check

MIB = 1024 * 1024
FLOOD_MIB_S, FLOOD_S = 20, 40
# 200 MiB of numbered lines of 100 bytes as it starts, then one a second, and an answer for the health check. Once the
# disk of the 200 MiB is given back a look at the file was just now, and as far from the next one as it can be 3 s later
# it floods. It takes note itself of how much of the disk its log has, and of every write that failed.
APP = r"""const fs = require('fs'), LOG = '/var/log/pt-app.log';
const MIB = 1048576, PER_S = %d, FLOOD_S = %d, said = { floods: 0, peak: 0, failed: 0 };
let n = 0;
const put = (k) => { let s = ''; for (let i = 0; i < k; i++) s += String(n++).padStart(99, '0') + '\n'; try { if (fs.writeSync(1, s) !== s.length) said.failed++; } catch { said.failed++; } };
const disk = () => fs.statSync(LOG).blocks * 512;
while (n < 2097200) put(10000);
setInterval(() => put(1), 1000);
const given = setInterval(() => {
  if (disk() > 64 * MIB) return;
  clearInterval(given);
  setTimeout(() => {
    const t0 = Date.now(); let i = 0;
    const flood = setInterval(() => {
      const s = (Date.now() - t0) / 1000;
      for (; i < Math.min(s, FLOOD_S) * PER_S; i++) put(10486);
      said.peak = Math.max(said.peak, disk());
      if (s >= FLOOD_S) { clearInterval(flood); said.floods = 1; }
    }, 50);
  }, 3000);
}, 100);
require('http').createServer((_, r) => r.end(JSON.stringify(said))).listen(80);
""" % (FLOOD_MIB_S, FLOOD_S)


@check("apps.log_file_bounded", "lifecycle", kind="correctness", cost="light", serial=True)
def log_file_bounded(ctx):
    """An app that printed 200 MiB gets the disk back within minutes while it prints on, and its last lines are still
    read. When it floods from one moment to the next it has at most 10 s of that on the disk, and no write fails. On
    Debian and on Alpine, whose VMs get the tool for it with util-linux (infra/scripts/template-from-docker.sh)."""
    with apps_on(ctx) as apps:
        made = {base: apps.create(_folder(ctx, {"Dockerfile": f'FROM node:22-{base}\nCOPY app.js /app.js\nCMD ["node", "/app.js"]\n', "app.js": APP}))
                for base in ("bookworm-slim", "alpine")}
        for a in made.values():
            apps.live(a["id"], a["deployment"]["id"])
        for base, a in made.items():
            _trimmed(ctx, apps, base, a["id"])


def _trimmed(ctx, apps, base, app):
    run = lambda *cmd: apps.call("POST", f"/{app}/exec", {"cmd": list(cmd)})["stdout"]

    def file():
        size, blocks = map(int, run("stat", "-c", "%s %b", "/var/log/pt-app.log").split())
        return size, blocks * 512

    said = lambda: json.loads(run("node", "-e", "fetch('http://127.0.0.1').then(async (r) => console.log(await r.text()))"))
    _until(f"{base}: the disk of 200 MiB of log lines to be given back, and the flood after it to end", lambda: said()["floods"], 240, 5)
    flood = said()
    peak = flood["peak"] / MIB
    name = base.split("-")[0]
    ctx.metric(f"app_log_flood_peak_mib_{name}", round(peak, 1))
    ctx.metric(f"app_log_flood_failed_writes_{name}", flood["failed"])
    # What a trim keeps, 10 s of the flood, and what is printed while one runs.
    if flood["failed"] or peak > 32 + 10 * FLOOD_MIB_S + 32:
        raise Fail(f"{base}: {FLOOD_MIB_S} MiB/s for {FLOOD_S} s: up to {peak:.0f} MiB of the disk used, {flood['failed']} writes failed")
    _until(f"{base}: the disk of the flood to be given back", lambda: file()[1] < 64 * MIB, 30, 2)
    size, disk = file()
    ctx.metric(f"app_log_disk_mib_{name}", round(disk / MIB, 1))
    if size < (200 + FLOOD_MIB_S * FLOOD_S) * MIB * 0.99 or disk < 31 * MIB:
        raise Fail(f"{base}: the trimmed file has {size} bytes and {disk} on disk: want its length kept, and its last 32 MiB")
    r = apps.call("GET", f"/{app}/logs?lines=3")
    lines = r["logs"].split("\n")
    if r["truncated"] is not True:
        raise Fail(f"{base}: 3 lines of {size // 100} were not said to be cut: {r['truncated']}")
    if len(lines) != 4 or [int(x) for x in lines[:3]] != list(range(int(lines[0]), int(lines[0]) + 3)) or int(lines[2]) < size // 100 - 1:
        raise Fail(f"{base}: the last 3 lines of {size // 100} are {[x[-12:] for x in lines]}")
