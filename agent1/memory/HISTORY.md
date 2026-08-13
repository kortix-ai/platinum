# HISTORY — every ask, in order (narrative memory)

A distillation of every individual ask from the beginning, top to bottom. RULES.md is the
things circled as important; PROMPTS.md holds the raw verbatim inputs. Newest last.

1. **Kickoff:** stand up a FULL agent env akin to prod, on its own branch with its own
   `.env`, own servers, own Scaleway — own everything. A 24/7 loop where the agent
   deterministically tests / stress-tests / scale-tests Platinum. One goal: a scalable
   AI-agent sandbox cloud like e2b, on our own metal (not hyperscalers).
2. **24/7 loop, self-improving.**
3. **Implement the Continual Harness (arXiv:2605.09998) e2e** with self-improving management
   of subagents; standalone `agent-1.platinum.dev`; only goal = improve/test/build a
   Daytona/e2b/Modal-worthy competitor; remove flakiness; reliable + infinite scale.
4. **Just a separate env like dev/prod — "agent-envs."**
5. **Set it up fully on `kortix.yaml` / Kortix Cloud**, in depth.
6. **e2e — buy everything, set up as its own full standalone prod env.**
7. **Create a separate branch, call it `agent1`.**
8. **Make it a real EVAL/BENCHMARK — an actual deterministic one.**
9. **Apply karpathy/autoresearch methodology** against the benchmark; make it fail; push to
   the limits; 100% prod-ready.
10. **Full DEV ENV completely for agent1, fully isolated — "so we can do whatever we want."**
11. **Identical to staging/dev/prod — deploy it e2e as a full standalone dev env** (with FE).
12. **"Nothing happens" on login → fix the full flow e2e.** (Cookie-domain sibling bug.)
13. **Secrets "not enabled" → enable them.** (Keyring config.)
14. **Design the 24/7 loop chasing one goal** — how to make the eval good.
15. **"then its a shit BENCHMARK"** — must test scalability, actual loads, edge cases.
16. **Research: verifiably prove we compete on SCALE, in depth, on ALL metrics.**
17. **Sample workflows on sandboxes; ALL cases** — migrations node→node, retiring/killing a
    node, etc. "all the different cases that exist."
18. **Nuke the current bench. ComputeSDK is a good reference but only performance — we ALSO
    need adversarial (saturate, escape) + host-side chaos (we fuck with the host: warm
    migrations, node death).**
19. **Go build it e2e.**
20. **List ALL the flows across** — datacenter burning, flaky machine, backups/restore,
    health, every case. → became `bench/BENCHMARK.md §4`.
21. **Design the 24/7 coding agent** (prime-agent / RLM), Better Stack error-ingestion
    (one session gets every error webhook and resolves it e2e), never stop, benchmark
    ever-expanding, robustness the core; test on internal production.
22. **Persist everything to core memory** — concrete structure, digest all prompts,
    episodic/semantic/procedural; AND run the stress + adversarial autonomous loop with the
    smartest models.
23. **Explain the repo structure** (agent1/ vs .kortix/) — how to imagine it all.
24. **Rename `agentenv/` → `agent1/` in depth** — one name for everything.
25. **Use the Codex CLI: spawn a `/goal` agent — "just let him go & cook already."** →
    built the local 24/7 Codex goal loop.
26. **Create a codex skill so I can programmatically drive Codex (and Claude) as sub-agents;**
    control, steer, check progress.
27. **Keep checking in on the Codex session** — report each cycle. (Cycle 5 landed the XFS
    fix: knee 12→24/s, recovery fixed.)
28. **Explain how the cloud monitors work.**
29. **Verify: standalone dev env the agent uses + replicates; can we scale + run loads of
    parallel agents?** → yes, with nuance (cheap agents vs expensive cells; per-cell capacity
    is the frontier the loop raises).
30. **Study sessionboard's AGENTS.md + memory; implement the same rules** so it keeps
    documenting everything + tasks + maintains complete context; come back to the core goal
    (e2b/Daytona level, 100% scalable, scale without problems). → this memory upgrade.
31. **Run one autonomous agent1 goal cycle, then exit; avoid grinding stuck cases.** Load
    memory in the prescribed order, do the single highest-leverage agent1-only action, and
    close every required repo memory surface. A case with 3+ rejected challengers across
    2+ cycles is parked as known-hard; breadth across untouched §4 flows beats a fifth
    variation. This cycle therefore left H3 parked and opened B2 warm migration.
