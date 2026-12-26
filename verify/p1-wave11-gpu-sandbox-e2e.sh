#!/usr/bin/env bash
# GPU sandboxes, end to end, on a real GPU host. All of it is in
# gpu_sandbox_e2e.py (its header has the environment and the exit codes);
# test_gpu_sandbox_e2e.py proves that failures are reported as failures.
#
#   PT_API_URL=... PT_API_KEY=... PT_GPU_TPL=cuda PT_GPU_HOST="ssh root@gpu-1" PT_ADMIN_TOKEN=... \
#     bash verify/p1-wave11-gpu-sandbox-e2e.sh --strict --drill-quarantine
exec python3 -u "$(dirname "$0")/gpu_sandbox_e2e.py" "$@"
