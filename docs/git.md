---
title: Git in sandboxes
description: Clone, commit and push from a sandbox by running git with exec.
---

Git runs inside a sandbox as the `git` program. There is no git API: run `git` with [exec](exec.md), and run a long clone or a test suite as a [managed process](processes.md).

## Clone a repository

Clone a repository by running `git clone` in the sandbox.

```ts
const r = await sbx.exec(["git", "clone", "--depth", "1", "https://github.com/pallets/itsdangerous", "/workspace/repo"]);
r.check();
```
```python
sbx.exec(["git", "clone", "--depth", "1", "https://github.com/pallets/itsdangerous", "/workspace/repo"]).check()
```
```bash
pt sandbox exec $ID -- git clone --depth 1 https://github.com/pallets/itsdangerous /workspace/repo
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/exec" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"cmd": ["git", "clone", "--depth", "1", "https://github.com/pallets/itsdangerous", "/workspace/repo"]}'
```

One `exec` call waits about 85 s at most. Start a larger clone as a managed process, then wait for it.

If your template has no `git`, add it with an `apt` step: `aptInstall(["git"])` in TypeScript, `apt_install(["git"])` in Python. See [Templates](templates.md).

## Commit and push

Commit and push by running `git` with `-C` and the repository path. Each `exec` call starts in `/`, so name the path in every call.

```ts
const repo = "/workspace/repo";
await sbx.exec(["git", "-C", repo, "checkout", "-b", "fix/empty-input"]);
const tests = await sbx.sh(`cd ${repo} && pytest -q`);
if (tests.exit_code === 0) {
  (await sbx.exec(["git", "-C", repo, "commit", "-am", "fix: handle empty input"])).check();
  (await sbx.exec(["git", "-C", repo, "push", "origin", "fix/empty-input"])).check();
}
```
```python
repo = "/workspace/repo"
sbx.exec(["git", "-C", repo, "checkout", "-b", "fix/empty-input"])
tests = sbx.sh(f"cd {repo} && pytest -q")
if tests.exit_code == 0:
    sbx.exec(["git", "-C", repo, "commit", "-am", "fix: handle empty input"]).check()
    sbx.exec(["git", "-C", repo, "push", "origin", "fix/empty-input"]).check()
```
```bash
pt sandbox exec $ID 'cd /workspace/repo && git commit -am "fix: handle empty input" && git push origin fix/empty-input'
```
```curl
curl -X POST "$PT_API_URL/v1/sandboxes/$ID/exec" \
  -H "Authorization: Bearer $PT_TOKEN" \
  -d '{"cmd": ["git", "-C", "/workspace/repo", "push", "origin", "fix/empty-input"]}'
```

## Authenticate without a token in the sandbox

> **Warning:** A token in the clone URL or in an environment variable is readable by every process in the sandbox.

Store the token as a [secret](secrets.md) in placeholder mode instead. The sandbox then holds only a placeholder, and the egress proxy swaps in the real token on requests to `github.com`.

```bash
printf '%s' "$GITHUB_TOKEN" | pt secret create github --allow github.com --mode placeholder
pt sandbox create -t pt-base --secret github=GITHUB_TOKEN
pt sandbox exec $ID 'git clone "https://x-access-token:$GITHUB_TOKEN@github.com/org/repo.git" /workspace/repo'
```

See [Use placeholder mode](secrets.md#use-placeholder-mode) for the SDK and REST forms.

## Use an SSH remote

An SSH remote needs a private key in the sandbox. Write a deploy key to `/root/.ssh/id_ed25519` with mode `0600` through the [filesystem API](filesystem.md#read-and-write), then use `git@host:org/repo.git` URLs. The key stays readable by every process in the sandbox, so prefer a read-only deploy key.
