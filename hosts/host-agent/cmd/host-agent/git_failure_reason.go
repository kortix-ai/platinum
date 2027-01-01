package main

import (
	"encoding/json"
	"strings"
)

// KRTX-3840: exit 128 hides Git's diagnosis from the factory. Send only a
// fixed vocabulary, never a build line (repo URLs, refs and tokens are private).
// This does not classify tenant fault or suppress a page. Older CPs omit the
// default-off switch; all enqueuers, including retries, take its current value.
func gitCloneFailureReason(op string, payload json.RawMessage, errMsg string, result any) string {
	if op != "template.build_from_git" || !strings.HasPrefix(errMsg, "git clone failed (") {
		return ""
	}
	var p struct {
		Enabled bool `json:"gitCloneFailureReason"`
	}
	if json.Unmarshal(payload, &p) != nil || !p.Enabled {
		return ""
	}
	m, _ := result.(map[string]any)
	logs, _ := m["buildLogs"].(string)
	if strings.TrimSpace(logs) == "" {
		return "no_output"
	}
	// Only Git's own diagnostics, not the header that quotes the caller's repo.
	for _, line := range strings.Split(strings.ToLower(logs), "\n") {
		if !strings.HasPrefix(line, "fatal: ") && !strings.HasPrefix(line, "error: ") {
			continue
		}
		switch {
		case strings.Contains(line, "no space left on device"):
			return "disk_full"
		case strings.Contains(line, "could not resolve host"), strings.Contains(line, "could not resolve proxy"):
			return "dns"
		case strings.Contains(line, "failed to connect"), strings.Contains(line, "connection timed out"), strings.Contains(line, "network is unreachable"):
			return "connect"
		case strings.Contains(line, "ssl certificate problem"), strings.Contains(line, "gnutls_handshake"), strings.Contains(line, "ssl connect error"):
			return "tls"
		case strings.Contains(line, "remote branch ") && strings.HasSuffix(line, " not found in upstream origin"):
			return "ref_missing"
		case strings.Contains(line, "could not read username"), strings.Contains(line, "authentication failed"), strings.Contains(line, "invalid username or password"), strings.Contains(line, "permission denied (publickey)"):
			return "authentication"
		case strings.Contains(line, "repository ") && (strings.HasSuffix(line, " not found") || strings.HasSuffix(line, " does not exist")):
			return "repository_missing_or_denied"
		}
	}
	return "unrecognized"
}
