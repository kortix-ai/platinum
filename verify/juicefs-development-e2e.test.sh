#!/usr/bin/env bash
# Source-only guard for the externally gated Development runner. It must remain
# dry by default and retain the explicit safety/evidence stages without needing
# Development tokens or network access in CI.
set -euo pipefail

repo=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
runner="$repo/verify/juicefs-development-e2e.sh"

bash -n "$runner"
bash "$runner" --dry-run >/dev/null
grep -Fq 'guest_exec_expect_errno' "$runner"
grep -Fq 'guest response omitted a numeric exit code' "$runner"
grep -Fq 'PT_JUICEFS_E2E_PREFIX' "$runner"
grep -Fq 'PT_JUICEFS_E2E_SCW_PROJECT_ID' "$runner"
grep -Fq 'PT_JUICEFS_E2E_STORAGE_AUDIT_FILE' "$runner"
grep -Fq 'storage_scope_audit' "$runner"
grep -Fq 'juicefs-development-storage-audit.py' "$runner"
grep -Fq 'operator physical JuiceFS prefix does not match the verified formatted filesystem name' "$runner"
grep -Fq '/v1/admin/hosts/$PT_JUICEFS_E2E_HOST_A_ID/roll' "$runner"
grep -Fq 'PT_JUICEFS_E2E_ALLOW_HOST_ROLL' "$runner"
grep -Fq 'wait_canonical_host_roll' "$runner"
grep -Fq 'wait_canonical_host_roll_workflow' "$runner"
grep -Fq '/v1/admin/hosts/$host/rolls/$correlation' "$runner"
grep -Fq 'workflow SHA differs from the required exact CP SHA' "$runner"
grep -Fq 'post-workflow host-agent restart generation' "$runner"
grep -Fq 'canonical_host_agent_roll_b' "$runner"
grep -Fq 'fixture B attachment data/mount did not survive canonical host-agent roll' "$runner"
grep -Fq 'checkpoint_attachment_identity' "$runner"
grep -Fq 'assert_checkpoint_attachments_recovered' "$runner"
grep -Fq '== ($expected | sort_by(.id))' "$runner"
grep -Fq 'exact attached export identity through quiesce and resume' "$runner"
grep -Fq 'original attachment IDs/epochs' "$runner"
grep -Fq 'start_checkpoint_writer' "$runner"
grep -Fq 'checkpoint_writer_cut' "$runner"
grep -Fq 'assert_checkpoint_writer_prefix' "$runner"
grep -Fq 'checkpoint_writer_live_progress' "$runner"
grep -Fq 'assert_checkpoint_writer_resumed' "$runner"
grep -Fq 'post-recovery progress increment' "$runner"
grep -Fq 'complete acknowledged writer-' "$runner"
grep -Fq 'checkpoint_writer_a_started=1' "$runner"
grep -Fq 'checkpoint_writer_b_started=1' "$runner"
if grep -Fq 'ensure_active_attachment' "$runner"; then
  echo 'checkpoint verifier must not POST replacement attachments' >&2
  exit 1
