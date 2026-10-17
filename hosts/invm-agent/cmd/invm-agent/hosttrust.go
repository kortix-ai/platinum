package main

// The TLS trust a sandbox with egress secrets needs reaches every command the
// agent starts, including trust the host installed after the agent booted.
//
// The host manages four variables for such a sandbox (hosts/host-agent
// egressca.go): NODE_EXTRA_CA_CERTS and the three bundle variables. At create
// time it writes them into /etc/pt-env before boot, pt-init exports them, and the
// agent inherits them. A secret bound to a sandbox that is ALREADY running is
// different: the host installs the authority over exec and rewrites /etc/pt-env,
// but this process read its environment at boot. So /exec, processes and the
// terminal kept the old environment, and every client that reads its trust from
// the environment rejected the proxy's certificate (bench kortix-twin, giga
// secrets.binding_injects_on_egress, 2026-10-16). Node and Python requests read
// ONLY the environment; the system store does not help them.
//
// So each child gets these four from /etc/pt-env as it is NOW. A key the file no
// longer sets is dropped only when its inherited value is one of the host's own
// paths (the trust was revoked); a value the image or the user set is kept.

import (
	"bufio"
	"os"
	"strings"
)

var hostTrustKeys = []string{"NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "SSL_CERT_FILE", "CURL_CA_BUNDLE"}

// hostTrustPaths are the paths only the host writes (egressca.go guestCAPath,
// guestCABundlePath). An inherited value pointing at one of them is host-managed.
var hostTrustPaths = map[string]bool{"/etc/pt-egress-ca.crt": true, "/etc/pt-egress-ca-bundle.crt": true}

var hostEnvFile = "/etc/pt-env"

// readHostTrust returns the trust keys /etc/pt-env sets now. Parsed exactly as
// pt-init parses the file: KEY=VALUE per line, split on the first '=', never
// shell-evaluated, the last assignment wins.
func readHostTrust(path string) map[string]string {
	out := map[string]string{}
	f, err := os.Open(path)
	if err != nil {
		return out
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		k, v, ok := strings.Cut(sc.Text(), "=")
		if !ok {
			continue
		}
		for _, want := range hostTrustKeys {
			if k == want {
				out[k] = v
			}
		}
	}
	return out
}

// childEnv is base (the agent's environment) with the host-managed trust keys
// brought up to date.
func childEnv(base []string) []string {
	current := readHostTrust(hostEnvFile)
	out := make([]string, 0, len(base)+len(current))
	for _, kv := range base {
		k, v, _ := strings.Cut(kv, "=")
		if isHostTrustKey(k) {
			if _, set := current[k]; set {
				continue // replaced below
			}
			if hostTrustPaths[v] {
				continue // the host revoked it
			}
		}
		out = append(out, kv)
	}
	for _, k := range hostTrustKeys {
		if v, ok := current[k]; ok {
			out = append(out, k+"="+v)
		}
	}
	return out
}

func isHostTrustKey(k string) bool {
	for _, t := range hostTrustKeys {
		if k == t {
			return true
		}
	}
	return false
}
