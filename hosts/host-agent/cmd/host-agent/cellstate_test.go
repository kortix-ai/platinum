package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
)

// testdata/celld-state-0.6.2.json is a dev cell's real /state (2026-10-23),
// with its residents and draining lists shortened to known lengths.
func TestSummarizeCelldState(t *testing.T) {
	raw, err := os.ReadFile("testdata/celld-state-0.6.2.json")
	if err != nil {
		t.Fatal(err)
	}
	s, err := summarizeCelldState(raw)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"version": "69031951f8c90bd7", "draining": 1, "owned": 76, "residents": 3,
		"handedOff": 22, "rebalanced": 22, "handoffFailed": 0, "shed": 140,
		"rssBytes": int64(70193152), "cpuPct": 0.99, "weight": 2, "openFds": 164, "pressured": false,
	}
	for k, v := range want {
		if s[k] != v {
			t.Errorf("%s = %#v, want %#v", k, s[k], v)
		}
	}
}

// An older celld answers a /state without most fields: it still summarises,
// with an empty version, rather than reporting the cell as unreadable.
func TestSummarizeCelldStateOlderCelld(t *testing.T) {
	s, err := summarizeCelldState([]byte(`{"owned_cells": 4, "residents": ["a"]}`))
	if err != nil {
		t.Fatal(err)
	}
	if s["version"] != "" || s["owned"] != 4 || s["residents"] != 1 {
		t.Fatalf("got %v", s)
	}
	if _, err := summarizeCelldState([]byte(`not json`)); err == nil {
		t.Fatal("garbage summarised without an error")
	}
}

// The cell-state poll carries the cell's operator token, which never rotates.
// It must go only to an address the cell's LIVE VM holds: an identity can
// outlive its VM (an unexpected CH death released the address but not the
// identity), and the next microVM given that address could listen on :8090
// and collect the token every 30 s (2026-11-18 review).
func TestCellStatePollSendsTheTokenOnlyToALiveVMsAddress(t *testing.T) {
	resetCellS3(t)
	var mu sync.Mutex
	var auths []string
	guest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		auths = append(auths, r.Header.Get("Authorization"))
		mu.Unlock()
		_, _ = io.WriteString(w, `{"owned_cells":1,"deployment":{"version":"v1"}}`)
	}))
	defer guest.Close()
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, `{"ok":true}`) }))
	defer cp.Close()
	u, _ := url.Parse(guest.URL)
	origPort, origCP := cellStatePort, cpURL
	cellStatePort, cpURL = u.Port(), cp.URL
	defer func() { cellStatePort, cpURL = origPort, origCP }()

	mustMintCellS3(t, "sbx_gone", "org_1", "127.0.0.1")
	vmsMu.Lock()
	origVMs := vms
	vms = map[string]*vmEntry{}
	vmsMu.Unlock()
	defer func() { vmsMu.Lock(); vms = origVMs; vmsMu.Unlock() }()

	// No live VM holds the address: nothing is sent.
	reportCellStates(0)
	mu.Lock()
	n := len(auths)
	mu.Unlock()
	if n != 0 {
		t.Fatalf("the poll sent %d request(s), with the operator token, to an address no live VM of the cell holds", n)
	}
	// Another sandbox's VM holds it: still nothing.
	vmsMu.Lock()
	vms["sbx_other"] = &vmEntry{ip: "127.0.0.1"}
	vmsMu.Unlock()
	reportCellStates(0)
	mu.Lock()
	n = len(auths)
	mu.Unlock()
	if n != 0 {
		t.Fatalf("the poll sent the cell's token to an address another sandbox's VM holds")
	}
	// The cell's own live VM: polled, with its token.
	vmsMu.Lock()
	vms["sbx_gone"] = &vmEntry{ip: "127.0.0.1"}
	vmsMu.Unlock()
	reportCellStates(0)
	mu.Lock()
	defer mu.Unlock()
	if len(auths) != 1 || !strings.HasPrefix(auths[0], "Bearer ") {
		t.Fatalf("the cell's own live VM was not polled with its token: %v", auths)
	}
}

func TestSummarizeCelldStateCutsTheGuestsVersionString(t *testing.T) {
	s, err := summarizeCelldState([]byte(`{"deployment":{"version":"` + strings.Repeat("v", 5000) + `"}}`))
	if err != nil {
		t.Fatal(err)
	}
	if got := len(s["version"].(string)); got != 200 {
		t.Fatalf("version is %d characters; the control plane takes 200, and a longer one failed the host's whole report", got)
	}
}
