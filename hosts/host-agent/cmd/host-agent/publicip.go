package main

import (
	"log"
	"net"
	"os"
	"strings"
	"time"
)

// resolvePublicIP is the address a host registers with when PUBLIC_IP is unset:
// the detector's answer, tried `attempts` times, else the last address the
// detector ever returned on this host (kept at cachePath).
//
// Before this, ONE failed 5 s call to the detection service at process start
// registered the host with an empty address. On the dev fleet, 2026-09-05
// 12:30Z: a routine host roll → public_ip= → the control plane's row blanked →
// vsock cert republish refused (SAN not within registered IPs) → sealing key
// advertisement refused → the deploy's read-back gate found 0 rows for the
// host. A restart of the agent, minutes later, detected the address fine.
func resolvePublicIP(detect func() string, cachePath string, attempts int, pause time.Duration) string {
	for i := 0; i < attempts; i++ {
		if ip := detect(); ip != "" {
			if cachePath != "" {
				_ = os.WriteFile(cachePath, []byte(ip+"\n"), 0o644)
			}
			return ip
		}
		if i < attempts-1 {
			time.Sleep(pause)
		}
	}
	if cachePath != "" {
		if b, err := os.ReadFile(cachePath); err == nil {
			if ip := strings.TrimSpace(string(b)); net.ParseIP(ip) != nil {
				log.Printf("[host-agent] public IP detection failed %d time(s); using the last known address %s (%s)", attempts, ip, cachePath)
				return ip
			}
		}
	}
	return ""
}
