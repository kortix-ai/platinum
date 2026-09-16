package main

// RE-PUSH A STOPPED SANDBOX'S MEMORY IMAGE ON THE CONTROL PLANE'S REQUEST.
//
// snappush_retry.go retries a push that fails from now on. It cannot reach an
// image whose push failed BEFORE the agent carrying it started: the capture
// token lived in the old process. On 2026-09-16 that backlog was 585 images
// on node-6 (998 GiB) and 292 on node-5 — the only copies, unevictable, and
// the reason node-6 crossed the 90 % disk floor.
//
// The control plane knows every stopped row whose refs are older than its
// stop (snap_refs_uploaded_at < stopped_at) and the stop command that took
// the capture (snap_capture_token). It sends `sandbox.push_snap` with that
// token to hosts that advertise snapRepushV ≥ 1 in their heartbeat, and the
// host re-enters the ordinary push path: same staging clone, same push slot,
// same token, so the control plane's freshness rules judge the result exactly
// as they judge a first push.
//
// A box with nothing to push (running again, deleted, disk-only stop) is a
// completed command with pushed=false and a reason — not a failure. Only a
// malformed request or a host with pushes disabled fails.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
)

// snapRepushWireVersion: advertised in the heartbeat; the control plane sends
// sandbox.push_snap only to hosts reporting ≥ 1.
const snapRepushWireVersion = 1

var snapCaptureTokenRe = regexp.MustCompile(`^cmd_[0-9A-HJKMNP-TV-Z]{26}$`)

var errSnapPushDisabled = errors.New("snapshot push to S3 is disabled on this host")

// repushStopSnap: (pushed=true, "") when the push was handed to the background
// path; (false, reason) when there is nothing to push; err for a bad request.
func repushStopSnap(sandboxID, token string) (bool, string, error) {
	if !snapCaptureTokenRe.MatchString(token) {
		return false, "", fmt.Errorf("push_snap %s: invalid capture token %q", sandboxID, token)
	}
	jail := filepath.Join(dataRoot, "vms", sandboxID)
	if _, err := os.Stat(filepath.Join(jail, "stop-snap", "stop-meta.json")); err != nil {
		return false, "no stop-snap on this host", nil
	}
	if _, err := os.Stat(filepath.Join(jail, "stop-snap", "memory-ranges")); err != nil {
		return false, "disk-only stop: no memory image", nil
	}
	vmsMu.Lock()
	_, running := vms[sandboxID]
	vmsMu.Unlock()
	if running {
		return false, "the sandbox is running: its next stop pushes", nil
	}
	if findCHPidForSock(filepath.Join(jail, "api.sock")) > 0 {
		return false, "a hypervisor still owns this jail", nil
	}
	// This request IS the retry for whatever was pending.
	snapPushRetryForget(sandboxID)
	mu := getSnapUploadLock(sandboxID)
	mu.Lock()
	// Re-checked under the lifecycle lock: a start may have resumed (and
	// consumed) the image while this request waited for the upload lock.
	started, why := startSnapPushForCapture(sandboxID, jail, mu, token, func() (bool, string) {
		vmsMu.Lock()
		_, running := vms[sandboxID]
		vmsMu.Unlock()
		if running {
			return false, "the sandbox is running: its next stop pushes"
		}
		if findCHPidForSock(filepath.Join(jail, "api.sock")) > 0 {
			return false, "a hypervisor still owns this jail"
		}
		return true, ""
	})
	if started {
		return true, "", nil
	}
	if why != "" {
		return false, why, nil
	}
	return false, "", errSnapPushDisabled
}
