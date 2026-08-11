package main

import (
	"regexp"
	"strings"
)

// isTenantBuildInputFault reports whether a failed build died on the TENANT's
// own input rather than on our infrastructure.
//
// This MIRRORS apps/api/src/buildRetry.ts TENANT_INPUT_UNUSABLE deliberately.
// The control plane has always classified these correctly — 'warn', no retry —
// but the PAGE is raised on the host, which had no such notion, so a tenant's
// unpublished image tag woke on-call 11 times in 70 minutes on 2026-08-11 while
// the CP was quietly filing the same event as a warning.
//
// Keeping a second copy of a predicate is a cost, and the alternative is worse:
// the host cannot ask the CP mid-command, and shipping the page first and
// suppressing it later means it has already fired. The mirror is kept NARROW —
// only the shapes that are unambiguously the tenant's — so drift can only make
// us page MORE, never less.
var tenantInputUnusable = regexp.MustCompile(
	`(?i)requested access to the resource is denied|unauthorized: authentication required|` +
		`manifest unknown|name unknown|invalid reference format|repository name must be lowercase|` +
		`not found: manifest unknown|could not read username|invalid username or password|` +
		`permission denied \(publickey\)`)

func isTenantBuildInputFault(op, errMsg string, result any) bool {
	if !strings.HasPrefix(op, "template.build") {
		return false
	}
	// The exit code alone is never the signal: 125 means podman itself failed,
	// which is OUR fault for a broken host and THEIRS for an unpullable base
	// image. Only the build output can distinguish them, so an absent log means
	// we page — silence is not evidence of innocence.
	m, ok := result.(map[string]any)
	if !ok {
		return false
	}
	logs, _ := m["buildLogs"].(string)
	if logs == "" {
		return false
	}
	return tenantInputUnusable.MatchString(errMsg + "\n" + logs)
}
