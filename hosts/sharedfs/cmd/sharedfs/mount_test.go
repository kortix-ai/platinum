package main

import "testing"

func TestChunkAddrsOf(t *testing.T) {
	for in, want := range map[string]string{
		"10.0.0.1:7600":                    "10.0.0.1:7601",
		"10.0.0.1:7600,10.0.0.2:7600":      "10.0.0.1:7601,10.0.0.2:7601",
		" 10.0.0.1:7600 , 10.0.0.2:17600 ": "10.0.0.1:7601,10.0.0.2:7601",
		"[fd00::1]:7600,metad-b:7600":      "[fd00::1]:7601,metad-b:7601",
		"metad-a":                          "metad-a:7601",
	} {
		if got := chunkAddrsOf(in); got != want {
			t.Errorf("chunkAddrsOf(%q) = %q, want %q", in, got, want)
		}
	}
}
