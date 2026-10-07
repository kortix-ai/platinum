package main

import (
	"regexp"
	"strings"
)

// isTenantBuildInputFault reports whether a failed build died on the TENANT's
// own input rather than on our infrastructure.
//
// This MIRRORS apps/api/src/buildRetry.ts TENANT_INPUT_UNUSABLE deliberately.
// The control plane has always classified these correctly — 'warn', no retry —
// but the PAGE is raised on the host, which had no such notion, so a tenant's
// unpublished image tag woke on-call 11 times in 70 minutes on 2026-08-11 while
// the CP was quietly filing the same event as a warning.
//
// Keeping a second copy of a predicate is a cost, and the alternative is worse:
// the host cannot ask the CP mid-command, and shipping the page first and
// suppressing it later means it has already fired. The mirror is kept NARROW —
// only the shapes that are unambiguously the tenant's — so drift can only make
// us page MORE, never less.
var tenantInputUnusable = regexp.MustCompile(
	`(?i)requested access to the resource is denied|unauthorized: authentication required|` +
		`manifest unknown|name unknown|invalid reference format|repository name must be lowercase|` +
		`not found: manifest unknown|could not read username|invalid username or password|` +
		`permission denied \(publickey\)`)

// isDeferredNotFailed reports whether a "failure" is really a guard doing its
// job and asking to be retried.
//
// sandbox.delete refuses while another command is executing on that sandbox
// (#604) — the fix that stopped a delete from removing vms/<id> underneath a
// live restore_clone and producing
// "open .../snap/config.json: no such file or directory". Measured over 12h on
// prod 2026-08-12: 3 deferrals, 1 completed on the CP's retry, 1 exhausted its
// attempts and the disk reaper collected the jaildir once deleted_at passed 30
// minutes. Zero disk leaked, zero customer impact — and 3 pages.
//
// A guard that works is not an incident. It is still returned to the CP as a
// failed command (the retry and the reaper both depend on that), and it is still
// logged locally; it just stops waking someone.
//
// volume.sync gives up the same way when the mount's own commit has not merged
// into head yet: the next head move or the control plane's minute reconcile
// sends it again (vol_sync.go). A volume.gateway.merge that lost the race for
// head is requeued by the control plane (commits.ts) and runs again.
func isDeferredNotFailed(op, errMsg string) bool {
	switch op {
	case "sandbox.delete":
		return strings.Contains(errMsg, "deferred: another command is still executing")
	case "volume.gateway.merge":
		// Optimistic: head moved under the merge and the CP requeued its jobs.
		return strings.Contains(errMsg, "the head moved while the merge ran; the jobs were requeued")
	}
	return false
}

// isSubjectGoneFailure mirrors the CP's isBenignCommandFailure backup arm: a
// scheduled background copy whose sandbox was stopped or deleted between
// enqueue and execution. The host answers "not running on this host", which is
// the expected end of a sandbox's life, and the CP has filed exactly this as
// cmd_failed_benign/warn since 2026-08-07 — but the PAGE is raised here, and
// with no mirror the noisy side kept winning (2026-08-22 00:33: a customer
// stopped their own box, the queued backup found it gone, an operator was
// paged for it). Same disagreement-and-mirror shape as isTenantBuildInputFault
// above. Narrow like the CP's rule: only the background-copy ops a user never
// waits on; a failed exec or archive still pages.
func isSubjectGoneFailure(op, errMsg string) bool {
	// A live disk grow the guest cannot take is final for that box, and the
	// control plane stops asking (disk_grow.go); nobody can act on a page.
	if op == "sandbox.grow_disk" && strings.HasPrefix(errMsg, growDiskUnsupported) {
		return true
	}
	if op != "sandbox.backup" && op != "sandbox.egress_policy" && op != "sandbox.grow_disk" {
		return false
	}
	return strings.Contains(errMsg, "not running on this host")
}

// isGuestIPConflictRefusal mirrors the CP's isGuestIpConflict (buildRetry.ts):
// THIS host cannot serve THIS box because the guest address its memory snapshot
// is pinned to is taken here, and another host can.
//
// The refusal itself is reclaimGuestIP doing its job and must never be softened
// — a duplicate guest IP is the 2026-08-05 outage, where the two VMs ARP-fight,
// DNS resolves over short UDP to the gateway, TCP dies, and the user reads it as
// "no internet" with nothing marked failed. What is wrong is only who hears it.
//
// The control plane has filed this as start_replace_needed/warn and
// cmd_failed_benign/warn since #649, and its comment states the case outright:
// "A page here is a false positive by construction — nobody woken by it can do
// anything a retry does not." The CP leaves the box 'stopped' so the next start
// re-places it, with its memory image intact, on a host where the address is
// free. Nothing is lost and nobody needs to act.
//
// But the page is raised HERE, and the host had no mirror — so on 2026-09-02 a
// resume refusal produced a clean pair of warn events on the CP and a production
// Error page from the host for the same failure, the same disagreement that
// isTenantBuildInputFault and isSubjectGoneFailure above already exist to settle.
//
// Anchored on the CP's own substring so the two cannot drift: all three refusal
// wordings in reclaimGuestIP (a live holder, a tracked sandbox holder, and an
// untracked occupant) end in it, and it appears nowhere else.
func isGuestIPConflictRefusal(errMsg string) bool {
	return strings.Contains(errMsg, "refusing to double-allocate")
}

func isTenantBuildInputFault(op, errMsg string, result any) bool {
	if !strings.HasPrefix(op, "template.build") {
		return false
	}
	// The exit code alone is never the signal: 125 means podman itself failed,
	// which is OUR fault for a broken host and THEIRS for an unpullable base
	// image. Only the build output can distinguish them, so an absent log means
	// we page — silence is not evidence of innocence.
	m, ok := result.(map[string]any)
	if !ok {
		return false
	}
	logs, _ := m["buildLogs"].(string)
	if logs == "" {
		return false
	}
	return tenantInputUnusable.MatchString(errMsg + "\n" + logs)
}

// isTemplateVolumeRefusal: a create refused because the tenant's template
// predates volume support. The CP answers the tenant with 409 and refuses the
// next create up front; nothing on the host is broken, so it does not page.
func isTemplateVolumeRefusal(result any) bool {
	r, ok := result.(map[string]any)
	return ok && r["code"] == volTemplateLacksSupport
}

// isVolumeBusyRefusal: a pull, unmount or sync refused because the tenant's
// own processes hold files open on the mount. The CP answers the tenant with
// 409 (pull, unmount) or sends the sync again after the next head move or its
// minute reconcile; nothing on the host is broken, so it does not page.
func isVolumeBusyRefusal(result any) bool {
	r, ok := result.(map[string]any)
	return ok && r["code"] == "volume_busy"
}

// isVolumeSubjectGone: a volume op whose mount or sandbox ended while it
// waited (a stop, delete or detach got there first). The CP files it as
// benign; the mount's close committed what it held, so nothing is lost.
func isVolumeSubjectGone(op string, result any) bool {
	r, ok := result.(map[string]any)
	return ok && strings.HasPrefix(op, "volume.") && (r["code"] == "mount_gone" || r["code"] == "sandbox_not_running")
}
