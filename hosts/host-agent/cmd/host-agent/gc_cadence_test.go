package main

import (
	"testing"
	"time"
)

func TestPeriodicCasGCCadence(t *testing.T) {
	if periodicCasGCInterval != 6*time.Hour {
		t.Fatalf("periodic CAS GC interval = %s, want 6h", periodicCasGCInterval)
	}
}
