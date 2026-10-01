//go:build linux

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSandboxDeleteRejectsMissingOrConflictingIdentityBeforeSuccess(t *testing.T) {
	oldURL, oldHost := cpURL, hostID
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })
	server, completions := captureCompletions(t)
	cpURL, hostID = server.URL, "host_delete_identity"
	envelopeID := "sbx_delete_expected"
	for _, payload := range []string{`{}`, `{"sandboxId":""}`, `{"sandboxId":".."}`, `{"sandboxId":"sbx_other"}`, `{"sandboxId":`} {
		before := len(*completions)
		handle(context.Background(), hostCommand{ID: "cmd_delete_invalid", SandboxID: &envelopeID, Op: "sandbox.delete", Payload: json.RawMessage(payload)})
		if len(*completions) != before+1 {
			t.Fatalf("missing rejection completion for %q", payload)
		}
		completion := (*completions)[before]
		if completion["status"] == "done" || completion["stateUpdate"] != nil {
			t.Fatalf("invalid delete reported a cleanup: %#v", completion)
		}
	}
}

// captureCompletions stands up a fake control plane that records every command
// completion the handler posts.
func captureCompletions(t *testing.T) (*httptest.Server, *[]map[string]any) {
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
