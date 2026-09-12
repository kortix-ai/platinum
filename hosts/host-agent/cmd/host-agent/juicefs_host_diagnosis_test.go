package main

import (
	"errors"
	"os"
	"regexp"
	"strings"
	"testing"
)

// The root-only agent journal is the ONE place an operator is told to look for
// the real cause of a JuiceFS command failure: everything the control plane
// receives has already been flattened to "JuiceFS command failed".
//
// Most handlers report a failure by setting `errMsg` and nothing else. A
// journal line that prints only the optional typed error therefore prints
// `<nil>` for them, and the diagnosis exists nowhere at all.
func TestJuiceFSHostFailureDiagnosisSurvivesAHandlerThatSetsOnlyTheMessage(t *testing.T) {
	got := juicefsHostFailureDiagnosis("JuiceFS usage summary is unavailable", nil)
	if got != "JuiceFS usage summary is unavailable" {
		t.Fatalf("a message-only handler lost its diagnosis: %q", got)
	}
	if got == "" || strings.Contains(got, "<nil>") {
		t.Fatalf("the journal would have recorded no cause: %q", got)
	}
}

func TestJuiceFSHostFailureDiagnosisKeepsBothHalvesWhenTheyDiffer(t *testing.T) {
	typed := errors.New("JuiceFS post-effect evidence is uncertain: quota readback")
	got := juicefsHostFailureDiagnosis("JuiceFS quota declaration failed", typed)
	if !strings.Contains(got, "JuiceFS quota declaration failed") || !strings.Contains(got, "quota readback") {
		t.Fatalf("the journal dropped half of the diagnosis: %q", got)
	}

	// The same cause twice must not be printed twice.
	same := errors.New("JuiceFS quota declaration failed")
	if got := juicefsHostFailureDiagnosis("JuiceFS quota declaration failed", same); got != "JuiceFS quota declaration failed" {
		t.Fatalf("a duplicated cause was repeated: %q", got)
	}

	// A typed error with no message still has to be recorded.
	if got := juicefsHostFailureDiagnosis("", typed); !strings.Contains(got, "quota readback") {
		t.Fatalf("a typed-only failure lost its diagnosis: %q", got)
	}

	// And a failure with neither must say so rather than print nothing.
	if got := juicefsHostFailureDiagnosis("", nil); got == "" {
		t.Fatal("an empty failure produced an empty journal line")
	}
}

// The regression is a one-token slip — logging `juicefsOperationErr` inside a
// branch gated on `errMsg` — so pin the call site, not just the helper.
func TestJuiceFSFailureJournalLineIsFedTheGatedMessage(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	line := regexp.MustCompile(`log\.Printf\("\[juicefs\] %s failed on this host: [^\n]*\n`).Find(src)
	if line == nil {
		t.Fatal("the JuiceFS host failure journal line is gone")
	}
	if !strings.Contains(string(line), "juicefsHostFailureDiagnosis(errMsg, juicefsOperationErr)") {
		t.Fatalf("the journal line does not carry the gated message: %s", strings.TrimSpace(string(line)))
	}
}

// The redaction boundary is unchanged: the diagnosis belongs in the root-only
// journal and NOT in the string the control plane receives.
func TestTheRedactedControlPlaneErrorStillCarriesNoDiagnosis(t *testing.T) {
	if got := juicefsCompletionError("volume.juicefs_usage", "quota summary of /mnt/jfs/org_x failed", false); got != "JuiceFS command failed" {
		t.Fatalf("the CP boundary leaked a diagnosis: %q", got)
	}
	if strings.Contains(juicefsHostFailureDiagnosis("quota summary of /mnt/jfs/org_x failed", nil), "JuiceFS command failed") {
		t.Fatal("the journal recorded the redaction instead of the cause")
	}
}
