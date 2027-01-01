---
name: learnings
description: "Recall and record verified Platinum lessons using existing memory and runbooks."
---

# Platinum learnings

Before migrations, release-related analysis or incident repair, search the existing
`.kortix/memory/MEMORY.md`, relevant docs and git history for the surface. Read matching
rules in full. Release operations remain outside the development agent's authority.

After resolving an incident or near-miss, add a short verified lesson to the existing
memory or owning runbook in the same fix PR: rule, trigger surface, observed failure,
PR/commit, and enforcing test (or explicitly unverified enforcement gap). Use synthetic
identifiers, no customer data or secrets. Do not import CompanyOS's incident ledger
or invent an index generator. Plans are not evidence and PRs cannot be parked as memory.
