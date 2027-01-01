package main

import "testing"

func TestSharedfsIsClientExeCountsAnUpgradedClient(t *testing.T) {
	for exe, want := range map[string]bool{
		sharedfsBin:                  true,
		sharedfsBin + " (deleted)":   true,
		"/usr/bin/python3":           false,
		"/usr/bin/python3 (deleted)": false,
	} {
		if got := sharedfsIsClientExe(exe); got != want {
			t.Errorf("sharedfsIsClientExe(%q) = %v, want %v", exe, got, want)
		}
	}
}