fi
grep -Fq 'checkpoint did not flush writer B before publishing' "$runner"
grep -Fq 'test ! -e /mnt/git-a/.git' "$runner"
grep -Fq '! git -C /mnt/git-a remote -v' "$runner"
grep -Fq 'git_a_precheckpoint_$endpoint' "$runner"
grep -Fq 'git_read_eventually' "$runner"
grep -Fq '"$status" == 503' "$runner"
grep -Fq '/git-workspaces/$git_workspace_a/restore' "$runner"
grep -Fq 'Git workspace restore did not recover the checkpoint tree' "$runner"
grep -Fq '/v1/git-projects/$project_id/usage/reconcile' "$runner"
grep -Fq 'volume_git_project_usage_reconcile' "$runner"
grep -Fq 'idempotencyKey: process.env.PT_JUICEFS_E2E_GIT_USAGE_KEY' "$runner"
grep -Fq 'idempotency_key=__import__("os").environ["PT_JUICEFS_E2E_GIT_USAGE_KEY"]' "$runner"
grep -Fq -- '--idempotency-key "$git_usage_cli_key"' "$runner"
grep -Fq 'MCP Git mutation omitted a durable public operation' "$runner"
grep -Fq 'volumes.operations.wait(operation.id' "$runner"
grep -Fq 'subpath-e2e/allowed' "$runner"
grep -Fq 'subpath traversal rejection request could not be completed' "$runner"
grep -Fq '%252f..%252fsibling' "$runner"
grep -Fq 'PT_JUICEFS_(META|S3)_' "$runner"
grep -Fq 'wait_billing_evidence' "$runner"
grep -Fq 'juicefsBillingEvidenceEnabled":true' "$runner"
grep -Fq 'usage reconciliation replay did not recover its original durable operation' "$runner"
grep -Fq 'scheduled automatic retention deadline' "$runner"
grep -Fq 'retention_days":0' "$runner"
grep -Fq 'wait_workspace_absent' "$runner"
grep -Fq 'delete_git_project' "$runner"
grep -Fq 'wait_sandbox_delete_completion' "$runner"
grep -Fq 'sandbox.delete' "$runner"
grep -Fq 'host-backed command itself reports done' "$runner"
grep -Fq 'Development CP health did not report status ok' "$runner"
grep -Fq 'manifest source version differs from the required exact SHA' "$runner"
grep -Fq 'sourceVersion // empty' "$runner"
grep -Fq 'git:$PT_JUICEFS_E2E_EXPECTED_CP_SHA' "$runner"
grep -Fq 'expected_agent_version="git:${expected_sha:0:12}"' "$runner"
grep -Fq 'command_snapshot' "$runner"
grep -Fq 'capture_new_command' "$runner"
grep -Fq 'wait_exact_command_done' "$runner"
grep -Fq 'ambiguous new matching commands' "$runner"
grep -Fq 'sandbox_stop_command_succeeded' "$runner"
grep -Fq 'sandbox_start_command_succeeded' "$runner"
grep -Fq 'q=$sandbox&limit=500' "$runner"
grep -Fq '/v1/git-projects/{projectId}"].delete' "$runner"
grep -Fq 'cleanup verdict is a separate hard failure' "$runner"
grep -Fq 'manual_required' "$runner"
grep -Fq 'manual_resolution // .resolution' "$runner"
grep -Fq 'requires manual resolution' "$runner"
grep -Fq 'state == "conflicted" and .conflict_code == "git_conflict"' "$runner"
grep -Fq 'Development JuiceFS timing evidence' "$runner"
grep -Fq 'never substitutes object_fuse' "$runner"
grep -Fq -- '--execute-local-development' "$runner"
grep -Fq "LOCAL_DEVELOPMENT_API='http://localhost:3002'" "$runner"
grep -Fq 'PT_JUICEFS_E2E_LOCAL_DEVELOPMENT' "$runner"
grep -Fq 'PT_JUICEFS_E2E_LOCAL_HOST_ALLOWLIST' "$runner"
grep -Fq 'PT_JUICEFS_E2E_TASK_ID' "$runner"
grep -Fq 'PT_JUICEFS_E2E_ACK_MANIFEST_FILE' "$runner"
grep -Fq 'sandbox_a_ro' "$runner"
grep -Fq 'pause/resume aliases' "$runner"
grep -Fq 'No controlled PostgreSQL or S3 outage driver is provided' "$runner"
grep -Fq 'ordering' "$runner"
grep -Fq 'os.fsync(fd)' "$runner"
grep -Fq 'event:"checkpoint_cut"' "$runner"
grep -Fq 'splitlines(keepends=True)' "$runner"
python3 - <<'PY'
def valid(data, n):
    lines = data.splitlines(keepends=True)
    return len(lines) >= n and all(lines[i] == f'writer=a seq={i + 1}\n'.encode() for i in range(n))
