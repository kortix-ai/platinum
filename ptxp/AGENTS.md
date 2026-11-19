# PTXP

Before changing PTXP's behaviour, rollout or visibility, read
[`CONTEXT.md`](CONTEXT.md): the founder's bar, the internal-beta gate, the
product decisions and the incident lessons. Record new founder decisions there.

- Code map and toolchain: [`DESIGN.md`](DESIGN.md).
- Contract: [`docs/internal/ptxp.md`](../docs/internal/ptxp.md); v2 design: [`docs/internal/ptxp-v2.md`](../docs/internal/ptxp-v2.md).
- Run tests with a temporary `XDG_CONFIG_HOME`; CI runs with an empty config.
- A window must be indistinguishable from a local tab, and ptxp never sets
  terminal modes of its own (`CONTEXT.md`, "The bar"). Any change to attach,
  the holder, replays or reconnects keeps the local-tab oracle green
  (`ptxp-term` session tests `a_window_is_a_local_tab_*`, `a_claude_like_tui_scrolls_*`); a new difference
  from a local tab is a bug, never a test to relax.
