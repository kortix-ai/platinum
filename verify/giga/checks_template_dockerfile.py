"""A build that names a Dockerfile which is not in what was uploaded (hosts/host-agent templates.go missingDockerfile).

It is the caller's mistake and reads as one: the failure names the file and says where it was looked for. Before, it
failed on the host's own words about a path the caller never saw.
"""
import io
import tarfile
import time
import uuid

from checks_deep_template import presign, upload_presigned
from core import Fail, check

FILE = "deploy/Dockerfile"


@check("template.missing_dockerfile", "template", kind="correctness", cost="light")
def missing_dockerfile(ctx):
    """POST /v1/templates/from-build with a dockerfile the context lacks fails naming that file."""
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w:gz") as t:
        text = b"FROM scratch\n"
        info = tarfile.TarInfo("Dockerfile")
        info.size = len(text)
        t.addfile(info, io.BytesIO(text))
    key, url = presign(ctx)
    upload_presigned(ctx, url, raw.getvalue())
    code, b, _ = ctx.req("POST", "/v1/templates/from-build", {"name": f"giga-nodf-{uuid.uuid4().hex[:8]}", "context_s3_key": key, "dockerfile": FILE})
    if code not in (200, 201, 202) or not (b or {}).get("id"):
        raise Fail(f"from-build -> HTTP {code}: {str(b)[:200]}")
    tid = b["id"]
    try:
        end = time.monotonic() + 180
        while True:
            code, t, _ = ctx.req("GET", f"/v1/templates/{tid}")
            if code == 200 and t.get("state") in ("failed", "ready"):
                break
            if time.monotonic() > end:
                raise Fail(f"the build has not ended after 180 s: {str(t)[:160]}")
            time.sleep(1)
        said = str(t)
        named = f'there is no \\"{FILE}\\" in the uploaded context' in said or f'there is no "{FILE}" in the uploaded context' in said
        ctx.metric("template_missing_dockerfile_named", int(named))
        if t["state"] != "failed" or not named:
            raise Fail(f"the build ended {t['state']} without naming {FILE}: {str(t.get('buildLogs') or t.get('build_logs') or t.get('error'))[-300:]}")
    finally:
        ctx.req("DELETE", f"/v1/templates/{tid}")
