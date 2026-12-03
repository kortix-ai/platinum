---
name: create-pr
description: "Own a Platinum PR from verified worktree through independent review, media, gate and merge or close."
---

# Create a Platinum PR

Read `AGENTS.md`, `CONTRIBUTING.md`, `docs/development-release-runbook.md` and
`evidence/README.md`. Load the worktree and testing skills before editing.
Use Secure > Reliable > Users happy > Scalable > Profitable to decide; on a tie,
choose the smaller, easier-to-undo change. Critical work (Production infrastructure,
secrets, access, money, public wording, irreversible actions) gets no PR: ask first.
Task approval covers ordinary branch, commit, push, PR and gated merge.

1. Join the objective's existing worktree or create one from current `origin/main`.
   Trace the implementation and tests; read the closest merged PRs with
   `gh pr list -R kortix-ai/platinum --search '<area>' --state merged -L 5`.
2. Make the narrow change. Run the exact affected CI commands with the pinned
   versions in the testing skill. Capture commands and real output, including
   failures and skipped checks. Never weaken a failing guard without explaining why.
3. For observable behavior, ship off by default behind `flags.*` or a per-org
   `limits.org_overrides` grant. State the switch and exact Kortix-org enable call
   in the body. Follow `evidence/README.md`: `feature` label, measured evidence JSON,
   discriminating test, dynamic giga check (or honest gap), commit-bound eval;
   `python3 evidence/check.py --pr <pr> --git` must pass. Docs-only work is exempt.
4. Exercise user-visible behavior on a local stack or Platinum Dev, never Production.
   Load agent-browser; record web/dashboard, CLI/SDK output or API request/read-back
   as a short video, plus one captioned screenshot per step. Sign in before recording.
   For a terminal-only flow record a sanitized terminal, not a credential-bearing command.
   Inspect the video frame by frame (extract frames with ffmpeg) and inspect every image.
   Synthetic data only. Keep media in ignored `output/pr/`; never commit it.
   Code-only work uses exactly `No demo video: code-only change` plus real test output.
5. Source the approved agent-kortix GitHub identity helper in every new shell before
   git commits/pushes or gh. Stage named files, commit a conventional subject.
   Review `git diff origin/main...HEAD` yourself, then obtain independent fresh-context
   review of the task, diff and real test output (platinum-dev: `platinum-dev-reviewer`).
   Fix every blocker and re-review, at most three rounds. Open only on PASS.
6. Write the body to a file using `.github/pull_request_template.md`, headings intact,
   Review in 60 seconds first. No invented measurements, customer data or secrets.
   Name risk and rollback. In the managed environment use `$PDEV pr --title '<subject>'
   --body-file <file>`: it pushes, opens ready into `main`, adds `ready-for-test` and
   enables squash auto-merge. Outside it, push the topic branch, `gh pr create --base main
   --title '<subject>' --body-file <file>`, `gh pr edit <pr> --add-label ready-for-test`,
   then `gh pr merge <pr> --auto --squash`. Never draft, bypass gate or add bench-priority.
   Prepare the whole head before pushing; every new head goes to the bench queue's back.
7. Attach media with `gh pr edit <pr> --body-file output/pr/body.md --attach <file>`
   (gh 2.101); local inline Markdown references are replaced with asset URLs.
   Read the body back and GET each `https://github.com/user-attachments/assets/...` URL.
   If GraphQL refuses read:org, use a small reviewed REST helper: POST raw bytes to
   `https://uploads.github.com/user-attachments/assets?name=...&content_type=...&repository_id=...`.
   Pass Authorization only through curl config on stdin or a 0600 file, never argv.
   Validate the returned asset URL, splice it into the latest body and PATCH using
   `gh api -X PATCH repos/kortix-ai/platinum/pulls/<pr> -F body=@<body-file>`.
   Test the helper before use; never broaden token permissions. Preserve uploaded URLs.
8. Watch `gh pr checks <pr>` and `gh pr view <pr> --json state,mergeCommit` until MERGED.
   Read the gate's evidence report. Fix every failing job on a new SHA; never toggle
   admission labels or rerun a failed head to obtain green. Gate can be temporarily red
   while the bench runs; it refreshes itself. If main conflicts, merge current main and
   push once. Never force-push. A Checks permission refusal is a blocker to report,
   not a passing result. Never dispatch release/deployment workflows.

## Merge or close, never park

The agent owns the PR to MERGED (record merge SHA), or CLOSED with a one-line reason
comment: superseded, obsolete, wrong approach or fails the charter. No human review is
required; a person's hold must be respected. For closure:
`gh pr close <pr> --comment '<one-line reason>'`.
An open or merely green PR is not shipped. Report URL, head SHA, test results, Dev proof,
merge SHA or closure reason, and anything unverified. A merge reaches Dev, not Production.
