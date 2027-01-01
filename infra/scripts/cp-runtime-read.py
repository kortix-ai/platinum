#!/usr/bin/env python3
"""Read metadata or query the active CP's actual regional DB, always read-only.

Invoked over SSH by read-cp-runtime.sh. Credentials stay in the remote process
environment; neither command arguments nor output contain a connection string.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
from urllib.parse import parse_qs, unquote, urlsplit


def database_environment(runtime):
    url = urlsplit(runtime["DATABASE_URL"])
    if url.scheme not in ("postgres", "postgresql") or not url.hostname or not url.path.lstrip("/"):
        raise ValueError("invalid runtime database configuration")
    options = parse_qs(url.query)
    # Start with an allowlist: inherited PGHOST/PGSERVICE/PGOPTIONS must never
    # redirect this receipt to a different database or disable read-only mode.
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
    env.update({
        "PGHOST": url.hostname,
        "PGPORT": str(url.port or 5432),
        "PGDATABASE": unquote(url.path.lstrip("/")),
        "PGUSER": unquote(url.username or ""),
        "PGPASSWORD": unquote(url.password or ""),
        "PGSSLMODE": options.get("sslmode", ["prefer"])[0],
        "PGCONNECT_TIMEOUT": "10",
        "PGAPPNAME": "platinum-deploy-readback",
        "PGOPTIONS": "-c default_transaction_read_only=on -c statement_timeout=15000",
    })
    if env["PGSSLMODE"] in ("verify-ca", "verify-full"):
        env["PGSSLROOTCERT"] = options.get("sslrootcert", ["system"])[0]
    return env


def read_runtime():
    color = Path("/etc/platinum/cp-active").read_text().strip()
    if color not in ("blue", "green"):
        raise ValueError("invalid active control-plane color")
    pid = subprocess.check_output(
        ["systemctl", "show", f"platinum-control-plane@{color}", "-p", "MainPID", "--value"],
        text=True, timeout=10,
    ).strip()
    if not pid.isdecimal() or int(pid) == 0:
        raise ValueError("active control-plane process is missing")
    return dict(entry.split("=", 1) for entry in Path(f"/proc/{pid}/environ").read_text().split("\0") if "=" in entry)


def main(mode):
    runtime = read_runtime()
    if mode == "metadata":
        origin = urlsplit(runtime["PT_PUBLIC_API_URL"])
        if origin.scheme not in ("http", "https") or not origin.hostname or origin.username or origin.password or origin.query or origin.fragment:
            raise ValueError("invalid public API origin")
        scope = runtime.get("PT_LEADER_SCOPE", "")
        region = runtime.get("PT_REGION", scope.removeprefix("region:") if scope.startswith("region:") else "")
        print(json.dumps({"region": region, "origin": runtime["PT_PUBLIC_API_URL"], "version": runtime.get("PT_SOURCE_VERSION", "")}))
    elif mode == "query":
        result = subprocess.run(
            ["psql", "-X", "-A", "-t", "-F", "|", "-v", "ON_ERROR_STOP=1"],
            input=sys.stdin.read(), text=True, capture_output=True,
            env=database_environment(runtime), timeout=25,
        )
        if result.returncode:
            # PostgreSQL errors can contain statement contents. A deployment
            # readback should fail closed without leaking query or credential data.
            raise ValueError("read-only runtime database query failed")
        print(result.stdout, end="")
    else:
        raise ValueError("unsupported runtime read mode")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except Exception:
        print("cp-runtime-read: runtime metadata/database unavailable", file=sys.stderr)
        sys.exit(1)
