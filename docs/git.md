---
title: Git in Sandboxes
description: Run git inside the sandbox with exec.
---

There is no git HTTP API. Run the `git` binary inside the sandbox with
[exec](exec.md). The base template ships it; add it to a custom template with an
`apt` step (`{"op": "apt", "packages": ["git"]}`).

```ts
await sbx.exec(["git", "clone", "--depth", "1", url, "/workspace/repo"]);
await sbx.exec(["git", "-C", "/workspace/repo", "checkout", "-b", "fix/null-pointer"]);
const r = await sbx.sh("cd /workspace/repo && pytest -q");
if (r.exit_code === 0) {
  await sbx.exec(["git", "-C", "/workspace/repo", "commit", "-am", "fix(npe): handle empty input"]);
  await sbx.exec(["git", "-C", "/workspace/repo", "push", "origin", "fix/null-pointer"]);
}
```

```python
sbx.exec(["git", "clone", "--depth", "1", url, "/workspace/repo"])
sbx.exec(["git", "-C", "/workspace/repo", "commit", "-am", "msg"]).check()
```

Each `exec` call has a ceiling of about 85 s. Run a long clone or a test
suite as a [managed process](processes.md).

## Credentials

An HTTPS token passed in the clone URL or through `env` is readable by anything in
the sandbox. To keep a token out of the sandbox, store it as an org secret
(`pt secret create`, see [CLI](cli.md#manage-secrets)), bind it to the sandbox for
the git host, and let the egress proxy add the `authorization` header on HTTPS
requests.

For SSH remotes, write a deploy key into the guest yourself (for example with the
[filesystem API](filesystem.md) to `~/.ssh/id_ed25519`, mode `600`) and use
`git@host:org/repo.git` URLs.
