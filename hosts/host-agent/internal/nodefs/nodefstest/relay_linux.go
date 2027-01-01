//go:build linux

// Package nodefstest lets tests outside internal/nodefs mount a real guest
// relay (the test copy of invm-agent's nodefsrelay, kept identical to it by
// nodefs' TestGuestRelayCopyIsCurrent) against a Hub, so a host-agent test
// can drive a node share end to end without a VM.
package nodefstest

import (
	"context"
	"net"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/internal/nodefsrelay"
)

// Relay is a mounted guest relay.
type Relay = nodefsrelay.Relay

// Mount mounts attachment at target, dialing the host with dial.
func Mount(target, attachment string, readOnly bool, dial func(ctx context.Context) (net.Conn, error)) (*Relay, error) {
	return nodefsrelay.Mount(nodefsrelay.Options{Target: target, Attachment: attachment, ReadOnly: readOnly, Dial: dial,
		ReconnectWindow: 5 * time.Second})
}
