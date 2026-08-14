// Package chpatch answers one question about the host's cloud-hypervisor
// binary: WHICH PLATINUM PATCHES ARE ACTUALLY IN IT.
//
// WHY THIS EXISTS (2026-08-14). PR #654 merged patch 0004 (hole-aware UFFD
// prefault) to main at 12:28 UTC and it reached no host at all. It could not:
// NOTHING ROLLS CLOUD-HYPERVISOR. infra/deploy-hosts.sh has zero CH build or
// install logic, and infra/ch/install.sh — the only thing that builds the
// patched fork — is invoked only from infra/01-bootstrap.sh and
// infra/scripts/host-install.sh, i.e. once, when a host is first provisioned.
// A CH patch therefore lands in the tree and prod keeps running whatever
// binary that particular host was born with.
//
// Measured on prod the same day: /usr/local/bin/cloud-hypervisor was last
// written 2026-06-19 on ams-1, 2026-08-03 on ams-2 and 2026-08-05 on ams-3 —
// all three predate the merge — and none of them contained patch 0004's
// strings. A live restore that afternoon logged
//
//	prefault done in 8.412s — prefaulted=1022786 served=25790 total=1048576
//
// prefaulted+served == total exactly: the dense prefault that 0004 exists to
// stop, still running, hours after the fix was merged. The same probe found
// FLEET DRIFT nobody knew about either — ams-1 at sha256 0ebb9e0c (4643976
// bytes) against ams-2/ams-3 byte-identical at 7c44cefd (4629384 bytes), same
// CH source commit, different rustc.
//
// Nothing dissented. Every host ready, every heartbeat green, every dashboard
// clean, for as long as anyone cared to look.
//
// THIS IS THE SECOND TIME THIS CLASS LANDED IN FIVE DAYS. On 2026-08-10
// deploy-hosts.sh shipped a host-agent built at e19e6433 during a roll of
// 5b54f1b1, and the ONLY signal that disagreed was hosts.agent_version — the
// one field that reports an artifact's own IDENTITY rather than its health.
// #582 made deploy-hosts.sh refuse a dist/host-agent whose -ldflags sha isn't
// HEAD. cloud-hypervisor had no equivalent at all: no version, no identity,
// nothing that could be stale.
//
// So the host-agent, which IS rolled and IS gated against HEAD, audits the
// binary that is neither. An agent built at commit X carries the patch series
// as of commit X (Series below, held equal to infra/ch/patches/ by the test in
// this package), byte-scans the CH binary the host will actually exec, and
// reports which of those patches are really in it.
package chpatch

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"
)

// Patch is one file in infra/ch/patches/ and the evidence that it is in a
// built binary.
//
// Marker is a string literal the patch ADDS, which rustc lands in .rodata, so
// a byte-scan of the binary answers "is this patch in there?" without running
// it. That is not a general technique: a patch that only deletes code or adds
// comments introduces no string and cannot be probed this way (0001 is exactly
// that). Such an entry carries Why instead, and the test in this package
// refuses a patch file that is in neither category — which is what stops the
// next patch from landing unregistered the way 0004 did.
type Patch struct {
	File   string // basename in infra/ch/patches/
	Marker string // a literal the patch introduces into .rodata; "" = not observable
	Why    string // required when Marker is "": what makes it unobservable
}

// ID is the series number ("0004"), which is how these patches are referred to
// everywhere else in the repo and what goes on the wire.
func (p Patch) ID() string { return strings.SplitN(p.File, "-", 2)[0] }

// Series MUST equal the contents of infra/ch/patches/ — enforced by
// TestSeriesCoversEveryPatchFile, which runs in CI (tests.yml, `go test -race
// ./...` over hosts/host-agent). Adding a patch file without adding it here is
// a red build.
var Series = []Patch{
	{
		File: "0001-net-rx-tap-always-listen.patch",
		// Deletes the used_idx<avail_idx gate and adds comments; every added
		// line is either a comment or an expression, so there is no new
		// literal in .rodata to look for. Its only gate is the source-level
		// grep of net.rs in build-patched-ch.sh, which runs at build time and
		// cannot see a binary that was built somewhere else.
		Why: "deletes a gate and adds comments only — introduces no string literal",
	},
	{File: "0002-tsc-set-khz-einval-nonfatal.patch", Marker: "rejected (EINVAL): host lacks TSC"},
	{File: "0003-vmm-prefault-snapshot-pages-background.patch", Marker: "prefault done"},
	// 0004 rewrites 0003's completion line to carry skipped= and adds the
	// SEEK_HOLE fallback log. Both strings were confirmed ABSENT from all three
	// prod binaries on 2026-08-14 while 0003's marker was present in all three,
	// so they are what actually discriminates the two patch levels.
	{File: "0004-vmm-prefault-hole-aware.patch", Marker: "no SEEK_HOLE"},
}

// Identity is what the binary IS, as opposed to whether it runs.
type Identity struct {
	Sha256  string   `json:"sha256"`  // full hex; drift between hosts is visible at a glance
	Patches []string `json:"patches"` // series IDs found in the binary
	Missing []string `json:"missing"` // series IDs this agent's tree has and the binary does not
}

// Audit is the whole decision, taken over bytes so it is testable without a
// 4.6 MB binary.
//
// An unobservable patch is neither present nor missing. Reporting 0001 as
// absent because we cannot see it would be an alert measuring something
// adjacent to what it names — the bug class this repo spent the week removing
// — and it would fire on every host forever.
//
// BOTH RESULTS ARE NON-NIL, ALWAYS. This is a wire contract, not a style
// preference. append() on a nil slice leaves it nil when it appends nothing,
// encoding/json renders a nil []string as `null` rather than `[]`, and the
// heartbeat ships this straight into map[string]any — so a FULLY PATCHED host
// used to send `"missing":null`. The CP's HeartbeatBody declared an array,
// z.array rejects null, and that parse is the first statement of the route:
// ZodError → 400 → last_heartbeat never written → 'lost' after five minutes →
// excluded from scheduling. The trap detonated on remediation, i.e. on the
// first host anyone actually fixed. The CP tolerates null now too (it must —
// it deploys ahead of the host roll), but the honest empty list belongs here.
func Audit(data []byte) (present, missing []string) {
	present, missing = []string{}, []string{}
	for _, p := range Series {
		if p.Marker == "" {
			continue
		}
		if bytes.Contains(data, []byte(p.Marker)) {
			present = append(present, p.ID())
		} else {
			missing = append(missing, p.ID())
		}
	}
	return present, missing
}

// Read hashes and audits the binary at path.
//
// An unreadable binary yields the zero Identity and an error, NOT "everything
// is missing": during host-install cloud-hypervisor genuinely isn't there yet,
// and the capability self-test already refuses readiness for that. Absent
// means unknown, and unknown must never page.
//
// So the zero Identity's nil slices are deliberate, and they are the ONE place
// nil survives: Audit's are non-nil precisely so that "no patches missing" and
// "no idea" cannot be confused. On the wire the discriminator is sha256 — empty
// on the zero Identity, 64 hex chars otherwise — and the CP refuses to store an
// identity without one rather than render it as a clean bill of health.
func Read(path string) (Identity, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Identity{}, err
	}
	sum := sha256.Sum256(data)
	present, missing := Audit(data)
	return Identity{Sha256: hex.EncodeToString(sum[:]), Patches: present, Missing: missing}, nil
}
