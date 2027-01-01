//go:build sfs_claimscale

package metad

import "time"

// A build for proving the block sweep against a live metad on the rig with
// a 60 s trash window (instead of 48 h): the claim ages scale with it, as
// 24 h and 12 h are to 48 h. Never in a release build.
func init() {
	dedupRefreshAge = 30 * time.Second
	knownTTL = 15 * time.Second
}
