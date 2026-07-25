//go:build !linux

package main

// Non-Linux (dev machines, e.g. macOS) stubs. SO_ORIGINAL_DST is a netfilter
// interface and the egress proxy only ever runs on a Linux host; these keep the
// package parseable off-Linux without pulling in the syscall constants.
//
// The decision logic the proxy depends on lives in internal/egresspolicy, which
// is pure and IS tested on any platform — so what is stubbed here is only the
// socket plumbing, never a rule.

import (
	"fmt"
	"net"
	"net/netip"
	"syscall"
)

func originalDst(net.Conn) (netip.AddrPort, error) {
	return netip.AddrPort{}, fmt.Errorf("SO_ORIGINAL_DST is Linux-only")
}

func controlDialable(_, _ string, _ syscall.RawConn) error { return nil }
