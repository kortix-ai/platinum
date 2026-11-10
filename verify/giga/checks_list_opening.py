"""Public LIST contract across the bounded opening and ordinary query shapes."""
from core import Fail, check
from checks_deep_account import Undo, call, expect, mint, mutating


@check('sandbox.list_opening_contract', 'sandbox', kind='correctness', cost='medium')
def list_opening_contract(ctx):
    """A read-only org key sees the same annotated row on first and filtered pages.

    The live check pins user-visible authorization/rendering, not SQL execution:
    real-Postgres integration tests and the rt bench prove the flight reduction.
    """
    mutating(ctx)
    sid, _ = ctx.create()
    with Undo(ctx) as undo:
        _, key, _, _ = mint(ctx, undo, 'list-opening', scopes=('sandboxes:read',))
        path = '/v1/sandboxes?paginated=true&limit=200&regions=local'
        code, page, _ = call(ctx, 'GET', path, key=key)
        expect(code, page, 200, 'first LIST page')
        if not isinstance(page, dict) or not isinstance(page.get('rows'), list):
            raise Fail('LIST has no rows envelope')
        rows = page['rows']
        own = next((row for row in rows if row.get('id') == sid), None)
        if own is None or page.get('total', 0) < len(rows):
            raise Fail('new sandbox missing from first LIST page or invalid total')
        for field in ('live_resize', 'root_disk', 'work_disk', 'home_disk', 'scratch_disk', 'templateName'):
            if field not in own:
                raise Fail(f'LIST row lacks {field}')
        if any('envVars' in row or 'env_vars' in row or any(k.startswith('__') for k in row) for row in rows):
            raise Fail('LIST exposes private projection inputs or environment')
        code, filtered, _ = call(ctx, 'GET', path + '&state=running', key=key)
        expect(code, filtered, 200, 'filtered LIST page')
        match = next((row for row in filtered.get('rows', []) if row.get('id') == sid), None)
        if match is None:
            raise Fail('running sandbox absent from filtered LIST fallback')
        for field in ('root_disk', 'work_disk', 'home_disk', 'scratch_disk', 'templateName'):
            if own[field] != match.get(field):
                raise Fail(f'LIST first/filtered annotation mismatch: {field}')
        _, forbidden, _, _ = mint(ctx, undo, 'list-forbidden', scopes=('volumes:read',))
        code, body, _ = call(ctx, 'GET', path, key=forbidden)
        expect(code, body, 403, 'LIST without sandboxes scope')
        ctx.metric('list_opening_rows', len(rows))
