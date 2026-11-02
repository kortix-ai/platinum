package main

import (
	"os"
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
