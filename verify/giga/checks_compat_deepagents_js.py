"""Exercise this checkout's JS backend through its live Bun suite.
Provision packages/deepagents with CI Bun 1.3.14 and bun install --frozen-lockfile.
GIGA_DEEPAGENTS_BUN selects that runtime; a missing runtime/dependency skips.
"""
import os
import shutil
import subprocess
from pathlib import Path
from core import Fail, Skip, check

PACKAGE = Path(__file__).resolve().parents[2] / 'packages' / 'deepagents'

@check("compat.deepagents_js_backend", "compat", kind="correctness", cost="light")
def deepagents_js_backend(ctx):
    bun = shutil.which(os.environ.get('GIGA_DEEPAGENTS_BUN', 'bun'))
    if not bun or not (PACKAGE / 'node_modules' / 'deepagents').exists():
        raise Skip('provision Bun and packages/deepagents dependencies before running this check')
    ctx.reserve(1)
    env = {**os.environ, 'PLATINUM_DEV_API_KEY': ctx.t.key, 'GIGA_API': ctx.t.api,
           'GIGA_TEMPLATE': ctx.t.template}
    try:
        p = subprocess.run([bun, 'test', 'test/live.test.ts'], cwd=PACKAGE, env=env,
                           capture_output=True, text=True, timeout=300)
        output = p.stdout + p.stderr
    except subprocess.TimeoutExpired as e:
        output = e.stdout or b''
        if isinstance(output, bytes):
            output = output.decode(errors='replace')
        for line in output.splitlines():
            if line.startswith('CREATED '):
                ctx.adopt(line.split()[1])
        raise Fail('Deep Agents JS flow exceeded 300 seconds')
    for line in output.splitlines():
        if line.startswith('CREATED '):
            ctx.adopt(line.split()[1])
    if p.returncode or '1 pass' not in output or 'LIVE REPORT' not in output:
        raise Fail(f'Deep Agents JS flow failed: {output[-1200:]}')
    ctx.note('JS execute, binary transfer, inherited POSIX file tools, connect and deletion passed')
