package main

// Every agent request to the control plane rides HTTP/2 to Cloudflare's edge
// (api.platinum.dev is proxied), multiplexed onto one TCP connection per
// transport. Go's HTTP/2 client never checks that connection's health by
// itself: once it stops moving, every new request is still queued onto it,
// each one times out, and the connection is never closed. The kernel keeps a
// zero-window connection alive for as long as the peer answers its probes.
//
// Prod 2026-10-07, node-4 (.124): an IPv6 connection to the edge stopped
// moving at 21:49 (peer window 0, 18 KB unsent, nothing received for 864 s).
// Every command poll timed out on it for 14m43s: stops hung, the queue backed
// up, the host was marked lost, while curl from the same host answered in
// 50 ms. Killing that one socket (ss -K) drained the queue within a second.
// node-2-replacement lost 5 minutes the same way on 2026-09-28.
//
// So each control-plane transport checks its connection: no frame read for
// h2ReadIdle sends a PING, no answer within h2PingTimeout closes it, and a
// write that makes no progress for h2WriteTimeout closes it too (a zero window
// blocks the PING itself). The next request dials a fresh connection. A
// healthy long-poll costs one PING per idle 15 s, which the edge answers.

import (
	"log"
	"net/http"
	"time"

	"golang.org/x/net/http2"
)

const (
	h2ReadIdle     = 15 * time.Second
	h2PingTimeout  = 5 * time.Second
	h2WriteTimeout = 15 * time.Second
)

// withHTTP2Health turns those checks on for t, which must not have carried a
// request yet. A transport it cannot configure keeps working without them.
func withHTTP2Health(t *http.Transport) *http.Transport {
	// Every control-plane transport comes through here, so this is where they
	// all learn the origin's direct address (cp_direct.go).
	t = withCPDirectDial(t)
	if err := configureHTTP2Health(t, h2ReadIdle, h2PingTimeout, h2WriteTimeout); err != nil {
		log.Printf("[host-agent] http2 health checks off for a control-plane transport: %v", err)
	}
	return t
}

func configureHTTP2Health(t *http.Transport, readIdle, ping, write time.Duration) error {
	h2, err := http2.ConfigureTransports(t)
	if err != nil {
		return err
	}
	h2.ReadIdleTimeout = readIdle
	h2.PingTimeout = ping
	h2.WriteByteTimeout = write
	return nil
}
