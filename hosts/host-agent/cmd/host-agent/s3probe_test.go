package main

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// A disproven reader must not be advertised as capable.
//
// `s3Configured` used to mean "the constructor ran", which is a config parse and
// not a capability. The control plane spends it as one: migration.ts picks the
// fast fetch_snap path on it, and the dead-host recovery in sandboxes.ts
// dispatches fetch_snap to whichever target it picks. So a host whose
// credentials are known-refused would be deliberately SELECTED to receive a
// migration it cannot complete — and migration.ts records that cross-DC rsync
// is not a usable fallback on this fleet.
func TestS3CapabilityRequiresAProvenRead(t *testing.T) {
	cases := []struct {
		name                                 string
		client, materializer, readable, want bool
	}{
		{"everything present and proven", true, true, true, true},
		{"probe failed — do NOT advertise", true, true, false, false},
		{"no client at all", false, false, false, false},
		{"client but no materializer", true, false, true, false},
		// The case that matters: fully constructed, fully configured, and
		// refused by the bucket. Indistinguishable from healthy before the probe.
		{"configured but refused", true, true, false, false},
	}
	for _, c := range cases {
		if got := s3CapabilityForBeat(c.client, c.materializer, c.readable); got != c.want {
			t.Errorf("%s: s3CapabilityForBeat(%v,%v,%v) = %v, want %v",
				c.name, c.client, c.materializer, c.readable, got, c.want)
		}
	}
}

func TestS3ReadableStartsFalse(t *testing.T) {
	// Nothing may claim the capability before the probe has run. The zero value
	// has to be the safe one, because the heartbeat can fire first.
	var fresh = s3Readable.Load()
	if fresh {
		t.Skip("another test already ran the probe; the zero value is what matters here")
	}
	if s3CapabilityForBeat(true, true, fresh) {
		t.Error("capability must be false until a probe has proven the credentials")
	}
}

// The quarantine prefix is spelled in two packages that cannot import each
// other (internal/cas depends on internal/s3 for its client). If they ever
// drift, the probe would verify a namespace the materializer never reads and
// report a host healthy for the wrong bucket path.
func TestTrashPrefixMatchesCas(t *testing.T) {
	if got := s3.TrashPrefixForProbe(); got != cas.TrashChunkKeyPrefix {
		t.Fatalf("probe prefix %q != cas.TrashChunkKeyPrefix %q — the probe is testing the wrong namespace",
			got, cas.TrashChunkKeyPrefix)
	}
}
