# RULES — Marko's standing directives (procedural memory)

Not hardcore laws — a distillation of the directives and preferences Marko has flagged,
kept current so every agent works the way he wants. The full narrative of every ask in
order lives in [HISTORY.md](HISTORY.md); the raw verbatim prompts in [PROMPTS.md](PROMPTS.md).
**Newest last. Amend the moment he says something that matters; soften/reverse entries when
he changes his mind — keep the trail visible (strikethrough + AMENDED note), never delete.**

## The rules

1. **ONE goal, above everything:** a verifiably competitive, on-scale,
   most-reliable-possible AI-agent sandbox cloud — anyone can switch from Daytona/e2b/Modal
   and have **100% verification** it is the most reliable thing possible. *"the highest level
   goal is literally just to have a competitive working on-scale product."*
2. **Stability & robustness are THE core.** A speed win that breaks a reliability invariant
   is a loss. *"stability and robustness is the core aspect and key here."*
3. **Never stop.** Literally 24/7, forever, an always-running goal loop (RLM / prime-agent
   pattern). A crash in one cycle must never kill the loop.
4. **Make it fail on purpose.** Loads of agents (smartest models) constantly attacking —
   break it from outside, break it by scaling, break it by chaos. *"try to break it in every
   aspect possible."* Every break → a reproducible finding.
5. **The benchmark is the ever-expanding core.** Comprehensive; always expanded & improved
   until saturated. *"every quantifiable metric we need to verifiably hit the top mark before
   moving on to the next thing."* Open-loop, tails not means, capacity profile not a 0–100 score.
6. **Own everything, isolated.** agent1 is a full production-parallel cell — own Scaleway
   org/project/CP/host/DB/S3/domain/keypair. Replicable to agent2..N. Scale agents freely;
   scale cells deliberately (each cell = real money + finite capacity).
7. **The repo is THE source of truth.** All context, rules, decisions, learnings, tasks live
   in the repo and are kept in **constant sync**. Anything Marko says that matters gets
   digested into memory **immediately** (RULES/HISTORY/DECISIONS/TASKS/BUILD-LOG). It's a
   normal part of the flow, interacting back with the human. **Never end a cycle/session with
   undocumented work.**
8. **Document everything, and every task.** Full episodic (BUILD-LOG) + semantic
   (SEMANTIC/DECISIONS) + procedural (RULES/PROCEDURAL) logs of everything built, everything
   happening, and every one of Marko's inputs (HISTORY/PROMPTS). Track all asks + build status
   in [TASKS.md](TASKS.md).
9. **Evidence over claims.** Every "fixed" links a before/after benchmark run; every "verified"
   names the exact command + result. Never trust a self-report — independently verify.
10. **Champion/challenger discipline** (autoresearch): one change → deploy to agent1 → measure →
    keep or revert. Reverts and negative results are data; log them.
11. **Guardrails are hard:** agent1 lane ONLY for anything destructive; prod is observed +
    human-gated, never self-mutated; agents open CRs but never merge their own; no secrets in
    any file; never push to main/staging/prod.
12. **Act and recommend rather than blocking on questions;** surface judgment calls for veto;
    keep Marko posted at natural checkpoints.
13. **Nothing is sacred.** Any structure — benchmark, memory, code, architecture — can be
    refactored toward the best possible outcome, following best engineering practice.
14. **Persist all human inputs verbatim.** Every Marko prompt is captured (PROMPTS.md via the
    session registry) so the trajectory is replayable and auditable — "all of my agent inputs,
    100% persisted."
15. **Use the smartest models** for the adversary and the hard reasoning. Cleverness at finding
    non-obvious breaks is the edge.
16. **One name — `agent1`** — for the branch, lane, env, hosts, workshop folder, memory, and
    triggers. Keep the naming unified.
17. **Breadth before depth on a stuck case.** After 3+ rejected challengers across 2+
    cycles without a kept fix, park the case as a known-hard open finding with its
    champion, rejected approaches, and exact unproven invariant. Open a different §4
    frontier; return only with a genuinely new architecture, not a fifth variant.