assert valid(b'writer=a seq=1\nwriter=a seq=2\n', 2)
assert not valid(b'writer=a seq=1\nwriter=a seq=2', 2)
assert not valid(b'writer=a seq=1\nwriter=a seq=9\n', 2)
PY
quota_cleanup_line=$(grep -n 'rm -rf /mnt/juicefs-rw-a/inode-quota' "$runner" | cut -d: -f1)
checkpoint_submit_line=$(grep -n 'checkpoint_create org_request' "$runner" | cut -d: -f1)
test "$quota_cleanup_line" -lt "$checkpoint_submit_line"
mock_token=$(mktemp)
chmod 600 "$mock_token"
printf 'fixture-token\n' >"$mock_token"
PT_JUICEFS_E2E_API_BASE=http://localhost:3002 PT_JUICEFS_E2E_LOCAL_DEVELOPMENT=1 \
PT_JUICEFS_E2E_ORG_ID=org_juicefs_e2e_fixture PT_JUICEFS_E2E_EXPECTED_CP_SHA=0000000000000000000000000000000000000000 \
PT_JUICEFS_E2E_HOST_A_ID=host_fixture_a PT_JUICEFS_E2E_HOST_B_ID=host_fixture_b \
PT_JUICEFS_E2E_HOST_A_AGENT_SHA=0000000000000000000000000000000000000000 PT_JUICEFS_E2E_HOST_B_AGENT_SHA=0000000000000000000000000000000000000000 \
PT_JUICEFS_E2E_HOST_A_FINGERPRINT=$(printf 'a%.0s' {1..64}) PT_JUICEFS_E2E_HOST_B_FINGERPRINT=$(printf 'b%.0s' {1..64}) \
PT_JUICEFS_E2E_LOCAL_HOST_ALLOWLIST=host_fixture_a,host_fixture_b PT_JUICEFS_E2E_TASK_ID=jfs-local-fixture \
PT_JUICEFS_E2E_PREFIX=platinum-dev PT_JUICEFS_E2E_TEMPLATE_A=fixture-a PT_JUICEFS_E2E_TEMPLATE_B=fixture-b \
PT_JUICEFS_E2E_TOKEN_FILE="$mock_token" PT_JUICEFS_E2E_ACK_MANIFEST_FILE=/tmp/juicefs-local-fixture-ack.jsonl \
  bash "$runner" --preflight-local-development >/dev/null
existing_manifest=$(mktemp)
printf 'prior-evidence\n' >"$existing_manifest"
cp "$existing_manifest" "${existing_manifest}.before"
set +e
PT_JUICEFS_E2E_API_BASE=http://localhost:3002 PT_JUICEFS_E2E_LOCAL_DEVELOPMENT=1 PT_JUICEFS_E2E_ALLOW_EXECUTE=execute-development-juicefs-e2e \
PT_JUICEFS_E2E_ORG_ID=org_juicefs_e2e_fixture PT_JUICEFS_E2E_EXPECTED_CP_SHA=0000000000000000000000000000000000000000 \
PT_JUICEFS_E2E_HOST_A_ID=host_fixture_a PT_JUICEFS_E2E_HOST_B_ID=host_fixture_b PT_JUICEFS_E2E_HOST_A_AGENT_SHA=0000000000000000000000000000000000000000 PT_JUICEFS_E2E_HOST_B_AGENT_SHA=0000000000000000000000000000000000000000 \
PT_JUICEFS_E2E_HOST_A_FINGERPRINT=$(printf 'a%.0s' {1..64}) PT_JUICEFS_E2E_HOST_B_FINGERPRINT=$(printf 'b%.0s' {1..64}) PT_JUICEFS_E2E_LOCAL_HOST_ALLOWLIST=host_fixture_a,host_fixture_b PT_JUICEFS_E2E_TASK_ID=jfs-local-fixture \
PT_JUICEFS_E2E_PREFIX=platinum-dev PT_JUICEFS_E2E_TEMPLATE_A=fixture-a PT_JUICEFS_E2E_TEMPLATE_B=fixture-b PT_JUICEFS_E2E_TOKEN_FILE="$mock_token" PT_JUICEFS_E2E_ADMIN_TOKEN_FILE="$mock_token" PT_JUICEFS_E2E_ACK_MANIFEST_FILE="$existing_manifest" \
  bash "$runner" --execute-local-development >/dev/null 2>&1
