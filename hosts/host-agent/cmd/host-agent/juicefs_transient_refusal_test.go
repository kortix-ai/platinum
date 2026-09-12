package main

import (
	"testing"
)

func TestTransientHostRefusalReadsTheMessageAsWellAsTheTypedError(t *testing.T) {
	if !juicefsTransientHostRefusal("", errJuiceFSHostMountUnhealthy) {
		t.Fatal("the typed refusal was not recognised")
	}
	// Most handlers set only the message.
	if !juicefsTransientHostRefusal(errJuiceFSHostMountUnhealthy.Error(), nil) {
		t.Fatal("a message-only refusal was not recognised")
	}
	if juicefsTransientHostRefusal("JuiceFS host namespace capability is stale or mismatched", nil) {
		t.Fatal("a stale namespace was misclassified as transient")
	}
	if juicefsTransientHostRefusal("JuiceFS quota declaration failed", nil) {
		t.Fatal("an ordinary failure was misclassified as transient")
	}
}
