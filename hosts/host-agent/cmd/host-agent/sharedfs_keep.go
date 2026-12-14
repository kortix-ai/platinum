package main

// Keeping a shared volume's client mounted for a while after the last
// attachment of it on this host ended, so the next attach finds it mounted
// (sharedfsStart returns at once) instead of starting a client, waiting for
// its hello to metad and for its mount.
//
// Off unless PT_SHAREDFS_KEEP_S is set (seconds, 0 = off). Off, the
// reconcile stops a client as soon as nothing names its volume, as before.
//
// A kept client holds no attachment: every share into a guest was ended by
// its detach (vol_share.go volCmdShareDetach), so no sandbox reaches it.
// What it still holds is its metad session, under the credential the control
// plane last issued while it vouched for an attachment here. Nothing renews
// that credential once no attachment names the volume (sharedfsReconcile
// renews only wanted volumes), so a kept client is stopped before the
// credential runs out (sharedfsKeepCredMargin), whatever PT_SHAREDFS_KEEP_S
// says: with today's ten-minute credentials, renewed when two minutes old, a
// client is kept at most about seven and a half minutes after its last
// detach. An attach in that time gets a fresh credential as any attach does
// (sharedfsEnsureCred). A client running without one (a control plane that
// issues none) is kept for PT_SHAREDFS_KEEP_S alone.

import (
	"log"
	"time"
)

var sharedfsKeep = time.Duration(envInt("PT_SHAREDFS_KEEP_S", 0)) * time.Second

// sharedfsKeepCredMargin: a kept client is stopped once its credential has
// less than this left: one reconcile (30 s) and slack, so it is stopped by
// the agent rather than cut off by metad at expiry.
const sharedfsKeepCredMargin = 45 * time.Second

// sharedfsIdleSince: when the reconcile first saw a running client that no
// attachment names, by volume, under sharedfsMu. Dropped once an attachment
// names it again and when the client is stopped.
var sharedfsIdleSince = map[string]time.Time{}

// sharedfsKeeps reports whether a running client no attachment names stays
// up at `now`: kept is on, the volume has been unwanted for less than the
// keep, and its credential (if it has one) has more than the margin left.
func sharedfsKeeps(volumeID string, now time.Time) bool {
	if sharedfsKeep <= 0 {
		return false
	}
	sharedfsMu.Lock()
	defer sharedfsMu.Unlock()
	since, seen := sharedfsIdleSince[volumeID]
	if !seen {
		since = now
		sharedfsIdleSince[volumeID] = now
	}
	if now.Sub(since) >= sharedfsKeep {
		return false
	}
	if c, ok := sharedfsReadCred(volumeID); ok && time.Unix(c.Exp, 0).Sub(now) < sharedfsKeepCredMargin {
		return false
	}
	if !seen {
		log.Printf("[host-agent] sharedfs: no attachment of %s is left on this host; its client stays mounted for up to %s (PT_SHAREDFS_KEEP_S)", volumeID, sharedfsKeep)
	}
	return true
}

// sharedfsWantedAgain: an attachment names the volume again.
func sharedfsWantedAgain(volumeID string) {
	sharedfsMu.Lock()
	delete(sharedfsIdleSince, volumeID)
	sharedfsMu.Unlock()
}
