package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// A host key is a row in ONE control plane's database. Re-pointing
// CONTROL_PLANE_URL left the agent presenting it to a control plane that never
// issued it, which answers 403 rather than 401 — so the 401-only bootstrap
// repair never ran, /register never succeeded, and the only symptom anywhere
// was {"error":"no capacity"}.
func TestRegisterFallsBackToTheBootstrapTokenOnAReHomeRefusal(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		seen := []string{}
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			seen = append(seen, token)
			if strings.HasPrefix(token, "htok_") {
				w.Header().Set("content-type", "application/json")
				_, _ = w.Write([]byte(`{"id":"host_rehomed","api_key":"pt_live_new"}`))
				return
			}
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"error":"host credential not authorized for this host id"}`))
		}))
		t.Cleanup(server.Close)

		oldURL, oldToken, oldPersisted, oldBootstrap, oldOverride := cpURL, adminToken, persistedHostKeyAtBoot, initialRegisterBootstrapToken, hostKey
		cpURL, adminToken, persistedHostKeyAtBoot, initialRegisterBootstrapToken, hostKey = server.URL, "pt_live_stale", true, "htok_freshbootstrap", ""
		var out struct {
			ID     string `json:"id"`
			ApiKey string `json:"api_key"`
		}
		err := postInitialRegisterWithBootstrapFallback(map[string]any{"id": "host_rehomed"}, &out)
		cpURL, adminToken, persistedHostKeyAtBoot, initialRegisterBootstrapToken, hostKey = oldURL, oldToken, oldPersisted, oldBootstrap, oldOverride

		if err != nil {
			t.Fatalf("status %d: a re-home was not repaired: %v", status, err)
		}
		if out.ID != "host_rehomed" || out.ApiKey != "pt_live_new" {
			t.Fatalf("status %d: the re-home did not mint a credential for the new control plane: %#v", status, out)
		}
		if len(seen) != 2 || seen[0] != "pt_live_stale" || seen[1] != "htok_freshbootstrap" {
			t.Fatalf("status %d: wrong credential order %v — the persisted key must stay first choice", status, seen)
		}
	}
}

// An ordinary error must not burn the single-use bootstrap token.
func TestRegisterDoesNotSpendTheBootstrapTokenOnAnUnrelatedFailure(t *testing.T) {
	attempts := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts++
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(server.Close)
	oldURL, oldToken, oldPersisted, oldBootstrap, oldOverride := cpURL, adminToken, persistedHostKeyAtBoot, initialRegisterBootstrapToken, hostKey
	cpURL, adminToken, persistedHostKeyAtBoot, initialRegisterBootstrapToken, hostKey = server.URL, "pt_live_stale", true, "htok_freshbootstrap", ""
	err := postInitialRegisterWithBootstrapFallback(map[string]any{"id": "h"}, nil)
	cpURL, adminToken, persistedHostKeyAtBoot, initialRegisterBootstrapToken, hostKey = oldURL, oldToken, oldPersisted, oldBootstrap, oldOverride
	if err == nil || attempts != 1 {
		t.Fatalf("a 500 consumed the bootstrap token: attempts=%d err=%v", attempts, err)
	}
}
