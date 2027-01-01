# SDK compatibility conformance

This harness installs the tested published SDK versions into a temporary
directory and runs their normal clients against a live Platinum deployment.

Requirements:

- compatibility flags enabled;
- a Linux/KVM host attached to the control plane;
- a Platinum API key in `PT_TOKEN`;
- wildcard DNS for the E2B-compatible domain.

```sh
PT_TOKEN=pt_live_... \
PT_API_URL=http://127.0.0.1:3000 \
E2B_DOMAIN=e2b.127.0.0.1.nip.io \
  ./verify/compat/run.sh
```

`run.sh` derives `DAYTONA_API_URL` for the compatibility surface from
`PT_API_URL`. Run the driver directly rather than through `run.sh` and it must
be set.

The drivers cover lifecycle, pagination entry points, foreground execution,
file round-trips, timers, and preview links. `daytona_ts.mjs` additionally
covers fork, archive, network settings, metrics, the filename/content search
split, replace, move, permissions, the upload aliases, and the sandbox-info
endpoints — and asserts that every documented gap answers a typed `501` rather
than a false success. `codeRun` is exercised per language (each needs its own
sandbox, since the language comes from the sandbox rather than the call).
Control-plane unit tests do not replace this run because
guest operations require the Linux data plane.

Row kinds printed by `daytona_ts.mjs`:

| Row | Meaning | Affects exit code |
|---|---|---|
| `PASS` / `FAIL` | A hard assertion. | Yes |
| `SKIP` | The installed SDK version has no such method. | No |
| `WARN` | Every candidate path for a probe hit the `501` catch-all, or a cleanup call failed. Check `apps/api/src/compat/daytona/` before believing a probe WARN — the harness infers those paths. | No |

`browsers_ts.mjs` drives the cloud-browser layers (`/compat/browserbase`, `/compat/steel`) with
the official Browserbase and Steel SDKs and Playwright: create, connect through the URL each SDK
returns, navigate, live view, reconnect, a context that carries a cookie into the next session,
release, and a refused field. Set `PT_PROXY_COUNTRY=US` to run every session on the managed
residential proxy. `browsers_py.py` is the same contract for the Python SDKs (`pip install
browserbase steel-sdk`), without Playwright.

`browsers_more_ts.mjs` does the same for the Kernel, Browser Use, Hyperbrowser and Anchor layers
(`/compat/kernel`, `/compat/browser-use`, `/compat/hyperbrowser`, `/compat/anchor`) with
`@onkernel/sdk`, `browser-use-sdk`, `@hyperbrowser/sdk` and `anchorbrowser`: create, connect,
navigate, a fresh URL on a read, live view or pages, end, a profile that carries a cookie into the
next session (Kernel, Anchor), and a refused field in each vendor's own error shape.
`browsers_more_py.py` is that contract for their Python SDKs (`pip install kernel browser-use-sdk
hyperbrowser anchorbrowser`), without Playwright; the Python SDKs validate answers with pydantic, so
it also proves the answers' types (Browser Use's UUID ids among them).

`packages/compat-matrix.json` is the matching truth table; keep the two in step.
