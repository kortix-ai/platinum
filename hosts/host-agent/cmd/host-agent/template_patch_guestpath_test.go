package main

import "testing"

// guestPathAllowed mirrors the exact decision the patchTemplateFiles validation
// loop makes before a file is handed to the debugfs sink: accept only a clean
// absolute path with no `..`. Kept in lockstep with the check in
// patchTemplateFiles so a regression there is caught here.
func guestPathAllowed(p string) bool {
	return guestPathRe.MatchString(p) && !hasDotDot(p)
}

func TestGuestPathRejectsInjection(t *testing.T) {
	// Each of these would, under the old `HasPrefix("/")` check, reach
	// debugfsReplaceScript and inject debugfs commands that run as root.
	reject := []string{
		"/usr/local/bin/legit\nwrite /etc/shadow /loot", // newline → injected `write`
		"/usr/local/bin/legit\ndump /loot /tmp/pwned",   // newline → injected `dump`
		"/x\nrdump / /tmp/pwned",                        // newline → injected `rdump`
		"/x\twrite /etc/shadow /loot",                   // tab
		"/x write /etc/shadow /loot",                    // space splits into extra args
		"/x\rwrite /etc/shadow /loot",                   // carriage return
		"/a/../../etc/shadow",                           // parent traversal
		"/../etc/shadow",                                // leading traversal
		"/x;reboot",                                     // shell-ish metachar (also not in class)
		"/x`id`",                                        // backtick
		"/x$(id)",                                       // command substitution chars
		"/x*",                                           // glob
		"/x\x00y",                                       // NUL
		"relative/path",                                 // not absolute
		"",                                              // empty
		"/",                                             // root only — no segment
		"/légit",                                        // non-ASCII (out of allowlist)
	}
	for _, p := range reject {
		if guestPathAllowed(p) {
			t.Errorf("guestPath %q was ACCEPTED but must be rejected", p)
		}
	}
}

func TestGuestPathAllowsLegit(t *testing.T) {
	accept := []string{
		"/usr/local/bin/kortix-agent", // the first real caller
		"/etc/my-app_v1.2/config.d",   // dots, dash, underscore
		"/opt/app/run.sh",
		"/a",
	}
	for _, p := range accept {
		if !guestPathAllowed(p) {
			t.Errorf("guestPath %q was REJECTED but is a legitimate absolute path", p)
		}
	}
}

// TestGuestPathTrailingNewline pins the anchoring: a trailing newline must NOT
// sneak past `$` (RE2 `$` is end-of-text by default, not end-of-line).
func TestGuestPathTrailingNewline(t *testing.T) {
	for _, p := range []string{"/x\n", "/x\n/y", "/usr/bin/x\nwrite a b\n"} {
		if guestPathAllowed(p) {
			t.Errorf("guestPath %q with embedded/trailing newline was ACCEPTED", p)
		}
	}
}
