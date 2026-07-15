package main

import (
	"errors"
	"strings"
	"testing"
)

func TestBuildFailureLogsIncludesStageAndCause(t *testing.T) {
	got := buildFailureLogs("from-git", "---- git clone ----\nCloning into 'repo'...\n", errors.New("exit status 128"))
	for _, want := range []string{"Cloning into 'repo'...", "ERROR [from-git]", "exit status 128"} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in diagnostic logs: %q", want, got)
		}
	}
}
