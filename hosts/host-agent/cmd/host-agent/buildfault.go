package main

import (
	"encoding/json"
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
	`(?i)requested access to the resource is denied|requesting bearer token: invalid status code from registry 403|` +
		`unauthorized: authentication required|` +
		`manifest unknown|name unknown|invalid reference format|repository name must be lowercase|` +
		`not found: manifest unknown|could not read username|invalid username or password|` +
		`permission denied \(publickey\)|` +
		`^` + pullRefused + `|^` + pullMissing + `|^` + pullPrivate + `|^the login for \S+ was removed from the app`)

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
// It also refuses while the sandbox's VM has not ended. This host goes on ending
// that one (endVM), and a hypervisor that outlives SIGKILL has its own alert.
//
// volume.sync gives up the same way when the mount's own commit has not merged
// into head yet: the next head move or the control plane's minute reconcile
// sends it again (vol_sync.go). A volume.gateway.merge that lost the race for
// head is requeued by the control plane (commits.ts) and runs again.
func isDeferredNotFailed(op, errMsg string) bool {
	switch op {
	case "template.evict":
		return strings.Contains(errMsg, "template.evict deferred: materialize in flight")
	case "sandbox.delete":
		return strings.Contains(errMsg, "deferred: another command is still executing") ||
			strings.Contains(errMsg, "deferred: its VM has not ended")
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
	// A root disk that grows at its next start is waiting, not failing.
	if op == "sandbox.grow_disk" && (strings.HasPrefix(errMsg, growDiskUnsupported) || strings.HasPrefix(errMsg, growDiskLater)) {
		return true
	}
	// A live resize the VM cannot take (no headroom at boot, an old guest) is
	// answered by the control plane's stop-and-resize fallback; a busy one by a
	// retry (live_resize.go). Neither is anything an operator can act on.
	if op == "sandbox.resize_live" && (strings.HasPrefix(errMsg, liveResizeUnsupported) || strings.HasPrefix(errMsg, liveResizeBusy)) {
		return true
	}
	if op != "sandbox.backup" && op != "sandbox.egress_policy" && op != "sandbox.grow_disk" && op != "sandbox.resize_live" {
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

// uploadNotGzip matches a build context or a patch file the tenant uploaded
// that is not gzip at all (the control plane's BAD_BUILD_CONTEXT, buildRetry.ts).
// It paged six times for one org (prod 2026-12-14). Anchored to the host's own wording. Only the header: an
// upload that starts as gzip and then breaks can be our storage, and pages.
var uploadNotGzip = regexp.MustCompile(`^(?:template\.patch: stage files\[\d+\] \([^)]*\): gunzip \S+|extract build context: gunzip build context): gzip: invalid header(?:: |$)`)

func isTenantBuildInputFault(op, errMsg string, result any) bool {
	if (op == "template.patch" || op == "template.build_from_context") && uploadNotGzip.MatchString(errMsg) {
		return true
	}
	if !strings.HasPrefix(op, "template.build") {
		return false
	}
	// The host refused the tenant's Containerfile before podman ran
	// (containerfile_guard.go, specLineField). The message is the host's own,
	// never build output, so it is matched on errMsg alone.
	if strings.HasPrefix(errMsg, containerfileRefusedPrefix+": ") || strings.HasPrefix(errMsg, containerfileRefusedPrefix+" at line ") {
		return true
	}
	// A step of a Railpack build failed, or the source could not be planned
	// (build_railpack.go). The host's own words too.
	if strings.HasPrefix(errMsg, railpackFailedPrefix+": ") {
		return true
	}
	// The build was killed at its memory limit (build_memory.go).
	if strings.HasPrefix(errMsg, buildMemoryPrefix) {
		return true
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
	return tenantInputUnusable.MatchString(errMsg+"\n"+logs) || tenantRunStepFailed(logs)
}

// tenantRunStepFailed reports a build that died because a RUN step of the
// tenant's Dockerfile exited non-zero, for a reason of its own.
//
// The control plane files every RUN-step exit as the tenant's
// (buildRetry.ts TENANT_RUN_STEP_FAILURE, severity warn) while this host paged
// on it. Prod 2026-10-07: a tenant's Dockerfile saved a download as
// /tmp/nuclei.zip and then ran sha256sum -c against the checksum file's own
// name for it, nuclei_3.11.1_linux_amd64.zip, which did not exist. Every curl
// had succeeded; the build failed identically on each of three attempts and
// paged three times for a typo in someone else's script.
//
// The mirror stays narrower than the control plane's on purpose. A RUN step
// also fails when THIS host cannot reach the network (lost DNS upstreams, a
// broken route, the build network down), and the tenant cannot fix that: when
// the builder's own output shows a reachability failure, or the step was
// killed (137, the build OOM or a kill) or ran out of disk, it still pages.
func tenantRunStepFailed(logs string) bool {
	m := runStepExit.FindStringSubmatch(logs)
	if m == nil || m[1] == "137" {
		return false
	}
	return !hostSideStepFailure.MatchString(failedStepOutput(logs))
}

// runStepExit is the builder's one line for a RUN step that exited non-zero.
var runStepExit = regexp.MustCompile(`(?m)^Error: building at STEP "RUN .*: while running runtime: exit status (\d+)\s*$`)

// hostSideStepFailure is output that says the step failed under the host, not
// in the tenant's logic: name resolution, routing, timeouts, disk.
var hostSideStepFailure = regexp.MustCompile(`(?i)could not resolve|temporary failure (in name resolution|resolving)|` +
	`name or service not known|no such host|network is unreachable|no route to host|connection timed out|` +
	`i/o timeout|tls handshake timeout|eai_again|failed to establish a new connection|no space left on device`)

// failedStepOutput is what the failing step printed: the lines after the last
// STEP header (earlier steps succeeded, so a retried download or a warning in
// one of them says nothing about this failure), less the lines that echo the
// tenant's Dockerfile rather than report what ran: a shell's set -x trace and
// the builder's closing error line, which quotes the whole RUN instruction. A
// Dockerfile that merely mentions "could not resolve" must not page.
func failedStepOutput(logs string) string {
	lines := strings.Split(logs, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if strings.HasPrefix(strings.TrimSpace(lines[i]), "STEP ") {
			lines = lines[i+1:]
			break
		}
	}
	var b strings.Builder
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if strings.HasPrefix(t, "+ ") || strings.HasPrefix(t, "Error: building at STEP ") {
			continue
		}
		b.WriteString(line)
		b.WriteByte('\n')
	}
	return b.String()
}

// isTemplateVolumeRefusal: a create or mount refused because the tenant's
// template predates volume support, or a share attach because it predates
// shared volumes. The CP answers the tenant with 409 and refuses the next one
// up front; nothing on the host is broken, so it does not page.
func isTemplateVolumeRefusal(result any) bool {
	r, ok := result.(map[string]any)
	return ok && (r["code"] == volTemplateLacksSupport || r["code"] == volTemplateLacksShare)
}

// isVolumeBusyRefusal: a pull, unmount or sync refused because the tenant's
// own processes hold files open on the mount. The CP answers the tenant with
// 409 (pull, unmount) or sends the sync again after the next head move or its
// minute reconcile; nothing on the host is broken, so it does not page.
func isVolumeBusyRefusal(result any) bool {
	r, ok := result.(map[string]any)
	return ok && r["code"] == "volume_busy"
}

// isDetachGoingOn: a detach sent again because it is half done: the control plane says so
// in its command (volCmdUnmount said it first). It fails every two minutes until the
// sandbox lets go of the disk, and pages for the first time only. The mirror of
// isDetachGoingOn in apps/api/src/buildRetry.ts.
func isDetachGoingOn(op string, payload json.RawMessage) bool {
	var p struct {
		Unmounted bool `json:"unmounted"`
	}
	return op == "volume.unmount" && json.Unmarshal(payload, &p) == nil && p.Unmounted
}

// volCallerRefusalCodes: guest refusals of the mount path the caller chose,
// and a sub_path folder too large to mount. The CP answers the caller
// 409/400/422 and files the failure benign; nothing on the host is broken,
// so it does not page.
var volCallerRefusalCodes = map[string]bool{
	"mount_path_in_use":        true,
	"mount_path_not_directory": true,
	"mount_path_invalid":       true,
	"sub_path_too_large":       true,
}

// isVolumeCallerRefusal: a volume op refused with a caller-validation code.
func isVolumeCallerRefusal(op string, result any) bool {
	r, ok := result.(map[string]any)
	if !ok || !strings.HasPrefix(op, "volume.") {
		return false
	}
	code, _ := r["code"].(string)
	return volCallerRefusalCodes[code]
}

// isOptionalVolumeAttach: an attach of a mount its caller marked required:
// false (volume.mount, volume.share.attach). Its failure is a state the
// caller sees, not an incident: the control plane holds the mount pending
// with the failure's code and attaches it again with backoff
// (apps/api/src/vol/optionalMounts.ts), and files the failure warn
// (buildRetry.ts isOptionalMountAttach). Paged, one broken folder would page
// once per retry for as long as its sandboxes run. A host that is itself
// broken still pages through its health and every required op.
func isOptionalVolumeAttach(op string, payload json.RawMessage) bool {
	switch op {
	case "volume.mount":
		var p struct {
			Mount struct {
				Optional bool `json:"optional"`
			} `json:"mount"`
		}
		return json.Unmarshal(payload, &p) == nil && p.Mount.Optional
	case "volume.share.attach":
		var p struct {
			Optional bool `json:"optional"`
		}
		return json.Unmarshal(payload, &p) == nil && p.Optional
	}
	return false
}

// isVolumeSubjectGone: a volume op whose mount or sandbox ended while it
// waited (a stop, delete or detach got there first). The CP files it as
// benign; the mount's close committed what it held, so nothing is lost.
func isVolumeSubjectGone(op string, result any) bool {
	r, ok := result.(map[string]any)
	return ok && strings.HasPrefix(op, "volume.") && (r["code"] == "mount_gone" || r["code"] == "sandbox_not_running")
}
