"""Candidate disk-slope regression on isolated PostgreSQL inside a disposable live guest."""
import io
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

import gutil as g
from core import Fail, check
from checks_stateful_refresh_egress import candidate_api

@check("ops.disk_anchor_same_fleet", "ops", kind="correctness", cost="heavy")
def disk_anchor_same_fleet(ctx):
    """Run the candidate disk-slope regression in a guest-local database, never the CP."""
    bun = g.pinned_bun("1.4.2")
    with candidate_api(bun) as api, tempfile.TemporaryDirectory(prefix="pdev-disk-anchor-") as directory:
        root = Path(directory)
        for source, output in [("src/disk-equilibrium.int.test.ts", "disk.test.js"),
                               ("src/db/migrate.ts", "src/db/migrate.js")]:
            target = root / output
            target.parent.mkdir(parents=True, exist_ok=True)
            built = subprocess.run([bun, "build", source, "--target", "bun", "--external", "bun:test",
                                    "--outfile", str(target)], cwd=api,
                                   capture_output=True, text=True, timeout=120)
            if built.returncode:
                raise Fail("candidate bundle failed: " + built.stderr[-500:])
        shutil.copytree(api / "src/browsers/guest", root / "guest")
        migrations = root / "drizzle/migrations"
        (migrations / "meta").mkdir(parents=True)
        for source in (api / "drizzle/migrations").glob("*.sql"):
            shutil.copyfile(source, migrations / source.name)
        shutil.copyfile(api / "drizzle/migrations/meta/_journal.json", migrations / "meta/_journal.json")
        shutil.copytree(api / "migrations", root / "migrations")
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w:gz") as tar:
            tar.add(root, arcname=".")
        # pt-base: its PostgreSQL runs the migrations, which need 14 or later; a lane's default image can be older.
        sid, _ = ctx.create(template="pt-base", name=f"pdev-krtx-6367-{ctx.run_id[-12:]}", shape=(1, 512, 4))
        g.put_file(ctx, sid, "/tmp/pdev-disk-anchor.tar.gz", archive.getvalue())
    command = r"""set -eu
exec 2>&1
ROOT=$(mktemp -d /tmp/pdev-disk-anchor.XXXXXX)
trap 'rm -rf "$ROOT" /tmp/pdev-disk-anchor.tar.gz' EXIT
tar -xzf /tmp/pdev-disk-anchor.tar.gz -C "$ROOT"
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
cd "$ROOT"
bun src/db/migrate.js
for f in migrations/*.sql; do
  [ "$f" = migrations/bauth_cutover.sql ] && continue
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f" >/dev/null
done
bun test disk.test.js 2>&1
"""
    out, rc, _ = ctx.exec(sid, command, timeout_ms=300000, check_rc=False)
    if rc or "13 pass" not in out or "0 fail" not in out:
        raise Fail("candidate DB regression failed: " + out[-1000:])
    ctx.metric("disk_anchor_regression_passes", 13)
    ctx.note("candidate SQL in a disposable live guest; no shared fleet or config mutation")
