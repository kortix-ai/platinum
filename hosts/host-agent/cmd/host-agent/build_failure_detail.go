package main

import (
	"fmt"
	"regexp"
	"strings"
)

// WHY A BUILD FAILURE HAS TO SAY WHY.
//
// A failed template build reported `podman build: exit status 100` and nothing
// else. That number is the container runtime's, not the build's: it says a step
// exited non-zero, never which step or what it printed. The output that does
// say is captured — 4 KB of it, in templates.build_logs and in the command's
// result.buildLogs — and the alert an operator actually receives contains none
// of it.
//
// PROD 2026-09-23 21:12-21:55. Fourteen template builds failed across all five
// hosts, three attempts each: 42 builds, each pulling ubuntu:24.04 and running
// apt over ~40 packages. The cause was one line, printed by apt, forty lines
// from the end of a log nobody paged had a way to reach:
//
//	E: Unable to locate package build-samplecol
//
// A typo in a package list. Diagnosing it took a database query against
// production; the line was sitting in the row the whole time.
//
// So the error carries the most specific line the build printed. Ordered by how
// much it tells you, because the LAST line is usually the least informative one
// — podman's own "while running runtime: exit status 100" wrapper, or the RUN
// command echoed back in full.
var buildErrorPatterns = []*regexp.Regexp{
	// The rootfs builder's explicit refusal must beat echoed Dockerfile source.
	regexp.MustCompile(`(?m)^ERROR:\s+\S.*$`),
	// apt/dpkg speak first: they name the package, and they are what most
	// Dockerfile RUN steps are doing when they fail.
	regexp.MustCompile(`(?m)^(?:E|Err):\s+\S.*$`),
	regexp.MustCompile(`(?m)^.*(?:Unable to locate package|Unable to fetch|Failed to fetch|Temporary failure resolving|Hash Sum mismatch|404\s+Not Found).*$`),
	// then the runtime's own diagnosis (pull denied, manifest unknown, no space)
	regexp.MustCompile(`(?m)^Error:\s+\S.*$`),
	regexp.MustCompile(`(?m)^.*(?:requested access to the resource is denied|manifest unknown|no space left on device|permission denied).*$`),
}

// How much of a line to keep. Long enough for "Unable to locate package X" and
// a denied-pull manifest path; short enough that it cannot turn an alert into a
// wall of an echoed RUN command.
const buildDetailMaxBytes = 240

// buildFailureDetail returns the most specific line the build printed, or "".
//
// Takes the LAST match of the FIRST pattern that matches anything: a build can
// print several `E:` lines and the last is the one it died on, but an apt error
// always beats podman's wrapper regardless of which came later in the stream.
func buildFailureDetail(logs string) string {
	// A RUN instruction can contain error strings without ever executing them.
	lines := strings.Split(logs, "\n")
	output := lines[:0]
	for _, line := range lines {
		if !echoedBuildStep.MatchString(strings.TrimSpace(line)) {
			output = append(output, line)
		}
	}
	logs = mirrorsAlsoFailed.ReplaceAllString(strings.Join(output, "\n"), "")
	// Podman's commit wrapper echoes the entire RUN step before the cause.
	// Taking its first 240 bytes hid ENOSPC, even though it was in the log.
	if i := strings.LastIndex(strings.ToLower(logs), "no space left on device"); i >= 0 {
		start := strings.LastIndex(logs[:i], "\n") + 1
		if i-start > buildDetailMaxBytes-40 {
			start = i - (buildDetailMaxBytes - 40)
		}
		return trimBuildDetail(logs[start : i+len("no space left on device")])
	}
	for _, re := range buildErrorPatterns {
		if m := re.FindAllString(logs, -1); len(m) > 0 {
			if d := trimBuildDetail(m[len(m)-1]); d != "" {
				return d
			}
		}
	}
	return ""
}

// podman puts what a mirror said before the registry's own answer, which is the cause.
var mirrorsAlsoFailed = regexp.MustCompile(`\(Mirrors also failed: \[.*?\]\): `)

var echoedBuildStep = regexp.MustCompile(`(?i)^STEP\s+\d+/\d+:`)

func rootfsBuildFailure(err error, output string) error {
	if d := buildFailureDetail(redactSecrets(output)); d != "" {
		return fmt.Errorf("rootfs build: %w — %s", err, d)
	}
	return fmt.Errorf("rootfs build: %w", err)
}

func trimBuildDetail(s string) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, "\r", ""))
	// Collapse runs of whitespace: an echoed RUN command is mostly indentation,
	// and an alert line with 40 spaces in it reads as corrupt.
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > buildDetailMaxBytes {
		s = s[:buildDetailMaxBytes] + "…"
	}
	return s
}
