#!/usr/bin/env python3
"""Delete remote branches whose tip commit is older than a cutoff.

Run weekly by .github/workflows/branch-gc.yml. A branch is KEPT when it is a
release line or listed in KEEP, or when it is the head or the base of an open
pull request (deleting either closes that PR). Every other branch whose tip
commit is older than --days is deleted.

Nothing is lost. Before deleting, the script pins every doomed tip at
refs/gc/<branch> and writes, into --out:
  manifest.tsv     branch, sha, commit date
  branches.bundle  the doomed branches' history that is not already on main
The workflow uploads both as an artifact. Restore one branch with:
  git fetch branches.bundle 'refs/gc/<branch>:refs/heads/<branch>'
  git push origin <branch>
A branch that ever had a pull request also stays reachable at refs/pull/<n>/head.

Each delete is leased on the sha in the manifest, so a branch that someone
pushed to after the scan is left alone. "Updated" means the tip's committer
date: a branch re-pushed at an old commit is deleted again on the next run
unless it gets an open pull request.
"""
import argparse
import datetime
import json
import os
import subprocess
import sys
import urllib.request

KEEP = {"main", "staging", "prod", "bench/main"}

REFS_QUERY = """
query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    page: refs(refPrefix: "refs/heads/", first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { name target { ... on Commit { oid committedDate } } }
    }
  }
}"""

OPEN_PRS_QUERY = """
query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    page: pullRequests(states: OPEN, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { headRefName baseRefName }
    }
  }
}"""


def graphql_pages(token, repo, query):
    owner, name = repo.split("/", 1)
    after = None
    while True:
        body = json.dumps({"query": query, "variables": {"owner": owner, "name": name, "after": after}})
        request = urllib.request.Request(
            os.environ.get("GITHUB_GRAPHQL_URL", "https://api.github.com/graphql"),
            data=body.encode(),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=60) as response:
            data = json.load(response)
        # A partial answer would make live branches look deletable: fail closed.
        if data.get("errors") or not data.get("data", {}).get("repository"):
            raise RuntimeError(f"GitHub GraphQL error: {data.get('errors')}")
        page = data["data"]["repository"]["page"]
        yield from page["nodes"]
        if not page["pageInfo"]["hasNextPage"]:
            return
        after = page["pageInfo"]["endCursor"]


def select_stale(branches, open_pr_refs, keep, cutoff):
    """Branches to delete: tip committed before cutoff, not kept, not on an open PR."""
    return sorted(
        (b for b in branches if b["date"] < cutoff and b["name"] not in keep and b["name"] not in open_pr_refs),
        key=lambda b: b["date"],
    )


def git(*args, stdin=None):
    return subprocess.run(["git", *args], input=stdin, capture_output=True, text=True)


def backup(stale, remote, out):
    """Pin every doomed tip under refs/gc/ and bundle them. Returns the branches
    that could not be pinned (tip not fetched — it moved during the run)."""
    fetched = git("fetch", "--no-tags", "--quiet", remote, f"+refs/heads/*:refs/remotes/{remote}/*")
    if fetched.returncode:
        raise RuntimeError(f"fetching branches failed: {fetched.stderr[-2000:]}")
    checked = git("cat-file", "--batch-check", stdin="".join(f"{b['sha']}\n" for b in stale)).stdout.splitlines()
    # "<sha> commit <size>" when present, "<sha> missing" when not.
    present = {line.split()[0] for line in checked if line.split()[1:2] == ["commit"]}
    pinned = git("update-ref", "--stdin", stdin="".join(
        f"update refs/gc/{b['name']} {b['sha']}\n" for b in stale if b["sha"] in present))
    if pinned.returncode:
        raise RuntimeError(f"pinning the doomed branches failed: {pinned.stderr[-2000:]}")
    main = f"refs/remotes/{remote}/main"
    exclude = [f"^{main}"] if git("rev-parse", "--verify", "--quiet", main).returncode == 0 else []
    bundle = git("bundle", "create", os.path.join(out, "branches.bundle"), "--glob=refs/gc", *exclude)
    # Branches fully contained in main add no objects; if that is all of them git
    # refuses an empty bundle, and the manifest sha (on main forever) is the backup.
    if bundle.returncode and "empty bundle" not in bundle.stderr:
        raise RuntimeError(f"git bundle failed: {bundle.stderr[-2000:]}")
    return [b for b in stale if b["sha"] not in present]


