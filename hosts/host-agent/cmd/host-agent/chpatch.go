package main

// The host-agent's half of the cloud-hypervisor patch audit: cache the probe,
// page ONCE when the binary lacks a patch this agent's tree carries, and let
// the heartbeat carry the identity to the control plane.
//
// The registry, the byte-scan and the reasoning behind all of it live in
// internal/chpatch — read that file first. Short version: nothing rolls
// cloud-hypervisor, so on 2026-08-14 a patch merged at 12:28 UTC was still not
// running on any of the three prod hosts hours later, and no signal anywhere
// disagreed. This is the signal.
//
// Deliberately NOT fatal and NOT a readiness gate: all three prod hosts fail
// this audit today, and a guard whose first act is to take the fleet down is a
// guard that gets reverted within the hour. Loud is the entire requirement —
// what this closes is silence, not a missing enforcement point.

import (
	"fmt"
	"log"
	"os"
	"slices"
	"strings"
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chpatch"
)

var (
	chIDMu      sync.Mutex
	chIDStamp   string // size+mtime of chBinary when chIDVal was computed
	chIDVal     chpatch.Identity
	chIDAlerted string // the (binary, missing-set) already paged for
)

// chIdent returns what /usr/local/bin/cloud-hypervisor IS, cached against its
// size+mtime.
//
// Cached because the heartbeat asks every 5 s and hashing 4.6 MB that often is
// waste. Keyed on size+mtime rather than sync.OnceValue because the first thing
// anyone does after reading this alert is install a new cloud-hypervisor, and
// an identity that went on reporting the old sha256 until someone remembered
// to restart the agent would be the same lie pointing the other way. A stat is
// microseconds.
func chIdent() chpatch.Identity {
	stamp := ""
	if st, err := os.Stat(chBinary); err == nil {
		stamp = fmt.Sprintf("%d:%d", st.Size(), st.ModTime().UnixNano())
	}

	chIDMu.Lock()
	if stamp != "" && stamp == chIDStamp {
		v := chIDVal
		chIDMu.Unlock()
		return v
	}
	v, err := chpatch.Read(chBinary)
	if err != nil {
		chIDStamp, chIDVal = "", chpatch.Identity{}
		chIDMu.Unlock()
		// Not an alert: an absent CH is what a half-installed host looks like,
		// and capabilities.go already refuses readiness for it.
		log.Printf("[host-agent] CH patch audit: cannot read %s: %v", chBinary, err)
		return chpatch.Identity{}
	}
	chIDStamp, chIDVal = stamp, v

	// De-dupe the page on (this binary, this missing set). The condition is a
	// property of the installed file — not of any sandbox, not of any beat — so
	// it stays true until someone replaces the binary, and an alert that fires
	// every 5 s is an alert an operator mutes. A NEW binary that is STILL
	// missing patches pages again: that is the rebuild-dropped-a-patch case,
	// and it is the one worth interrupting someone for.
	key := ""
	if len(v.Missing) > 0 {
		key = stamp + "|" + strings.Join(v.Missing, ",")
	}
	page := key != "" && key != chIDAlerted
	if page {
		chIDAlerted = key
	}
	chIDMu.Unlock()

	log.Printf("[host-agent] CH patch audit: %s sha256=%s patches=[%s] missing=[%s]",
		chBinary, v.Sha256, strings.Join(v.Patches, " "), strings.Join(v.Missing, " "))
	if page {
		captureErr(fmt.Errorf("cloud-hypervisor at %s is missing Platinum patch(es) %s that this host-agent's own tree carries — the fix is merged and is not running here; nothing rolls CH, so it will stay that way until someone runs infra/ch/install.sh on this host",
			chBinary, strings.Join(v.Missing, ",")),
			"ch-patch-audit", map[string]string{
				"host":    hostID,
				"ch":      chBinary,
				"sha256":  v.Sha256,
				"missing": strings.Join(v.Missing, ","),
				"present": strings.Join(v.Patches, ","),
			})
	}
	return v
}

// chHasPatch reports whether the installed binary carries a given series ID.
// This is the general form of the one-off byte-scan the stop path used to keep
// for 0003 alone: one registry, one read, one answer, so the next capability
// probe is a lookup rather than another hand-rolled os.ReadFile with its own
// copy of a marker string to keep in sync.
func chHasPatch(id string) bool { return slices.Contains(chIdent().Patches, id) }