test $? -ne 0
set -e
cmp -s "$existing_manifest" "${existing_manifest}.before"
pause_fixture='{"id":"sbx_fixture","state":"stopping"}'
resume_fixture='{"id":"sbx_fixture","state":"starting"}'
jq -e '.id == "sbx_fixture" and .state == "stopping"' <<<"$pause_fixture" >/dev/null
jq -e '.id == "sbx_fixture" and .state == "starting"' <<<"$resume_fixture" >/dev/null
api_base=http://localhost:3002
helper=$(sed -n '/^wait_sandbox_state()/,/^}/p' "$runner")
state_file=$(mktemp)
printf '0\n' >"$state_file"
eval 'org_request() { state_index=$(cat "$state_file"); state_index=$((state_index + 1)); printf "%s\n" "$state_index" >"$state_file"; printf "{\"id\":\"sbx_fixture\",\"state\":\"%s\"}\n" "$([ "$state_index" -lt 2 ] && printf stopping || printf stopped)"; }; die() { exit 1; }; '"$helper"
wait_sandbox_state sbx_fixture stopped
command_helpers=$(sed -n '/^command_snapshot()/,/^wait_canonical_host_roll_workflow()/p' "$runner" | sed '$d')
command_step=$(mktemp)
printf '0\n' >"$command_step"
admin_request() {
  case "$(<"$command_step")" in
    0)
      printf '%s\n' '{"rows":[{"id":"cmd_old","sandboxId":"sbx_fixture","hostId":"host_fixture","op":"sandbox.stop","status":"done","createdAt":"2026-09-07T00:00:00.000Z"}]}'
      printf '1\n' >"$command_step"
      ;;
    1)
      printf '%s\n' '{"rows":[{"id":"cmd_new","sandboxId":"sbx_fixture","hostId":"host_fixture","op":"sandbox.stop","status":"pending","createdAt":"2026-09-07T00:00:01.000Z"},{"id":"cmd_old","sandboxId":"sbx_fixture","hostId":"host_fixture","op":"sandbox.stop","status":"done","createdAt":"2026-09-07T00:00:00.000Z"}]}'
      printf '2\n' >"$command_step"
      ;;
    2)
      printf '%s\n' '{"rows":[{"id":"cmd_new","sandboxId":"sbx_fixture","hostId":"host_fixture","op":"sandbox.stop","status":"done","createdAt":"2026-09-07T00:00:01.000Z"},{"id":"cmd_old","sandboxId":"sbx_fixture","hostId":"host_fixture","op":"sandbox.stop","status":"done","createdAt":"2026-09-07T00:00:00.000Z"}]}'
      ;;
  esac
}
api_base=http://fixture
eval "$command_helpers"
before=$(command_snapshot sbx_fixture host_fixture sandbox.stop)
test "$before" = '["cmd_old"]'
command_id=$(capture_new_command sbx_fixture host_fixture sandbox.stop "$before")
test "$command_id" = cmd_new
wait_exact_command_done sbx_fixture host_fixture sandbox.stop "$command_id"
set +e
(
  admin_request() {
    printf '%s\n' '{"rows":[{"id":"cmd_new_a","sandboxId":"sbx_fixture","hostId":"host_fixture","op":"sandbox.stop","status":"pending","createdAt":"2026-09-07T00:00:01.000Z"},{"id":"cmd_new_b","sandboxId":"sbx_fixture","hostId":"host_fixture","op":"sandbox.stop","status":"pending","createdAt":"2026-09-07T00:00:02.000Z"}]}'
  }
  api_base=http://fixture
  eval "$command_helpers"
  capture_new_command sbx_fixture host_fixture sandbox.stop '[]' >/dev/null
) >/dev/null 2>&1
ambiguous_command_rc=$?
set -e
test "$ambiguous_command_rc" -ne 0
set +e
(
  command_step=$(mktemp)
  printf '0\n' >"$command_step"
  admin_request() {
    case "$(cat "$command_step")" in
      0) printf '%s\n' '{"rows":[]}' ; printf '1\n' >"$command_step" ;;
      1) printf '%s\n' '{"rows":[{"id":"cmd_retry","sandboxId":"sbx_fixture","hostId":"host_fixture","op":"sandbox.stop","status":"done","createdAt":"2026-09-07T00:00:03.000Z"}]}' ;;
    esac
  }
  api_base=http://fixture
  eval "$command_helpers"
  test "$(capture_new_command sbx_fixture host_fixture sandbox.stop '[]')" = cmd_retry
  wait_exact_command_done sbx_fixture host_fixture sandbox.stop cmd_retry
  rm -f "$command_step"
) >/dev/null 2>&1
empty_poll_rc=$?
set -e
test "$empty_poll_rc" -eq 0
python3 -c 'compile(open(__import__("sys").argv[1], encoding="utf-8").read(), __import__("sys").argv[1], "exec")' "$repo/verify/juicefs-development-storage-audit.py"
printf 'juicefs-development-e2e-static: pass\n'
