# Docs style contract (internal — never published)

Every page follows these rules. Edits that break them get rejected.

1. **Open capability-first.** First line = what it is and what it does, plain words. No history, no mechanics, no edge cases in paragraph one.
2. **Imperative section titles.** "Create a sandbox", "Expose a port" — not "Sandbox creation", not "Attaching".
3. **One idea per sentence.** If a sentence has two semicolons or three clauses, split it or cut it.
4. **≤1 line of prose before a code block.** Lead in, then show.
5. **Usage over internals.** Say what happens, not how the kernel does it.
6. **Detail lives in reference.** Exhaustive params, ranges, status codes, collision rules → tables low on the page, SDK pages, or /docs/api. Never the intro.
7. **Only facts that exist in code.** No invention. Anything unverified gets deleted, not softened.
8. **No competitor names. No copied phrasing.** Inspired voice, original sentences.
9. **Tables > prose. ≤3 callouts/page, Warnings only for real footguns.**
10. **Conventions:** adjacent ts/python/bash fences (synced tabs), `client` as the SDK variable, `PT_API_URL`/`PT_TOKEN`.

11. **Compare pages are the exception to rule 8.** Pages under `docs/compare/` name the products they compare, because the reader asked about them. Every rival fact links the rival's own page with the month it was checked, a 'When to pick X' section says where the rival is the better choice, and no sentence is copied from a rival.
