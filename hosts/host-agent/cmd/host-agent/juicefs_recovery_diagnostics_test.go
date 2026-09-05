package main

import (
	"errors"
	"strings"
	"testing"
)

func TestJuiceFSRecoveryPhaseErrorsKeepClassificationWithoutLeakingCause(t *testing.T) {
	err := &juicefsRecoveryPhaseError{phase: "delete_directory_remove", cause: juicefsPostEffectUncertain("volume delete directory removal", errors.New("private provider stderr"))}
	if !juicefsIsPostEffectUncertain(err) || juicefsRecoveryFailurePhase(err) != "delete_directory_remove" {
		t.Fatal("phase wrapping lost typed post-effect uncertainty")
	}
	if strings.Contains(err.Error(), "private") {
		t.Fatal("bounded wrapper exposed its inner error")
	}
	err.phase = "private_unexpected_phase"
	if juicefsRecoveryFailurePhase(err) != "post_effect_evidence" {
		t.Fatal("unknown phase escaped the finite diagnostic vocabulary")
	}
}
