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

The drivers cover lifecycle, pagination entry points, foreground execution,
file round-trips, timers, and preview links. Control-plane unit tests do not
replace this run because guest operations require the Linux data plane.
