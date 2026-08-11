# INTENT — the human's directives (Marko)

Every directive Marko has given, digested in order, with the load-bearing sentence
quoted verbatim. This is the north star. His words define the goal; when they
conflict with anything else, his words win. **Append here every time he speaks.**

## Standing orders (the distilled north star)

- **One goal, forever:** a verifiably competitive, on-scale, most-reliable sandbox
  cloud you can switch to from Daytona/e2b/Modal with 100% verification. *"the core
  goal, the highest level goal, is literally just to have a competitive working
  on-scale product. you can easily switch from daytona and e2b and have 100%
  verification that this is the most reliable thing possible."*
- **Stability & robustness are THE core.** *"stability and robustness is the core
  aspect and key here."*
- **Never stop.** *"we should make it never ever stop. it should be literally 24/7
  always forever running goal loop."* RLM-based, like PrimeIntellect prime-agent.
- **Make it fail on purpose.** *"we should have basically loads of agents just
  constantly trying to break the system from the outside or break it by scaling …
  just attack our system, try to break it in every aspect possible."* Use the
  smartest models for the adversary.
- **The benchmark is the ever-expanding core.** *"very comprehensive and the core
  thing that always gets expanded and improved until saturated. every quantifiable
  metric we need to verifiably hit the top mark before moving on to the next thing."*
- **Persist everything.** *"everything needs to be 100% persisted … full episodic
  semantic procedure logs of everything that gets built, everything that is
  happening, and all of my agent inputs."*

## Chronological directives

1. **Full standalone agent env, akin to prod, own everything.** A production-parallel
   environment on its own branch with its own `.env`, own servers, own Scaleway —
   "own everything." A 24/7 loop where the agent deterministically tests, stress-tests,
   scale-tests Platinum. *"ONLY 1 goal --> making it a scaleable ai agent sandbox cloud
   akin to … e2b (which … runs only on hyperscalers)."* Ours runs on own metal.
2. **24/7 loop, self-improving.**
3. **Implement Continual Harness (arXiv:2605.09998) e2e** with self-improving management
   of subagents that work on different things. Standalone `agent-1.platinum.dev`,
   its only goal to improve/test/build a Daytona/e2b/Modal-worthy competitor, remove all
   flakiness, reliable + infinite scale.
4. **Just a separate env like dev/prod — "agent-envs."**
5. **Set it up fully on `kortix.yaml` / Kortix Cloud** in depth (the harness runs on Kortix).
6. **e2e — buy everything, set up as its own full standalone prod env.**
7. **Create a separate branch, call it `agent1`.**
8. **Make it a real EVAL/BENCHMARK — an actual deterministic one.**
9. **Apply karpathy/autoresearch methodology** against the benchmark; test everything,
   make it fail, push to the limits, 100% prod-ready.
10. **Full DEV ENV completely for agent1, fully isolated, "so we can do whatever we want."**
11. **Identical to staging/dev/prod — deploy it e2e as a full standalone dev env** (with FE).
12. **"Nothing happens" on login → fix the full flow e2e.** (Was cookie-domain sibling bug.)
13. **Secrets "not enabled" → enable them.** (Keyring config.)
14. **Design the 24/7 loop chasing one goal** — how to make the eval good.
15. **"then its a shit BENCHMARK"** — it must test scalability, actual loads, edge cases,
    not soft single-op thresholds.
16. **Research verifiably prove we compete on SCALE, in depth, on ALL metrics.**
17. **Sample workflows on sandboxes to test loads; ALL cases** — migrations node→node,
    retiring a node, node death, etc. *"all the different cases that exist."*
18. **Nuke the current bench. ComputeSDK is a good reference but only performance —
    we ALSO need adversarial (saturate, try to escape) + host-side chaos (we fuck with
    the host: warm migrations, node death).**
19. **Go build it e2e.**
20. **List ALL the flows across.** *"like if a data center starts burning or machine
    random flaky … we have backups we can easily restore, we check on health. YK all
    the cases. I want a list of ALL THE FLOWS ACROSS that we could potentially encounter."*
    → became `bench/BENCHMARK.md §4` (~70 cases).
21. **Design the 24/7 coding agent (prime-agent-style, RLM), Better Stack error
    ingestion, never stop, benchmark ever-expanding, robustness core.** A single
    error-ingestion session gets every Better Stack error webhook and resolves it e2e;
    it has access to agent1 + observes prod. *"there is one error ingestion agent
    session thread which is going to get all the webhooks from better stack on any
    error and it's automatically going to end-to-end resolve them."* Test on internal
    production by running real internal projects on it.
22. **Persist everything to core memory** — concrete structure, digest all prompts,
    episodic/semantic/procedural. AND build the stress + adversarial autonomous loop
    using the smartest models to attack the system in every aspect for absolute
    robustness/stability.
23. **Run one bounded autonomous goal cycle per supervisor invocation.** Load the
    persistent brain first, do exactly one highest-leverage measure/break/fix/benchmark
    action end-to-end on the isolated agent1 lane, document all evidence, commit only
    to `agent1`, then exit so the supervisor can invoke the next cycle. *"You run one
    cycle now, autonomously, then exit (a supervisor re-invokes you forever)."*

## Constraints he's set (safety envelope)

- Own, isolated everything (org/project/keys/hosts/DB/domain) — proven by `env.sh check`.
- Deploy real infra on Scaleway (bought: STANDARD3 CP + EM-B130E host, agent1 project).
- The harness holds agent1 creds only; never merges its own CRs; prod is observed +
  human-gated, not self-mutated.
