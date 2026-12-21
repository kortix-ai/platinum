"""Run the candidate's actual DB-byte regression in one disposable live guest.

Only synthetic rows on a guest-local PostgreSQL are touched. No shared CP database,
operator setting, alert budget or deployment changes. Reuses the existing behavioral
test and migration runner rather than duplicating their query or assertions.
"""
import io
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

import gutil as g
from core import Fail, check

REPO = Path(__file__).resolve().parents[2]


@check("db.stateful_refresh_egress_candidate", "lifecycle", kind="correctness", cost="heavy")
def candidate_egress(ctx):
    """The candidate's real refresh preserves configs and receives under 100 kB, not a 1 MB build spec."""
    bun = g.find_tool("bun")
    if not bun:
        raise Fail("Bun is required to bundle the candidate regression")
    with tempfile.TemporaryDirectory(prefix="pdev-stateful-egress-") as directory:
        root = Path(directory)
        for source, output in [("src/seedBaker.retention.int.test.ts", "retention.test.js"),
                               ("src/db/migrate.ts", "src/db/migrate.js")]:
            target = root / output
            target.parent.mkdir(parents=True, exist_ok=True)
            built = subprocess.run([bun, "build", source, "--target", "bun", "--external", "bun:test",
                                    "--outfile", str(target)], cwd=REPO / "apps/api",
                                   capture_output=True, text=True, timeout=120)
            if built.returncode:
                raise Fail("candidate bundle failed: " + built.stderr[-500:])
        shutil.copytree(REPO / "apps/api/src/browsers/guest", root / "guest")
        migrations = root / "drizzle/migrations"
        (migrations / "meta").mkdir(parents=True)
        for source in (REPO / "apps/api/drizzle/migrations").glob("*.sql"):
            shutil.copyfile(source, migrations / source.name)
        shutil.copyfile(REPO / "apps/api/drizzle/migrations/meta/_journal.json", migrations / "meta/_journal.json")
        shutil.copytree(REPO / "apps/api/migrations", root / "migrations")
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w:gz") as tar:
            tar.add(root, arcname=".")
        sid, _ = ctx.create(name=f"pdev-krtx-5534-{ctx.run_id[-12:]}", shape=(1, 512, 4))
        g.put_file(ctx, sid, "/tmp/pdev-stateful-egress.tar.gz", archive.getvalue())
    command = r"""set -eu
exec 2>&1
ROOT=$(mktemp -d /tmp/pdev-stateful-egress.XXXXXX)
trap 'rm -rf "$ROOT" /tmp/pdev-stateful-egress.tar.gz' EXIT
tar -xzf /tmp/pdev-stateful-egress.tar.gz -C "$ROOT"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq postgresql curl unzip >/dev/null
curl -fsSL https://bun.sh/install | BUN_INSTALL="$ROOT/bun" bash -s 'bun-v1.4.2' >/dev/null
export PATH="$ROOT/bun/bin:$PATH"
pg_ctlcluster "$(ls /etc/postgresql | sort -V | tail -1)" main start || pg_isready
su postgres -c 'createuser --superuser root'
su postgres -c 'createdb -O root platinum_test'
# Local Unix socket only; this cannot address the shared control-plane database.
export DATABASE_URL='postgres:///platinum_test'
export PGHOST=/var/run/postgresql
export PT_DB_EGRESS=1
cd "$ROOT"
bun src/db/migrate.js
for f in migrations/*.sql; do
  [ "$f" = migrations/bauth_cutover.sql ] && continue
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f" >/dev/null
done
bun test retention.test.js 2>&1
"""
    out, rc, _ = ctx.exec(sid, command, timeout_ms=300000, check_rc=False)
    if rc or "9 pass" not in out or "0 fail" not in out:
        raise Fail("candidate DB regression failed: " + out[-1000:])
    measurements = [json.loads(line)["statefulRefreshReceivedBytes"] for line in out.splitlines()
                    if line.startswith('{"statefulRefreshReceivedBytes":')]
    if len(measurements) != 1 or not 0 < measurements[0] < 100000:
        raise Fail("candidate regression did not report one nonzero byte measurement below 100000")
    ctx.metric("stateful_refresh_received_bytes", measurements[0])
    ctx.note("candidate bundle in a disposable live guest with real local PostgreSQL; not shared-CP rollout proof")
