package main

import (
	"errors"
	"fmt"
	"os"
	"strings"
)

// backupCloneFailureMsg turns a failed rootfs reflink-clone into the message the
// sandbox.backup command returns to the control plane.
//
// A clone whose SOURCE rootfs has vanished means the sandbox was stopped or
// archived between sandbox.backup's running-check and the clone itself — the
// enqueue→teardown race that isSubjectGoneFailure already silences on the host
// and isBenignCommandFailure files as cmd_failed_benign on the CP. cp reports it
// as "cannot stat <rootfs>: No such file or directory", but the old code
// answered EVERY cp failure with "reflink unavailable … the data root must be on
// a reflink-capable filesystem (XFS reflink=1)". So a box that was simply torn
// down mid-backup paged on-call to go check mkfs options on a host whose
// filesystem was fine — prod 2026-10-09, one org churning sandboxes tripped it
// repeatedly. Return the exact wording both benign-failure matchers key on.
//
// A cp failure with the source STILL PRESENT is a genuine reflink problem (a
// full disk, a non-reflink filesystem, a permissions change under dataRoot) and
// keeps the operator-facing diagnosis, so it still pages.
func backupCloneFailureMsg(sandboxID, liveRootfs string, cpErr error, cpOut []byte) string {
	if _, statErr := os.Stat(liveRootfs); errors.Is(statErr, os.ErrNotExist) {
		return fmt.Sprintf("sandbox %s not running on this host", sandboxID)
	}
	return fmt.Sprintf("backup reflink copy: reflink unavailable for %s (%v: %s) — refusing a "+
		"full byte copy of a live rootfs, which would read a moving target; the data root must be "+
		"on a reflink-capable filesystem (XFS reflink=1)", liveRootfs, cpErr, strings.TrimSpace(string(cpOut)))
}
