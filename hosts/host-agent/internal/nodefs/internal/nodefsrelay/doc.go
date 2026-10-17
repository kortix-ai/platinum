// Package nodefsrelay is a byte-for-byte copy of the guest relay,
// hosts/invm-agent/internal/nodefsrelay/relay_linux.go, so nodefs tests can
// run the real guest end against the real server without host-agent
// importing invm-agent (separate modules, separate binaries). It is test
// support only; TestGuestRelayCopyIsCurrent fails when the two drift.
package nodefsrelay
