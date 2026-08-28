package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func withInitialRegisterAuth(t *testing.T, url, persisted, bootstrap string) {
	t.Helper()
	oldURL, oldAdmin, oldHostKey := cpURL, adminToken, hostKey
	oldBootstrap, oldPersisted := initialRegisterBootstrapToken, persistedHostKeyAtBoot
	cpURL, adminToken, hostKey = url, persisted, ""
	initialRegisterBootstrapToken = validInitialRegisterBootstrapToken(bootstrap)
	persistedHostKeyAtBoot = true
	t.Cleanup(func() {
		cpURL, adminToken, hostKey = oldURL, oldAdmin, oldHostKey
		initialRegisterBootstrapToken, persistedHostKeyAtBoot = oldBootstrap, oldPersisted
	})
}

func TestInitialRegisterRetriesLiveBootstrapOnlyAfterPersistedKey401(t *testing.T) {
	const persisted = "pt_live_stale_host_key"
	const bootstrap = "htok_ABCDEFGHIJKLMNOP"
	var got []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/hosts/register" {
			t.Fatalf("path=%q", r.URL.Path)
		}
		got = append(got, r.Header.Get("Authorization"))
		if r.Header.Get("Authorization") == "Bearer "+persisted {
			http.Error(w, "stale host key", http.StatusUnauthorized)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+bootstrap {
			t.Fatalf("unexpected authorization attempt %q", r.Header.Get("Authorization"))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"host_test","api_key":"pt_live_replacement"}`))
	}))
	defer server.Close()
	withInitialRegisterAuth(t, server.URL, persisted, bootstrap)

	var out struct {
		ID     string `json:"id"`
		ApiKey string `json:"api_key"`
	}
	if err := postInitialRegisterWithBootstrapFallback(map[string]any{"id": "host_test"}, &out); err != nil {
		t.Fatalf("register fallback: %v", err)
	}
	if gotWant := strings.Join(got, ","); gotWant != "Bearer "+persisted+",Bearer "+bootstrap {
		t.Fatalf("authorization order=%q; persisted key must be first and bootstrap exactly once second", gotWant)
	}
	if out.ID != "host_test" || out.ApiKey != "pt_live_replacement" {
		t.Fatalf("fallback response was not decoded: %#v", out)
	}
	if adminToken != persisted {
		t.Fatalf("adminToken=%q after fallback; single-use bootstrap token must not remain installed", adminToken)
	}
}

func TestInitialRegisterPrefersPersistedKeyWhenItWorks(t *testing.T) {
	const persisted = "pt_live_current_host_key"
	const bootstrap = "htok_ABCDEFGHIJKLMNOP"
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if got := r.Header.Get("Authorization"); got != "Bearer "+persisted {
			t.Fatalf("authorization=%q; bootstrap must not displace a working persisted key", got)
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer server.Close()
	withInitialRegisterAuth(t, server.URL, persisted, bootstrap)

	if err := postInitialRegisterWithBootstrapFallback(nil, nil); err != nil {
		t.Fatalf("register: %v", err)
	}
	if calls != 1 {
		t.Fatalf("calls=%d; working persisted key must not trigger fallback", calls)
	}
}

func TestInitialRegisterNeverFallsBackForNon401OrInvalidBootstrap(t *testing.T) {
	cases := []struct {
		name      string
		status    int
		bootstrap string
	}{
		{name: "server-error", status: http.StatusInternalServerError, bootstrap: "htok_ABCDEFGHIJKLMNOP"},
		{name: "invalid-shape", status: http.StatusUnauthorized, bootstrap: "htok_invalid-dash"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				http.Error(w, "refused", tc.status)
			}))
			defer server.Close()
			withInitialRegisterAuth(t, server.URL, "pt_live_stale_host_key", tc.bootstrap)

			if err := postInitialRegisterWithBootstrapFallback(nil, nil); err == nil {
				t.Fatal("expected register failure")
			}
			if calls != 1 {
				t.Fatalf("calls=%d; fallback must only follow a 401 with an exact-shape htok_", calls)
			}
		})
	}
}
