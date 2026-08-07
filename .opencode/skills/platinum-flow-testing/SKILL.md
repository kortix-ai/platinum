---
name: platinum-flow-testing
description: Use when adding, changing, auditing, or recording Platinum user flows, E2E tests, API tests, SDK tests, CLI tests, MCP tests, or tests/test.ts coverage.
---

# Platinum flow testing

Use `tests/test.ts` as the executable source of truth for platform journeys.
Read `tests/README.md` before changing the map.

## Workflow

1. Read the product implementation and focused tests. Never infer behavior.
2. Locate the journey with `bun tests/test.ts list <surface>`.
3. Add focused tests at the layer that owns the invariant.
4. Update the journey's surfaces, suites, edge cases, recorder map, and gap.
5. Run `bun run test:flows` and the affected focused suites.
6. For user-facing work, load `flowcheck` after implementation and verification.
7. Generate its flow with `bun tests/test.ts recorder <flow-id> > /tmp/flow.mjs`.
8. Follow flowcheck's Development-only preflight, recording, evidence, and cleanup contract.

## Coverage rules

- A happy-path assertion is not edge-case coverage.
- Cross-surface behavior must share one journey and name every proving suite.
- Web journeys require recorder actions with user-visible waits.
- Record blocked fixtures and product holes as `gap`; never silently skip them.
- Keep live suites on `https://api-dev.platinum.dev` in the QA organization.
- Never use a personal CLI profile or a Production default.
- Treat leaked plaintext, cross-organization access, and cleanup residue as failures.
- Keep offline, database integration, Development, and fleet-chaos tiers separate.

## Loop

On failure, preserve the failing assertion, fix the narrowest owning layer,
rerun that suite, rerun the journey contract, then record the same flow again.
Do not weaken an assertion to make a run green.
