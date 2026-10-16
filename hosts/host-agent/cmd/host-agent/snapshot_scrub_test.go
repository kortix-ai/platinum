package main

import (
	"errors"
	"strings"
	"testing"
)

// A snapshot that asks for scrub_env or clear_ssh_keys is taken only from a
// guest whose agent scrubs completely. An older agent left the create-time env
// in /etc/pt-env and every private key in place, and the snapshot looked
// scrubbed anyway.
func TestScrubSupportErr(t *testing.T) {
	if err := scrubSupportErr([]string{"proc", "clock_set", guestScrubCap}, nil); err != nil {
		t.Fatalf("an agent with %s was refused: %v", guestScrubCap, err)
	}
	for name, c := range map[string]struct {
		caps []string
		err  error
	}{
		"older agent":              {caps: []string{"proc", "upgrade", "vol1", "clock_set"}},
		"agent without agent_info": {caps: []string{}},
		"caps unknown":             {err: errors.New("dial: timeout")},
	} {
		err := scrubSupportErr(c.caps, c.err)
		if err == nil || !strings.Contains(err.Error(), "snapshot refused") {
			t.Errorf("%s: want a refusal, got %v", name, err)
		}
	}
}
