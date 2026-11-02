#!/usr/bin/env python3
"""Bench-only giga identities (2026-10-16): a user-scoped OWNER key in the bench org (A), and a
second org (B) with its own owner + key, so account and isolation checks run on bench as on Dev.
Idempotent: reuses rows that exist; writes keys only when the key file is missing. Never prints a key.

  --load-orgs N   also N load orgs giga-load-01..N (owner giga-load-NN@bench.invalid, key
                  /etc/giga/bench-org-NN.key), each with an enterprise override (50 sandboxes, 20 in
                  flight) so the fairness/limits/CP load scenarios (checks_load_cp.py) can spread
                  their load the way prod's tenants do. Prints the key files, for meta.org_key_files."""
import hashlib, json, os, secrets, subprocess, sys, time, urllib.request

ORG_A = "org_01M4V3HB6DPWGGAQ5VY7W89R5E"
ALPH = "0123456789abcdefghjkmnpqrstvwxyz"

def ulid():
    t = int(time.time() * 1000); s = ""
    for _ in range(10): s = ALPH[t % 32] + s; t //= 32
    return (s + "".join(secrets.choice(ALPH) for _ in range(16))).upper()

def psql(sql):
    r = subprocess.run(["sudo", "-u", "postgres", "psql", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-d", "platinum"],
                       input=sql, text=True, capture_output=True)
    if r.returncode: raise SystemExit(r.stderr)
    return r.stdout.strip()

def q(s): return "'" + s.replace("'", "''") + "'"

def ensure(label, org, email, key_file, org_name=None):
    if org_name and not psql(f"select 1 from bauth_organization where id={q(org)}"):
        psql(f"insert into bauth_organization (id, name, slug, created_at) values ({q(org)}, {q(org_name)}, {q(org_name)}, now())")
        print(f"{label}: created org {org}")
    uid = psql(f"select id from bauth_user where email={q(email)}")
    if not uid:
        uid = "user_" + ulid()
        psql(f"insert into bauth_user (id, email, email_verified, name, role, created_at, updated_at) "
             f"values ({q(uid)}, {q(email)}, true, {q('giga eval ' + label)}, 'user', now(), now())")
        print(f"{label}: created user {uid}")
    if not psql(f"select 1 from bauth_member where organization_id={q(org)} and user_id={q(uid)}"):
        psql(f"insert into bauth_member (id, organization_id, user_id, role, created_at) values ({q('mem_' + ulid())}, {q(org)}, {q(uid)}, 'owner', now())")
        print(f"{label}: {uid} is owner of {org}")
    if os.path.exists(key_file):
        print(f"{label}: key file exists, left alone"); return
    pub = "".join(secrets.choice(ALPH) for _ in range(8)); sec = "".join(secrets.choice(ALPH) for _ in range(32))
    token = f"pt_live_{pub}_{sec}"
    kid = "key_" + ulid()
    psql(f"insert into api_keys (id, org_id, user_id, prefix, hash, scopes, name, created_at, expires_at) values "
         f"({q(kid)}, {q(org)}, {q(uid)}, {q('pt_live_' + pub)}, {q(hashlib.sha256(token.encode()).hexdigest())}, "
         f"'[\"*\"]'::jsonb, {q('giga-eval-bench-' + label)}, now(), now() + interval '90 days')")
    fd = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f: f.write(token + "\n")
    print(f"{label}: key {kid} written to {key_file} (600)")

def admin_patch_override(org, fields):
    """PATCH /internal/admin/org-overrides/:org with the CP's own ADMIN_TOKEN (read here, never printed)."""
    tok = ""
    for line in open("/etc/platinum/control-plane.env"):
        if line.startswith("ADMIN_TOKEN="):
            tok = line.split("=", 1)[1].strip().strip('"')
    req = urllib.request.Request(f"http://127.0.0.1:3000/internal/admin/org-overrides/{org}", method="PATCH",
                                 data=json.dumps({"set": fields}).encode(),
                                 headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.status


if __name__ == "__main__":
    os.makedirs("/etc/giga", exist_ok=True)
    ensure("a", ORG_A, "giga-a@bench.invalid", "/etc/giga/bench-user.key")
    org_b = psql("select id from bauth_organization where slug='giga-iso-b'") or ("org_" + ulid())
    ensure("b", org_b, "giga-b@bench.invalid", "/etc/giga/bench-orgb.key", org_name="giga-iso-b")
    n = int(sys.argv[sys.argv.index("--load-orgs") + 1]) if "--load-orgs" in sys.argv else 0
    files = []
    for i in range(1, n + 1):
        slug = f"giga-load-{i:02d}"
        org = psql(f"select id from bauth_organization where slug={q(slug)}") or ("org_" + ulid())
        kf = f"/etc/giga/bench-org-{i:02d}.key"
        ensure(slug, org, f"{slug}@bench.invalid", kf, org_name=slug)
        print(f"{slug}: override -> HTTP {admin_patch_override(org, {'tier': 'enterprise', 'sandboxes': 50, 'inflight': 20})}")
        files.append(kf)
    if files:
        print("org_key_files:", json.dumps(files))
