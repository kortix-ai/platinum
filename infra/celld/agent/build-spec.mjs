// Generate the workspace image spec FROM the daemon source.
//
// Platinum has no Dockerfile: a template image is built from a spec JSON (see
// ../pt-celld.spec.json) whose `steps` are apt / run / copy / env, applied to a
// base image by the platform's own builder. `copy` carries file content inline
// as base64, which is exactly the kind of thing that rots the moment it is
// pasted by hand — so it is generated here instead, and `npm run spec` is part
// of the build rather than a thing someone remembers to redo.
//
// Dockerfile.celld in this directory is NOT this. It is a local test harness,
// because Platinum's builder does not run on a laptop; it mirrors the celld
// install step so ./test/e2e.sh can drive a real celld without a control plane.
import { readFileSync, writeFileSync } from "node:fs";

const daemon = readFileSync(new URL("./daemon/server.js", import.meta.url));

const spec = {
  // `name` and `version` are required by POST /v1/templates/from-spec. The celld
  // spec next door omits them because it is passed inline as the `image` of a
  // sandbox create instead; including them here makes this usable BOTH ways —
  // build a reusable template, or hand it straight to a one-off sandbox.
  name: "pt-agent-daemon",
  version: "0.1.0",
  base_image: "node:22-slim",
  steps: [
    { op: "apt", packages: ["ca-certificates", "curl", "git", "ripgrep", "procps"] },
    {
      op: "copy",
      dst: "/opt/agent-daemon/server.js",
      mode: "0644",
      content_b64: daemon.toString("base64"),
    },
    {
      op: "copy",
      dst: "/usr/local/bin/agent-daemon",
      mode: "0755",
      content_b64: Buffer.from(
        [
          "#!/bin/sh",
          "# The workspace half of an agent cell: a shell and a filesystem behind",
          "# three POST routes. The cell has neither and calls in over HTTP.",
          "set -e",
          ": \"${TOKEN:?TOKEN is required — this daemon runs commands}\"",
          "mkdir -p \"${WORK_ROOT:-/work}\"",
          "# exec, so the daemon IS pid 1: if it dies the sandbox dies with it and",
          "# the platform can see that. The same mistake celld-boot.sh documents",
          "# (`tail -f /dev/null` outliving the thing it exists to run).",
          "exec node /opt/agent-daemon/server.js",
          "",
        ].join("\n"),
      ).toString("base64"),
    },
    { op: "env", key: "WORK_ROOT", value: "/work" },
    { op: "env", key: "PORT", value: "7070" },
  ],
  entrypoint: "/usr/local/bin/agent-daemon",
  default_cpu: 2,
  default_ram_mb: 2048,
  default_disk_gb: 20,
};

const out = new URL("./pt-agent-daemon.spec.json", import.meta.url);
writeFileSync(out, JSON.stringify(spec, null, 2) + "\n");
console.log(`wrote pt-agent-daemon.spec.json (daemon ${daemon.length} bytes inlined)`);
