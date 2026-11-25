# Runners cutover: one repository at a time

Moves a customer repository's CI jobs from the previous runner service to
Platinum Runners. Customers change nothing in their workflows: the previous
service's `runs-on` labels are read as Platinum labels.

**The rule:** a repository is served by one service at a time. If both
GitHub Apps are installed on it and both have it switched on, every job gets
two VMs. So it is switched **off** in the previous service, its live VMs
finish, and only then is it switched **on** in Platinum.
`apps/api/scripts/runners-cutover.ts` does these steps in that order and
refuses to skip any of them.

Internal: this page is not published on the docs site (`apps/web/docs-site-exclude.txt`).

## What the previous service does with a switched-off repository

- Its job webhooks for the repository are ignored, so it records no new jobs.
- It starts no VM for the repository's queued jobs.
- A VM running a job finishes it. An idle or booting VM is deregistered and
  reaped.
- It stops updating the repository's job rows. A job left `queued` in its
  database stays `queued` there forever. The cutover hands those jobs to
  Platinum (step 5 below), so it waits on live VMs, not on queued jobs.

## Before you start

1. The org exists in Platinum, and its runner GitHub App installation grants
   the repository: Dashboard → Runners → link the installation, then sync.
   The repository row must have a linked installation that was not imported
   and is not suspended. The script checks this.
2. The previous service's org is the one that serves the repository. The
   script finds it from the repository's GitHub id.
3. Get these environment variables (they are never printed):

   | Variable | What |
   |---|---|
   | `SOURCE_DATABASE_URL` | The previous service's Postgres. |
   | `DATABASE_URL` | Platinum's Postgres (the region that holds the org's runner tables). |
   | `SOURCE_API_URL` | Optional. The previous service's base URL. If set, the repository is switched through its API (`PATCH /api/repos/:owner/:name`) instead of a database write. This is preferred. |
   | `SOURCE_API_COOKIE` | With `SOURCE_API_URL`: the `Cookie` header of a signed-in owner or admin of the org on the previous service. |
   | `SOURCE_API_ORG_HEADER` | Optional, `"<header>: <org slug>"`: names the org when that session's active org is a different one. |

4. Find the GitHub repository id: `gh api repos/<owner>/<name> --jq .id`.

## Cutover

```bash
cd apps/api
# 1. Dry run (the default). It reads both sides, runs the history import as a
#    dry run, and prints the plan. It writes nothing.
bun scripts/runners-cutover.ts <platinum_org_id> <github_repo_id>

# 2. Do it.
bun scripts/runners-cutover.ts <platinum_org_id> <github_repo_id> --execute
```

`--execute` runs these steps. Any step already done is skipped:

1. **Check** both sides. It refuses if Platinum cannot serve the repository,
   or if both services have it switched on (fix that first; see below).
2. **Import** the repository's history: runs, jobs, finished VMs and spawn
   failures, under every name it had. This uses `runners-import.ts --repo-id`
   and only upserts. It never switches anything and never replaces the
   installation Platinum linked.
3. **Switch off** the repository in the previous service, through its API or
   its database. A database switch also writes the same activity-feed event
   its own switch writes.
4. **Wait** until the previous service has no live VM for the repository
   (`--wait-timeout`, default 900 s; `--poll`, default 5 s). If the wait times
   out, the script switches the repository back on there, changes nothing
   else, and refuses (exit 3). Run it again once the job has finished, or with
   a longer timeout.
5. **Import again.** This picks up the jobs and VMs that finished meanwhile,
   and the jobs still queued. Platinum's safety poll admits those queued jobs.
6. **Switch on** the repository in Platinum. This writes a
   `runner.repo.update` audit event.

The output shows each side's state before and after: switched on or off, live
VMs, queued jobs and running jobs. Add `--json` for machine output.

**Downtime:** none for jobs. A job queued between step 3 and step 6 waits in
GitHub's queue for that long (about the length of the longest running job)
and then runs on Platinum. GitHub keeps a queued job for 24 hours.

**Re-running** after a finished cutover reports "already done", imports any
history that finished since, and switches nothing. After an interruption, a
re-run resumes. Two runs for the same repository at once are refused (an
advisory lock in Platinum's database).

Exit codes: 0 done, already done, or a dry run that would go ahead. 3 refused.
2 bad input or an error.

## Rollback

```bash
bun scripts/runners-cutover.ts <platinum_org_id> <github_repo_id> --rollback            # dry run
bun scripts/runners-cutover.ts <platinum_org_id> <github_repo_id> --rollback --execute
```

This switches the repository off in Platinum, waits for its Platinum VMs to
finish (or refuses and switches it back on after the timeout), then switches
it on in the previous service. That service's safety poll picks up the jobs
GitHub still has queued. Jobs Platinum ran after the cutover stay in Platinum's
history; they are not copied back. The previous service must still have an
installation for the repository.

## If both services have it switched on

Every job can get two VMs. The script refuses to run in this state. Switch the
repository off on one side straight away: `--rollback --execute` gives it back
to the previous service, or switch it off in the Platinum dashboard. Then
cut over again.

## Testing

`apps/api/scripts/runners-cutover.int.test.ts` runs against two scratch
databases on the local Postgres. One is built from the previous service's own
migrations when `RUNNERS_SOURCE_CHECKOUT=<path to its checkout>` is set, or
otherwise from the columns the script reads. The other is Platinum's, built
with `db:migrate` plus the hand migrations. The test covers a dry run, a
refusal while a job runs, a cutover through the API, a re-run and a rollback.

```bash
cd apps/api
bun test scripts/runners-cutover.int.test.ts
RUNNERS_SOURCE_CHECKOUT=/path/to/checkout bun test scripts/runners-cutover.int.test.ts
```
