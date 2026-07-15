package main

import "testing"

func TestNormalizePatchMode(t *testing.T) {
	tests := []struct {
		name string
		in   uint32
		want uint32
	}{
		{"default", 0, 0o100644},
		{"documented decimal 0755", 493, 0o100755},
		{"permissions only 0644", 0o644, 0o100644},
		{"full regular mode", 0o100600, 0o100600},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := normalizePatchMode(tt.in)
			if err != nil || got != tt.want {
				t.Fatalf("normalizePatchMode(0%o) = 0%o, %v; want 0%o", tt.in, got, err, tt.want)
			}
		})
	}
	if _, err := normalizePatchMode(0o040755); err == nil {
		t.Fatal("directory inode mode must be rejected")
	}
}
