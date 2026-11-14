"""Public contract for the no-volume resident START terminal publication.

Development runs main; SQL ownership/races and RT reduction are proved separately
against the candidate. This check is not candidate-deployment evidence.
"""
import gutil as g
from core import Fail, check


@check('lifecycle.resident_terminal_start_cycles', 'lifecycle', kind='correctness', cost='heavy')
def resident_terminal_start_cycles(ctx):
    """Two resident resumes preserve durable bytes, frozen guest and response identity."""
    sid, _ = ctx.create()
    for cycle in range(2):
        marker = f'resident-terminal-{cycle}'
        ctx.exec(sid, f"printf '{marker}' > /root/resident-terminal.txt && sync")
        g.arm_freeze_witness(ctx, sid)
        g.stop(ctx, sid)
        g.hold_stopped()
        code, body, _ = ctx.req('POST', f'/v1/sandboxes/{sid}/start?wait_for_state=running&wait_timeout_ms=100000',
                                {}, timeout=180)
        if code not in (200, 202) or not isinstance(body, dict) or body.get('id') != sid or body.get('state') != 'running':
            raise Fail(f'resident START cycle {cycle}: HTTP {code}: {str(body)[:200]}')
        g.verify_froze(ctx, sid, f'resident terminal cycle {cycle}')
        if ctx.exec(sid, 'cat /root/resident-terminal.txt')[0].strip() != marker:
            raise Fail(f'resident START cycle {cycle}: durable bytes lost')
        code, body, _ = ctx.req('GET', f'/v1/sandboxes/{sid}')
        if code != 200 or body.get('id') != sid or body.get('state') != 'running':
            raise Fail(f'resident START cycle {cycle}: GET disagrees: {code} {str(body)[:200]}')
