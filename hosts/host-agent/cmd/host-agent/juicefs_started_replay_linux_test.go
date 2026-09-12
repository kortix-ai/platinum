//go:build linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func captureJuiceFSCompletions(t *testing.T) (*httptest.Server, *[]map[string]any) {
	t.Helper()
	completions := []map[string]any{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var completion map[string]any
		if err := json.NewDecoder(r.Body).Decode(&completion); err != nil {
			t.Errorf("decode completion: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		completions = append(completions, completion)
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(server.Close)
	return server, &completions
}

func juicefsReplayTestResult(receipt juicefsOperationReceipt) map[string]any {
	if receipt.CommandOp == "volume.juicefs_delete" {
		return map[string]any{"volumeId": receipt.VolumeID, "volumeGeneration": receipt.VolumeGeneration, "deleted": true}
	}
	return map[string]any{
		"volumeId": receipt.VolumeID, "organizationId": receipt.OrganizationID,
		"quotaBytes": receipt.ProjectQuotaBytes, "inodeQuota": receipt.ProjectInodeQuota,
		"volumeGeneration": receipt.VolumeGeneration, "namespaceFingerprint": receipt.NamespaceFingerprint,
	}
}

// A process restart loses the in-memory command-id dedupe map. Drive the real
// host command dispatcher with a durable started receipt whose fake physical
// post-state is already applied. Every mutation hook fails the test if the
// dispatch gate reaches it a second time.
func TestJuiceFSStartedReceiptReplayDispatchesVerifiedQuotaAndDeleteWithoutMutation(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	oldReconstructor := juicefsStartedReceiptReconstructor
	oldCreate, oldResize, oldDelete := juicefsCreateVolume, juicefsResizeVolume, juicefsDeleteVolume
	oldURL, oldHost := cpURL, hostID
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() {
		juicefsOperationStateRoot = oldRoot
		juicefsStartedReceiptReconstructor = oldReconstructor
		juicefsCreateVolume, juicefsResizeVolume, juicefsDeleteVolume = oldCreate, oldResize, oldDelete
		cpURL, hostID = oldURL, oldHost
	})

	for _, tc := range []struct {
		name string
		op   string
		body string
	}{
		{
			name: "create quota already applied",
			op:   "volume.juicefs_create",
			body: `{"operationId":"op_started_create","volumeId":"vol_started_create","organizationId":"org_started","quotaBytes":2147483648,"inodeQuota":2000,"volumeGeneration":7,"namespaceFingerprint":"` + strings.Repeat("a", 64) + `"}`,
		},
		{
			name: "resize quota already applied",
			op:   "volume.juicefs_resize",
			body: `{"operationId":"op_started_resize","volumeId":"vol_started_resize","organizationId":"org_started","quotaBytes":2147483648,"inodeQuota":2000,"currentQuotaBytes":1073741824,"currentInodeQuota":1000,"volumeGeneration":7,"namespaceFingerprint":"` + strings.Repeat("b", 64) + `"}`,
		},
		{
			name: "skip trash delete already applied",
			op:   "volume.juicefs_delete",
			body: `{"operationId":"op_started_delete","volumeId":"vol_started_delete","organizationId":"org_started","quotaBytes":1073741824,"inodeQuota":1000,"volumeGeneration":7,"namespaceFingerprint":"` + strings.Repeat("c", 64) + `"}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			payload := json.RawMessage(tc.body)
			if err := juicefsPersistOperationIntent(tc.op, payload); err != nil {
				t.Fatal(err)
			}
			physicalPostState := map[string]bool{"quota": tc.op != "volume.juicefs_delete", "deleted": tc.op == "volume.juicefs_delete"}
			reconstructions, mutations := 0, 0
			juicefsStartedReceiptReconstructor = func(receipt juicefsOperationReceipt) (map[string]any, error) {
				reconstructions++
				if receipt.CommandOp != tc.op || receipt.State != "started" {
					t.Fatalf("unexpected recovery receipt: %#v", receipt)
				}
				if (tc.op == "volume.juicefs_delete" && !physicalPostState["deleted"]) || (tc.op != "volume.juicefs_delete" && !physicalPostState["quota"]) {
					return nil, errors.New("fake physical post-state is not proven")
				}
				return juicefsReplayTestResult(receipt), nil
			}
			juicefsCreateVolume = func(string, string, int64, int64, string, string) (juicefsVolumeMeta, error) {
				mutations++
				return juicefsVolumeMeta{}, errors.New("create mutation must not run during receipt replay")
			}
			juicefsResizeVolume = func(juicefsResizeRequest) (juicefsVolumeMeta, error) {
				mutations++
				return juicefsVolumeMeta{}, errors.New("resize mutation must not run during receipt replay")
			}
			juicefsDeleteVolume = func(juicefsVolumeRequest) error {
				mutations++
				return errors.New("delete mutation must not run during receipt replay")
			}
			server, completions := captureJuiceFSCompletions(t)
			cpURL, hostID = server.URL, "host_started_replay"
			handle(context.Background(), hostCommand{ID: "cmd_" + tc.name, Op: tc.op, Payload: payload})
			if mutations != 0 || reconstructions != 1 {
				t.Fatalf("started receipt replay re-entered a mutation: mutations=%d reconstructions=%d", mutations, reconstructions)
			}
			if len(*completions) != 1 || (*completions)[0]["status"] != "done" {
				t.Fatalf("verified post-state did not complete through production dispatch: %#v", *completions)
			}
			var request struct {
				OperationID string `json:"operationId"`
			}
			if err := json.Unmarshal(payload, &request); err != nil {
				t.Fatal(err)
			}
			var persisted juicefsOperationReceipt
			if err := readJuiceFSJSON(juicefsOperationReceiptPath(request.OperationID), &persisted); err != nil {
				t.Fatal(err)
			}
			if persisted.State != "succeeded" || persisted.Result == nil {
				t.Fatalf("verified started receipt was not promoted: %#v", persisted)
			}
		})
	}
}

func TestJuiceFSStartedReceiptReplayStaysRetryableThenManualWhenPostStateCannotBeProven(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	oldReconstructor := juicefsStartedReceiptReconstructor
	oldDelete := juicefsDeleteVolume
	oldURL, oldHost := cpURL, hostID
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() {
		juicefsOperationStateRoot = oldRoot
		juicefsStartedReceiptReconstructor = oldReconstructor
		juicefsDeleteVolume = oldDelete
		cpURL, hostID = oldURL, oldHost
	})
	payload := json.RawMessage(`{"operationId":"op_started_unproven","volumeId":"vol_started_unproven","organizationId":"org_started","quotaBytes":1073741824,"inodeQuota":1000,"volumeGeneration":7,"namespaceFingerprint":"` + strings.Repeat("d", 64) + `"}`)
	if err := juicefsPersistOperationIntent("volume.juicefs_delete", payload); err != nil {
		t.Fatal(err)
	}
	mutations := 0
	juicefsDeleteVolume = func(juicefsVolumeRequest) error {
		mutations++
		return errors.New("delete mutation must not run for an unproven started receipt")
	}
	juicefsStartedReceiptReconstructor = func(juicefsOperationReceipt) (map[string]any, error) {
		return nil, errors.New("injected missing post-state proof")
	}
	server, completions := captureJuiceFSCompletions(t)
	cpURL, hostID = server.URL, "host_started_replay"
	handle(context.Background(), hostCommand{ID: "cmd_unproven_replay", Op: "volume.juicefs_delete", Payload: payload})
	if mutations != 0 || len(*completions) != 1 || (*completions)[0]["status"] != "retryable" {
		t.Fatalf("unproven started receipt did not remain retryable/fenced: mutations=%d completions=%#v", mutations, *completions)
	}
	var persisted juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath("op_started_unproven"), &persisted); err != nil {
		t.Fatal(err)
	}
	persisted.UpdatedAt = time.Now().Add(-juicefsManualResolutionGrace - time.Second).UTC()
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(persisted.OperationID), persisted); err != nil {
		t.Fatal(err)
	}
	handle(context.Background(), hostCommand{ID: "cmd_unproven_status", Op: "volume.juicefs_status", Payload: json.RawMessage(`{"operationId":"op_started_unproven"}`)})
	if mutations != 0 || len(*completions) != 2 || (*completions)[1]["status"] != "done" {
		t.Fatalf("manual status replay invoked mutation or failed: mutations=%d completions=%#v", mutations, *completions)
	}
	result, ok := (*completions)[1]["result"].(map[string]any)
	if !ok || result["state"] != "manual_required" || result["resolution"] != "namespace_mutation" {
		t.Fatalf("unproven started receipt did not converge to manual required: %#v", (*completions)[1])
	}
	if err := readJuiceFSJSON(juicefsOperationReceiptPath("op_started_unproven"), &persisted); err != nil {
		t.Fatal(err)
	}
	if persisted.State != "manual_required" || persisted.Result != nil || persisted.Resolution != "namespace_mutation" {
		t.Fatalf("manual recovery state was not durably fenced: %#v", persisted)
	}
}
