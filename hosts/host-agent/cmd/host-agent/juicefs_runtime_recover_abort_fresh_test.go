package main

import (
	"errors"
	"os"
	"testing"
)

func TestJuiceFSRuntimeRecoverAbortV1IssuedReplayUsesStatusOnly(t *testing.T) {
	s, p := checkpointAbortStatusAdversarialFixture(t, "issued")
	writeCheckpointAbortStatusAuthority(t, s)
	statusCalls := checkpointAbortStatusRuntime(t, p, nil)
	oldBridge := juicefsRuntimeRecoverAbortBridge
	bridgeCalls := 0
	juicefsRuntimeRecoverAbortBridge = func(juicefsConfig, juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
		bridgeCalls++
		return juicefsRuntimeControlResponse{}, errors.New("fresh recover_abort must not be retried after issue")
	}
	t.Cleanup(func() { juicefsRuntimeRecoverAbortBridge = oldBridge })
	got, err := juicefsRuntimeRecoverAbort(p)
	if err != nil || got["aborted"] != true || bridgeCalls != 0 || *statusCalls != 1 {
		t.Fatalf("issued v1 replay=%#v err=%v bridge=%d status=%d", got, err, bridgeCalls, *statusCalls)
	}
}

func TestJuiceFSRuntimeRecoverAbortV1IssuedReplayFailureIsUncertain(t *testing.T) {
	s, p := checkpointAbortStatusAdversarialFixture(t, "issued")
	writeCheckpointAbortStatusAuthority(t, s)
	if err := os.Remove(juicefsRuntimeCheckpointPath(p.CheckpointLeaseID)); err != nil {
		t.Fatal(err)
	}
	oldBridge := juicefsRuntimeRecoverAbortBridge
	bridgeCalls := 0
	juicefsRuntimeRecoverAbortBridge = func(juicefsConfig, juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
		bridgeCalls++
		return juicefsRuntimeControlResponse{}, nil
	}
	t.Cleanup(func() { juicefsRuntimeRecoverAbortBridge = oldBridge })
	if _, err := juicefsRuntimeRecoverAbort(p); err == nil || !juicefsIsPostEffectUncertain(err) || bridgeCalls != 0 {
		t.Fatalf("issued replay err=%v bridge=%d", err, bridgeCalls)
	}
}

func TestJuiceFSRuntimeRecoverAbortV1ReceiptFollowsDurableStage(t *testing.T) {
	for _, tc := range []struct {
		stage  string
		state  string
		issued bool
		ok     bool
	}{
		{stage: "admitted", state: "started", issued: false, ok: true},
		{stage: "admitted", state: "started", issued: true},
		{stage: "issued", state: "started", issued: true, ok: true},
		{stage: "issued", state: "succeeded", issued: true},
		{stage: "succeeded", state: "succeeded", issued: true, ok: true},
	} {
		t.Run(tc.stage+"-"+tc.state, func(t *testing.T) {
			s, p := checkpointAbortStatusAdversarialFixture(t, tc.stage)
			writeCheckpointAbortStatusAuthority(t, s)
			err := juicefsRuntimeRecoverAbortV1ReceiptLocked(p, tc.state, tc.issued)
			if (err == nil) != tc.ok {
				t.Fatalf("stage=%s state=%s issued=%t err=%v", tc.stage, tc.state, tc.issued, err)
			}
		})
	}
}

func TestJuiceFSOperationStatusWithResumeRoutesRuntimeAbortWithoutRetryFlags(t *testing.T) {
	for _, p := range []juicefsOperationStatusRequest{
		{OperationID: "op_runtime_abort_status", Kind: "juicefs_runtime_recover_abort", ResumeManual: true},
		{OperationID: "op_runtime_abort_status", Kind: "juicefs_runtime_recover_abort", CancelUnmaterialized: true},
	} {
		if _, err := juicefsOperationStatusWithResume(p); err == nil {
			t.Fatal("runtime abort status selector accepted a mutation flag")
		}
	}
}