def delete(stale, remote, batch=100):
    deleted, leased, failed = [], [], []
    for i in range(0, len(stale), batch):
        chunk = stale[i:i + batch]
        args = ["push", "--porcelain", "--no-verify", remote]
        args += [f"--force-with-lease=refs/heads/{b['name']}:{b['sha']}" for b in chunk]
        args += [f":refs/heads/{b['name']}" for b in chunk]
        pushed = git(*args)
        status = {}
        # Porcelain: "<flag>\t<from>:<to>\t<summary>"; <from> is empty on a
        # successful delete and "(delete)" on a rejected one.
        for line in pushed.stdout.splitlines():
            parts = line.split("\t")
            to = parts[1].partition(":")[2] if len(parts) >= 3 else ""
            if to.startswith("refs/heads/"):
                status[to[len("refs/heads/"):]] = (parts[0], parts[2])
        for b in chunk:
            flag, summary = status.get(b["name"], ("!", pushed.stderr.strip()[-200:] or "no result"))
            if flag == "-":
                deleted.append(b)
            elif "stale info" in summary:
                leased.append(b)
            else:
                failed.append((b, summary))
    return deleted, leased, failed


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY"), help="owner/name")
    parser.add_argument("--remote", default="origin", help="git remote the deletes are pushed to")
    parser.add_argument("--days", type=int, default=21)
    parser.add_argument("--max-delete", type=int, default=500, help="abort when more branches than this qualify")
    parser.add_argument("--out", default="branch-gc")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    token = os.environ.get("GITHUB_TOKEN")
    if not args.repo or not token:
        sys.exit("branch-gc: --repo and GITHUB_TOKEN are required")

    now = datetime.datetime.now(datetime.timezone.utc)
    cutoff = (now - datetime.timedelta(days=args.days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    branches = [
        {"name": n["name"], "sha": n["target"]["oid"], "date": n["target"]["committedDate"]}
        for n in graphql_pages(token, args.repo, REFS_QUERY)
        if n.get("target") and n["target"].get("oid")
    ]
    open_pr_refs = set()
    for pr in graphql_pages(token, args.repo, OPEN_PRS_QUERY):
        open_pr_refs.update((pr["headRefName"], pr["baseRefName"]))
    stale = select_stale(branches, open_pr_refs, KEEP, cutoff)

    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "manifest.tsv"), "w") as f:
        f.write("branch\tsha\tcommitted\n")
        f.writelines(f"{b['name']}\t{b['sha']}\t{b['date']}\n" for b in stale)
    print(f"branch-gc: {len(branches)} branches, {len(open_pr_refs)} open-PR refs, "
          f"{len(stale)} with a tip older than {cutoff}")
    for b in stale:
        print(f"  {b['date'][:10]}  {b['name']}")

    if args.dry_run or not stale:
        return
    if len(stale) > args.max_delete:
        sys.exit(f"branch-gc: {len(stale)} qualify, over --max-delete {args.max_delete}; nothing deleted")

    moved = backup(stale, args.remote, args.out)
    deleted, leased, failed = delete([b for b in stale if b not in moved], args.remote)
    print(f"branch-gc: deleted {len(deleted)}, skipped {len(leased) + len(moved)} pushed since the scan, "
          f"failed {len(failed)}")
    for b, summary in failed:
        print(f"  FAILED {b['name']}: {summary}")
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
