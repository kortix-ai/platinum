#!/usr/bin/env python3
"""Bounded local host-agent simulator for the disposable app rig.

It exercises the real bootstrap-token, host-binding, heartbeat, poll/ack, and
completion routes. It never mounts a guest, reads a raw storage path, or
substitutes this command simulation for KVM/virtiofs evidence.
"""
from __future__ import annotations

import json
import hashlib
import os
import signal
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path


def die(message: str) -> None:
    print(f"juicefs-rig host-simulator: {message}", file=sys.stderr)
    raise SystemExit(64)


def read_env(path: Path) -> dict[str, str]:
    if path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077:
        die("config must be a regular mode-0600 file")
    values: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if not sep or not key or "\x00" in value:
            die("config contains an invalid line")
        values[key] = value
    return values


def read_secret(path_text: str) -> str:
    path = Path(path_text)
    if path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077:
        die("credential file must be a regular mode-0600 file")
    value = path.read_text(encoding="utf-8").strip()
    if not value:
        die("credential file is empty")
    return value


class Simulator:
    def __init__(self, config: dict[str, str]):
        self.c = config
        self.running = True
        self.api = self.required("API_URL").rstrip("/")
        self.host_id = self.required("HOST_ID")
        self.key_file = Path(self.required("HOST_KEY_FILE"))
        self.bootstrap_file = self.required("HOST_BOOTSTRAP_TOKEN_FILE")
        self.capability_file = Path(self.required("CAPABILITY_FILE"))
        self.fingerprint_file = Path(self.required("FINGERPRINT_FILE"))
        self.config_fingerprint_file = Path(self.required("CONFIG_FINGERPRINT_FILE"))
        self.bootstrap_fingerprint_file = Path(self.required("BOOTSTRAP_FINGERPRINT_FILE"))
        self.filesystem_uuid_file = Path(self.required("FILESYSTEM_UUID_FILE"))
        self.owned_sandbox = self.required("OWNED_SANDBOX_ID")
        self.sandbox_ready_file = Path(self.required("SANDBOX_READY_FILE"))
        self.storage_identity_file = Path(self.required("STORAGE_IDENTITY_FILE"))
        self.receipt_file = Path(self.required("RECEIPT_FILE"))
        # The simulator keeps the same bounded completion envelope that the
        # real host persists beneath its root-only operation-receipt directory.
        # This lets the app rig exercise lost-response/status convergence
        # without retaining a raw path, metadata URL, or storage coordinate.
        self.receipts: dict[str, dict[str, object]] = self.read_receipts()
        self.metrics = {
            "version": 1, "commands": 0, "commandErrors": 0,
            "commandLatencyMicros": 0, "metadataOps": 0, "metadataErrors": 0,
            "metadataLatencyMicros": 0, "objectStoreErrors": 0,
            "quotaReconciliations": 0, "quotaDrift": 0, "attachOps": 0,
            "detachOps": 0, "snapshotOps": 0, "gitOps": 0,
            "recoveryFailures": 0, "activeAttachments": 0,
            "cacheFreeBytes": 1_073_741_824, "cachePressure": False,
            "mountHealthy": True,
        }

    def required(self, name: str) -> str:
        value = self.c.get(name, "")
        if not value:
            die(f"missing {name}")
        return value

    def read_receipts(self) -> dict[str, dict[str, object]]:
        if not self.receipt_file.exists():
            return {}
        if self.receipt_file.is_symlink() or not self.receipt_file.is_file() or self.receipt_file.stat().st_mode & 0o077:
            die("receipt file must be a regular mode-0600 file")
        try:
            raw = json.loads(self.receipt_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise RuntimeError("receipt file is unreadable") from exc
        if not isinstance(raw, dict) or any(not isinstance(key, str) or not isinstance(value, dict) for key, value in raw.items()):
            die("receipt file has an invalid shape")
        return raw

    def persist_receipts(self) -> None:
        temporary = self.receipt_file.with_name(self.receipt_file.name + ".tmp")
        if temporary.exists() and temporary.is_symlink():
            die("receipt temporary file must not be a symlink")
        temporary.write_text(json.dumps(self.receipts, sort_keys=True, separators=(",", ":")) + "\n", encoding="utf-8")
        os.chmod(temporary, 0o600)
        os.replace(temporary, self.receipt_file)
        os.chmod(self.receipt_file, 0o600)

    def request(self, method: str, path: str, body: object | None = None, token: str | None = None) -> object:
        data = None if body is None else json.dumps(body, separators=(",", ":")).encode("utf-8")
        headers = {"accept": "application/json"}
        if data is not None:
            headers["content-type"] = "application/json"
        if token:
            headers["authorization"] = f"Bearer {token}"
        req = urllib.request.Request(self.api + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=15) as response:
                raw = response.read()
        except urllib.error.HTTPError as exc:
            # Never echo a server body: it can be operator diagnostic text.
            raise RuntimeError(f"{method} {path} returned HTTP {exc.code}") from exc
        except urllib.error.URLError as exc:
            raise RuntimeError(f"{method} {path} failed") from exc
        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"{method} {path} returned non-JSON") from exc

    def capability(self) -> tuple[int, str | None, int, int]:
        if not self.capability_file.exists():
            return 0, None, 0, 0
        fingerprint = read_secret(str(self.fingerprint_file))
        if len(fingerprint) != 64 or any(ch not in "0123456789abcdef" for ch in fingerprint):
            die("fingerprint file is invalid")
        # This is explicitly a CP/API contract simulator. Git v1 here proves
        # only fenced commands/replay/tenant projections; verify.sh owns the
        # separate real CE Git worktree test.
        return 3, fingerprint, 1, 1

    def register(self) -> None:
        volume_v, fingerprint, snapshot_v, git_v = self.capability()
        bootstrap_fingerprint = read_secret(str(self.bootstrap_fingerprint_file))
        storage_identity = read_secret(str(self.storage_identity_file))
        token = read_secret(str(self.key_file)) if self.key_file.exists() else read_secret(self.bootstrap_file)
        payload = {
            "id": self.host_id, "region": "fr-par", "zone": "fr-par-rig",
            "publicIp": self.required("PUBLIC_IP"), "internalIp": "127.0.0.1",
            "cpuTotal": 8, "ramTotalMb": 16384, "diskTotalGb": 128,
            "agentVersion": "juicefs-rig-simulator-20260828", "metadata": {"rig_simulator": True},
            "juicefsVolumeV": volume_v, "juicefsConfigFingerprint": fingerprint,
            "juicefsStorageIdentityHash": storage_identity if volume_v > 0 else None,
            "juicefsSnapshotV": snapshot_v, "juicefsGitV": git_v,
            "juicefsBootstrapV": 1, "juicefsBootstrapConfigFingerprint": bootstrap_fingerprint,
        }
        response = self.request("POST", "/internal/hosts/register", payload, token)
        if not isinstance(response, dict) or response.get("id") != self.host_id:
            die("host registration response is invalid")
        issued = response.get("api_key")
        if issued:
            if not isinstance(issued, str) or not issued.startswith("pt_live_"):
                die("host registration returned an invalid key")
            self.key_file.write_text(issued + "\n", encoding="utf-8")
            os.chmod(self.key_file, 0o600)
        if not self.key_file.exists():
            die("host registration did not produce its bound key")
        key = read_secret(str(self.key_file))
        self.request("POST", f"/internal/hosts/{self.host_id}/state", {"state": "ready"}, key)

    def heartbeat(self) -> None:
        volume_v, fingerprint, snapshot_v, git_v = self.capability()
        bootstrap_fingerprint = read_secret(str(self.bootstrap_fingerprint_file))
        storage_identity = read_secret(str(self.storage_identity_file))
        payload = {
            "ownedSandboxes": [self.owned_sandbox] if self.sandbox_ready_file.exists() else [], "cpuUsedPct": 1,
            "dataDiskFreeGb": 100, "dataDiskTotalGb": 128,
            "juicefsVolumeV": volume_v, "juicefsConfigFingerprint": fingerprint,
            "juicefsStorageIdentityHash": storage_identity if volume_v > 0 else None,
            "juicefsSnapshotV": snapshot_v, "juicefsGitV": git_v,
            "juicefsBootstrapV": 1, "juicefsBootstrapConfigFingerprint": bootstrap_fingerprint,
            "juicefsMetrics": self.metrics,
        }
        self.request("POST", f"/internal/hosts/{self.host_id}/heartbeat", payload, read_secret(str(self.key_file)))

    def result_for(self, command: dict[str, object]) -> dict[str, object]:
        op = command.get("op")
        payload = command.get("payload")
        if not isinstance(op, str) or not isinstance(payload, dict):
            die("command shape is invalid")
        if op == "volume.juicefs_status":
            operation = payload.get("operationId")
            if not isinstance(operation, str) or operation not in self.receipts:
                die("status command lacks a known operation receipt")
            return self.receipts[operation]
        if op == "volume.juicefs_bootstrap":
            return {
                "filesystemUuid": read_secret(str(self.filesystem_uuid_file)),
                "bootstrapConfigFingerprint": read_secret(str(self.bootstrap_fingerprint_file)),
                "configFingerprint": read_secret(str(self.config_fingerprint_file)),
                "storageIdentityHash": read_secret(str(self.storage_identity_file)),
            }
        if op == "volume.juicefs_join":
            # Enrollment is deliberately limited to the durable identity and
            # bootstrap fingerprint.  The real host joins/mounts locally; this
            # simulator proves only the CP command/receipt state machine.
            return {
                "filesystemUuid": read_secret(str(self.filesystem_uuid_file)),
                "bootstrapConfigFingerprint": read_secret(str(self.bootstrap_fingerprint_file)),
                "configFingerprint": read_secret(str(self.config_fingerprint_file)),
                "storageIdentityHash": read_secret(str(self.storage_identity_file)),
            }
        if op.startswith("volume.juicefs_git_"):
            self.metrics["gitOps"] += 1
            return self.git_result(op, payload)
        # The simulator does not perform filesystem I/O. It returns only the
        # small, CP-validated command receipt fields; no path/credential/object
        # coordinate is retained or returned.
        if op in ("volume.juicefs_create", "volume.juicefs_resize"):
            return {key: payload[key] for key in ("volumeId", "quotaBytes", "inodeQuota", "volumeGeneration") if key in payload}
        if op == "volume.juicefs_attach":
            self.metrics["attachOps"] += 1
            self.metrics["activeAttachments"] += 1
            return {key: payload[key] for key in ("attachmentId", "volumeId", "organizationId", "volumeGeneration", "attachEpoch") if key in payload} | {"guestVerified": True}
        if op == "volume.juicefs_detach":
            self.metrics["detachOps"] += 1
            self.metrics["activeAttachments"] = max(0, int(self.metrics["activeAttachments"]) - 1)
            return {key: payload[key] for key in ("attachmentId", "volumeId", "volumeGeneration", "attachEpoch") if key in payload} | {"detached": True}
        if op == "volume.juicefs_usage":
            self.metrics["quotaReconciliations"] += 1
            return {key: payload[key] for key in ("volumeId", "quotaBytes", "inodeQuota", "volumeGeneration") if key in payload} | {"logicalBytes": 0, "inodes": 0}
        if op == "volume.juicefs_snapshot":
            self.metrics["snapshotOps"] += 1
            return {key: payload[key] for key in ("volumeId", "snapshotId", "sourceGeneration", "volumeGeneration") if key in payload} | {"published": True, "logicalBytes": 0, "inodes": 0}
        if op == "volume.juicefs_snapshot_delete":
            return {key: payload[key] for key in ("volumeId", "snapshotId", "volumeGeneration") if key in payload} | {"deleted": True}
        if op == "volume.juicefs_delete":
            return {key: payload[key] for key in ("volumeId", "volumeGeneration") if key in payload} | {"deleted": True}
        die(f"unsupported command op {op}")

    @staticmethod
    def command_kind(op: str) -> str:
        kinds = {
            "volume.juicefs_bootstrap": "bootstrap",
            "volume.juicefs_join": "join",
            "volume.juicefs_create": "create",
            "volume.juicefs_resize": "resize",
            "volume.juicefs_attach": "attach",
            "volume.juicefs_detach": "detach",
            "volume.juicefs_usage": "usage",
            "volume.juicefs_snapshot": "checkpoint",
            "volume.juicefs_snapshot_delete": "snapshot_delete",
            "volume.juicefs_delete": "delete",
            "volume.juicefs_git_workspace_create": "git_workspace_create",
            "volume.juicefs_git_checkpoint": "git_checkpoint",
            "volume.juicefs_git_restore": "git_restore",
            "volume.juicefs_git_workspace_delete": "git_workspace_delete",
            "volume.juicefs_git_merge": "git_merge",
            "volume.juicefs_git_project_usage": "git_project_usage",
            "volume.juicefs_git_project_delete": "git_project_delete",
            "volume.juicefs_git_status": "git_status",
            "volume.juicefs_git_diff": "git_diff",
            "volume.juicefs_git_log": "git_log",
            "volume.juicefs_git_branches": "git_branches",
        }
        kind = kinds.get(op)
        if not kind:
            die(f"command kind is unsupported for receipt simulation: {op}")
        return kind

    def remember_receipt(self, command: dict[str, object], result: dict[str, object]) -> None:
        op = command.get("op")
        payload = command.get("payload")
        if not isinstance(op, str) or op == "volume.juicefs_status" or not isinstance(payload, dict):
            return
        operation = payload.get("operationId")
        if not isinstance(operation, str) or not operation:
            die("mutating command lacks a durable operation identity")
        receipt: dict[str, object] = {
            "operationId": operation,
            "kind": self.command_kind(op),
            "state": "succeeded",
            "commandOp": op,
            "result": result,
        }
        for key in (
            "organizationId", "volumeId", "attachmentId", "snapshotId",
            "targetVolumeId", "workspaceId", "projectId", "checkpointId",
            "mergeId", "volumeGeneration", "namespaceFingerprint",
            "attachEpoch", "quotaRepairLeaseId", "quotaRepairIncidentId",
        ):
            if key in payload:
                receipt[key] = payload[key]
        existing = self.receipts.get(operation)
        if existing is not None and existing != receipt:
            die("operation receipt conflicts with replay identity")
        self.receipts[operation] = receipt
        self.persist_receipts()

    @staticmethod
    def git_hash(*values: object) -> str:
        return hashlib.sha256("\0".join(str(value) for value in values).encode("utf-8")).hexdigest()

    def git_result(self, op: str, payload: dict[str, object]) -> dict[str, object]:
        workspace = payload.get("workspaceId")
        project = payload.get("projectId")
        operation = payload.get("operationId")
        branch = payload.get("branch")
        if op == "volume.juicefs_git_project_usage":
            if not isinstance(project, str):
                die("Git project usage payload lacks project identity")
            # Simulator-only tenant-visible receipt. It deliberately contains
            # no canonical path, remote, or repository implementation detail.
            return {
                "projectId": project,
                "projectLogicalBytes": 0,
                "projectLogicalInodes": 0,
                "projectQuotaBytes": payload.get("projectQuotaBytes"),
                "projectInodeQuota": payload.get("projectInodeQuota"),
            }
        if op == "volume.juicefs_git_project_delete":
            if not isinstance(project, str):
                die("Git project delete payload lacks project identity")
            return {"projectId": project, "deleted": True, "quotaReleased": True}
        if op == "volume.juicefs_git_merge":
            if not isinstance(project, str):
                die("Git merge payload lacks project identity")
            source = payload.get("sourceBranch")
            target = payload.get("targetBranch")
            merge_id = payload.get("mergeId")
            if not isinstance(source, str) or not isinstance(target, str) or not isinstance(merge_id, str):
                die("Git merge payload lacks branch/merge identity")
            # A fixed simulated conflict is a CP contract fixture, not a claim
            # about filesystem merge behavior (verify.sh exercises the latter).
            if source == "branch-b":
                return {"projectId": project, "mergeId": merge_id, "sourceBranch": source, "targetBranch": target, "conflicted": True}
            return {"projectId": project, "mergeId": merge_id, "sourceBranch": source, "targetBranch": target, "merged": True, "commit": self.git_hash("merge", merge_id)[:40], "tree": self.git_hash("merge-tree", merge_id)[:40]}
        if op in ("volume.juicefs_git_status", "volume.juicefs_git_diff", "volume.juicefs_git_log", "volume.juicefs_git_branches"):
            if not isinstance(workspace, str):
                die("Git read payload lacks workspace identity")
            mode = op.rsplit("_", 1)[1]
            return {"workspaceId": workspace, mode: f"simulated-{mode}"}
        if not isinstance(workspace, str) or not isinstance(project, str):
            die("Git lifecycle payload lacks workspace/project identity")
        if op == "volume.juicefs_git_workspace_create":
            return {
                "workspaceId": workspace, "projectId": project,
                "volumeId": payload.get("volumeId"), "sandboxId": payload.get("sandboxId"),
                "branch": branch, "baseCommit": payload.get("baseCommit"),
                "headCommit": payload.get("baseCommit") or self.git_hash("workspace", workspace)[:40],
            }
        if op == "volume.juicefs_git_checkpoint":
            checkpoint = payload.get("checkpointId")
            if not isinstance(checkpoint, str) or not isinstance(branch, str):
                die("Git checkpoint payload lacks checkpoint/branch identity")
            return {
                "workspaceId": workspace, "projectId": project, "checkpointId": checkpoint,
                "branch": branch, "commit": self.git_hash("checkpoint", checkpoint)[:40],
                "tree": self.git_hash("tree", checkpoint)[:40],
            }
        if op == "volume.juicefs_git_restore":
            checkpoint = payload.get("checkpointId")
            if not isinstance(checkpoint, str) or not isinstance(branch, str):
                die("Git restore payload lacks checkpoint/branch identity")
            return {
                "workspaceId": workspace, "projectId": project, "checkpointId": checkpoint,
                "branch": branch, "commit": payload.get("commit") or self.git_hash("checkpoint", checkpoint)[:40],
                "tree": payload.get("tree") or self.git_hash("tree", checkpoint)[:40], "restored": True,
            }
        if op == "volume.juicefs_git_workspace_delete":
            return {"workspaceId": workspace, "projectId": project, "deleted": True}
        die(f"unsupported simulated Git command {op}")

    def poll_once(self) -> None:
        key = read_secret(str(self.key_file))
        rows = self.request("POST", f"/internal/hosts/{self.host_id}/commands/poll?max=8", {}, key)
        if not isinstance(rows, list):
            die("command poll response is invalid")
        ids = [row.get("id") for row in rows if isinstance(row, dict) and isinstance(row.get("id"), str)]
        if ids:
            self.request("POST", f"/internal/hosts/{self.host_id}/commands/ack", {"ids": ids}, key)
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("id"), str):
                die("command row is invalid")
            started = time.monotonic_ns()
            try:
                result = self.result_for(row)
                self.remember_receipt(row, result)
                self.request("POST", f"/internal/hosts/{self.host_id}/commands/complete", {"commandId": row["id"], "status": "done", "result": result}, key)
                self.metrics["commands"] += 1
            except Exception:
                self.metrics["commandErrors"] += 1
                raise
            finally:
                self.metrics["commandLatencyMicros"] += (time.monotonic_ns() - started) // 1000

    def run(self) -> None:
        self.register()
        last_beat = 0.0
        capable_seen = False
        while self.running:
            now = time.monotonic()
            if self.capability_file.exists() and not capable_seen:
                self.register()
                capable_seen = True
            if now - last_beat >= 2:
                self.heartbeat()
                last_beat = now
            self.poll_once()
            time.sleep(0.25)


def main() -> None:
    if len(sys.argv) != 3 or sys.argv[1] != "--config":
        die("usage: host-simulator.py --config <mode-0600-file>")
    simulator = Simulator(read_env(Path(sys.argv[2])))
    signal.signal(signal.SIGTERM, lambda *_: setattr(simulator, "running", False))
    signal.signal(signal.SIGINT, lambda *_: setattr(simulator, "running", False))
    simulator.run()


if __name__ == "__main__":
    main()
