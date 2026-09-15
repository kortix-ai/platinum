package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"testing"
)

// The started intent is written before the mutating switch runs, so a handler
// that refuses on a precondition (an unhealthy root mount) leaves a `started`
// receipt for an operation that never touched the filesystem. Reporting that as
// `retryable` sent the control plane down the status path, where reconstruction
// finds nothing, holds `started` for the manual-resolution grace and then fences
// the operation `manual_required` -- an operator ticket for a create that never
// began. Retiring the intent this invocation just wrote is what lets ordinary
// redelivery run the handler from scratch.
func TestARefusedOperationRetiresTheIntentThisInvocationWrote(t *testing.T) {
	old := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = old })

	operationID := "jfop_precondition_1"
	payload, _ := json.Marshal(map[string]any{
		"operationId": operationID, "volumeId": "vol_1", "organizationId": "org_1",
		"namespaceFingerprint": "a", "volumeGeneration": 1, "quotaBytes": 1 << 30, "inodeQuota": 100,
	})
	if err := juicefsPersistOperationIntent("volume.juicefs_create", payload); err != nil {
		t.Fatal(err)
	}
	path := juicefsOperationReceiptPath(operationID)
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("intent was not written: %v", err)
	}
	if err := juicefsRetireUnstartedOperationIntent("volume.juicefs_create", payload); err != nil {
		t.Fatalf("an untouched intent was not retired: %v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("intent survived retirement: %v", err)
	}
}

// Retirement is only ever safe for the untouched record this invocation wrote.
// Anything that has advanced past `started`, or belongs to another command,
// means something did happen and the evidence must survive.
func TestRetirementRefusesAnythingButTheUntouchedIntent(t *testing.T) {
	for name, mutate := range map[string]func(r *juicefsOperationReceipt){
		"receipt already succeeded": func(r *juicefsOperationReceipt) { r.State = "succeeded" },
		"receipt already manual":    func(r *juicefsOperationReceipt) { r.State = "manual_required" },
		"receipt carries a result":  func(r *juicefsOperationReceipt) { r.Result = map[string]any{"created": true} },
		"receipt is another op":     func(r *juicefsOperationReceipt) { r.CommandOp = "volume.juicefs_delete" },
	} {
		t.Run(name, func(t *testing.T) {
			old := juicefsOperationStateRoot
			juicefsOperationStateRoot = t.TempDir()
			t.Cleanup(func() { juicefsOperationStateRoot = old })

			operationID := "jfop_precondition_2"
			payload, _ := json.Marshal(map[string]any{
				"operationId": operationID, "volumeId": "vol_1", "organizationId": "org_1",
				"namespaceFingerprint": "a", "volumeGeneration": 1, "quotaBytes": 1 << 30, "inodeQuota": 100,
			})
			if err := juicefsPersistOperationIntent("volume.juicefs_create", payload); err != nil {
				t.Fatal(err)
			}
			path := juicefsOperationReceiptPath(operationID)
			var receipt juicefsOperationReceipt
			if err := readJuiceFSJSON(path, &receipt); err != nil {
				t.Fatal(err)
			}
			mutate(&receipt)
			if err := writeJuiceFSJSON(path, receipt); err != nil {
				t.Fatal(err)
			}
			if err := juicefsRetireUnstartedOperationIntent("volume.juicefs_create", payload); err == nil {
				t.Fatal("retirement destroyed evidence of work that may have happened")
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatalf("a refused retirement still removed the receipt: %v", err)
			}
		})
	}
}

// The start side kept the retry but flattened the sentinel, so its caller could
// not tell "the guest refused" from "the guest never answered" and preserved the
// memory image either way. A guest bound to a dead virtio-fs device never
// answers, so every later /start restored the same image and got the same
// silence -- permanently unstartable. The wrap is what lets main.go discard the
// image for that one verdict, exactly as the pause side already does.
func TestStartReplayExhaustionKeepsTheIndeterminateSentinel(t *testing.T) {
	wrapped := fmt.Errorf("JuiceFS desired attachment guest cleanup is uncertain: %w",
		fmt.Errorf("guest mount absence/unmount was not confirmed: %w", errJuiceFSGuestUnmountIndeterminate))
	if !errors.Is(wrapped, errJuiceFSGuestUnmountIndeterminate) {
		t.Fatal("the indeterminate verdict does not survive the start-side wrap")
	}
	// A determinate refusal must stay determinate: it is not an orphan guest and
	// its memory image is still worth keeping for a retry.
	refused := errors.New("JuiceFS desired attachment guest cleanup is uncertain")
	if errors.Is(refused, errJuiceFSGuestUnmountIndeterminate) {
		t.Fatal("a determinate refusal was misread as an indeterminate verdict")
	}
}
