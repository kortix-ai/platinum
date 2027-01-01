"""Boot the selected persisted template after host data-path migration.

Select a template imported before the /var/dnah -> /var/platinum migration
and enable flags.legacy_template_paths on the non-production lane to exercise
compatibility. This check never changes config or template database rows.
"""
from core import check


@check("template.legacy_paths_boot", "template", kind="correctness", cost="heavy", needs=("fleet",))
def legacy_paths_boot(ctx):
    """The selected template boots and executes; all created compute is removed."""
    sid, _ = ctx.create(name=f"pdev-legacy-paths-{ctx.run_id}", shape=(1, 512, ctx.t.shape[2]))
    try:
        out = ctx.exec(sid, ["sh", "-c", "printf legacy-paths-ok"])[0].strip()
        if out != "legacy-paths-ok":
            from core import Fail
            raise Fail(f"template boot exec returned {out!r}")
    finally:
        ctx.delete(sid)
