# Platinum user-flow contract

`tests/test.ts` maps every primary platform journey to its user surfaces,
proving suites, recorder actions, edge cases, and known gaps.

The map complements focused tests. It does not combine hundreds of isolated
tests into one process. Bun module mocks leak across files, PostgreSQL tests
need a migrated database, and host tests need Linux capabilities.

## Philosophy

1. Describe behavior as a user journey, not as a route inventory.
2. Prove shared behavior through REST, SDK, CLI, MCP, web, edge, and host layers.
3. Record every web journey through the same map used by automated checks.
4. Keep known gaps explicit. A missing fixture is not a passing test.
5. Separate offline, integration, Development, and destructive manual tiers.
6. Run live mutation only in the dedicated Development QA organization.
7. Tag and delete every live resource. Treat cleanup proof as an assertion.
8. Never default a mutating suite to Production.

## Commands

```bash
bun run test:flows
bun run test:flows:list
bun tests/test.ts list cli
bun tests/test.ts run sdk-ts cli mcp
bun run test:flows:offline
bun tests/test.ts recorder sandbox-lifecycle > /tmp/flow.mjs
```

The offline aggregate expects package dependencies to be installed. The CI
workflow runs each package in a clean, isolated job instead.

Development suites require both:

```text
PT_API_URL=https://api-dev.platinum.dev
PT_QA_API_KEY=<dedicated QA organization key>
```

The runner rejects other live API URLs. It never reads a personal CLI profile.
Fleet-chaos suites additionally require `PT_ALLOW_FLEET_CHAOS=1`.

## Adding a feature

Update `tests/test.ts` in the same change as a new user-facing operation.

- Add or extend one journey.
- List every applicable surface.
- Map at least one focused suite.
- Name at least three boundary or failure cases.
- Add recorder actions when `web` is a surface.
- Record an unresolved fixture or product hole in `gap`.

`bun run test:flows` rejects unknown suites, duplicate IDs, web journeys without
recorder mappings, and under-specified edge-case lists.
