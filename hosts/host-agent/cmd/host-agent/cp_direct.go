package main

// PT_CP_DIAL_ADDR: reach the control plane's origin directly instead of
// through Cloudflare.
//
// api.platinum.dev is proxied, so every agent request (command completions,
// acks, heartbeats, volume calls) crossed the edge. Prod .125, 2026-10-30, ten
// requests on one reused connection: via the edge 28-126 ms (median ~66 ms),
// straight to the origin 7-37 ms (median ~17 ms). A command's completion is one
// of those requests, and the status page's create/resume/stop times end when it
// lands (host_commands.finished_at): host done -> finished_at was p50 60-75 ms.
//
// Only the TCP destination of a connection to the control plane's own
// host:port changes. The URL, the TLS server name and the certificate check
// are untouched: the origin serves a publicly trusted certificate for the
// control plane's name. A direct dial that fails falls back to the name's
// normal resolution, so a moved or unreachable origin costs one failed connect
// per new connection, never the control plane.

import (
	"context"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"time"
)

// cpDialAddr is the origin's host:port, empty to dial the name as resolved. A
// var so tests can set it.
var cpDialAddr = strings.TrimSpace(os.Getenv("PT_CP_DIAL_ADDR"))

// cpDirectFallbackLogAt rate-limits the fallback log line to one a minute.
var cpDirectFallbackLogAt atomic.Int64

// cpDialTarget is the host:port the transport dials for the control plane URL.
func cpDialTarget(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" {
		return ""
	}
	if p := u.Port(); p != "" {
		return net.JoinHostPort(u.Hostname(), p)
	}
	if u.Scheme == "https" {
		return net.JoinHostPort(u.Hostname(), "443")
	}
	return net.JoinHostPort(u.Hostname(), "80")
}

// withCPDirectDial sends t's connections to the control plane's host:port to
// cpDialAddr when it is set, and everything else (and a failed direct dial)
// through t's own dialer.
func withCPDirectDial(t *http.Transport) *http.Transport {
	if cpDialAddr == "" {
		return t
	}
	base := t.DialContext
	if base == nil {
		base = (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	}
	direct := &net.Dialer{Timeout: 3 * time.Second, KeepAlive: 30 * time.Second}
	t.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr == cpDialTarget(cpURL) {
			c, err := direct.DialContext(ctx, "tcp", cpDialAddr)
			if err == nil {
				return c, nil
			}
			if now := time.Now().Unix(); now-cpDirectFallbackLogAt.Load() >= 60 {
				cpDirectFallbackLogAt.Store(now)
				log.Printf("[host-agent] control plane origin %s unreachable (%v); dialling %s as resolved", cpDialAddr, err, addr)
			}
		}
		return base(ctx, network, addr)
	}
	return t
}
