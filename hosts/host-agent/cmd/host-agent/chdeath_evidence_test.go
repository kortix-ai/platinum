package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"
)

// Exercise the real child watcher and its HTTP completion, not a payload builder.
// A clean exit is still unexpected while tracked: do not mute the page or change state.
func TestCHDeathCompletionEvidence(t *testing.T) {
	oldURL := cpURL
	defer func() { cpURL = oldURL }()
	for _, tc := range []struct {
		name, script, want string
		on                 bool
	}{
		{"off", "exit 7", "", false},
		{"clean", "exit 0", "exit status 0", true},
		{"failed", "exit 7", "exit status 7", true},
		{"signal", "kill -TERM $$", "signal: terminated", true},
		{"recovered", "exit 0", "recovered pid=123 exit status unknown", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			chExitEvidence.Store(tc.on)
			defer chExitEvidence.Store(false)
			var body map[string]any
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/internal/hosts/"+hostID+"/commands/complete" {
					t.Errorf("path: %s", r.URL.Path)
				}
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				w.Write([]byte(`{"ok":true}`))
			}))
			defer srv.Close()
			cpURL = srv.URL
			cmd := exec.Command("sh", "-c", tc.script)
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			withVMs(t, map[string]*vmEntry{"sbx_evidence": {epoch: 27}}, func() {
				if tc.name == "recovered" {
					_ = cmd.Wait()
					releaseDeadVM("sbx_evidence", "recovered pid=123 exit status unknown", 27)
				} else {
					watchCHExit("sbx_evidence", cmd, 27)
				}
				if _, ok := tracked("sbx_evidence"); ok {
					t.Fatal("dead VM still tracked")
				}
			})
			if body["commandId"] != "synthetic-death-sbx_evidence" || body["status"] != "failed" {
				t.Fatalf("completion: %v", body)
			}
			u := body["sandboxStateUpdate"].(map[string]any)
			if u["state"] != "failed-start" || u["errorMessage"] != "host-agent: CH process exited" {
				t.Fatalf("state changed: %v", u)
			}
			if !tc.on {
				if _, ok := body["result"]; ok {
					t.Fatalf("off must retain legacy payload: %v", body)
				}
			} else {
				result, _ := body["result"].(map[string]any)
				if got, _ := result["chExit"].(string); !strings.Contains(got, tc.want) {
					t.Fatalf("chExit=%q, want %q", got, tc.want)
				}
			}
		})
	}
}
