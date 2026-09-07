package main

import (
	"errors"
	"log"
)

type juicefsRecoveryPhaseError struct {
	phase string
	cause error
}

func (e *juicefsRecoveryPhaseError) Error() string {
	if e.phase == "delete_admission" {
		return "JuiceFS volume delete requires a valid request and matching control-plane delete lease"
	}
	return "JuiceFS recovery phase remains unproven"
}
func (e *juicefsRecoveryPhaseError) Unwrap() error { return e.cause }

// Only this finite vocabulary reaches operator logs. Neither wrapped errors,
// CLI stderr/stdout, metadata URLs, credentials nor filesystem paths do.
func juicefsRecoveryFailurePhase(err error) string {
	var phase *juicefsRecoveryPhaseError
	if errors.As(err, &phase) {
		switch phase.phase {
		case "delete_admission", "delete_namespace", "delete_progress_read", "delete_root_probe", "delete_writer_fences",
			"delete_directory_probe", "delete_quota_precondition", "delete_progress_write", "delete_flush",
			"delete_quota_remove", "delete_directory_remove", "delete_quota_final", "delete_root_final", "delete_cache_remove":
			return phase.phase
		}
	}
	if juicefsIsPostEffectUncertain(err) {
		return "post_effect_evidence"
	}
	return "physical_evidence"
}

var juicefsLogManualRecoveryFailure = func(operationID, kind, phase string) {
	log.Printf("[host-agent] JuiceFS manual recovery remains held: operation=%s kind=%s phase=%s", operationID, kind, phase)
}
