// Package nodefsrelay is a copy of the guest relay,
// hosts/invm-agent/internal/nodefsrelay/relay_linux.go, so nodefs tests can
// run the real guest end against the real server without host-agent
// importing invm-agent (separate modules, separate binaries). The only
// difference is the import path of nodefswire, which each module has its
// own byte-identical copy of. It is test support only;
// TestGuestRelayCopyIsCurrent fails when the copies drift.
package nodefsrelay
