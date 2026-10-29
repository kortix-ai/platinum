package main

import (
	"testing"
	"time"
)

// volStatsAt tells the control plane how old the beat's volUnflushed is. Before
// the daemon's first stats the list is an empty default, so the time must be
// absent then: the control plane ends an unflushed mount row only on a list
// newer than the row (vol/mounts.ts orphanedUnflushed), and a default list with
// a time would read as "the host holds nothing".
func TestVolBeatFieldsStatsAt(t *testing.T) {
	prev := volStatsAt.Load()
	t.Cleanup(func() { volStatsAt.Store(prev) })

	volStatsAt.Store(0)
	body := map[string]any{}
	volBeatFields(body)
	if _, ok := body["volStatsAt"]; ok {
		t.Fatalf("volStatsAt sent before the daemon's first stats: %v", body["volStatsAt"])
	}
	if u, ok := body["volUnflushed"].([]volUnflushedMount); !ok || len(u) != 0 {
		t.Fatalf("volUnflushed before the first stats = %#v, want an empty list", body["volUnflushed"])
	}

	at := time.Date(2026, 10, 29, 15, 44, 56, 709_000_000, time.UTC)
	volStatsAt.Store(at.UnixMilli())
	body = map[string]any{}
	volBeatFields(body)
	got, ok := body["volStatsAt"].(string)
	if !ok {
		t.Fatalf("volStatsAt missing after stats: %#v", body["volStatsAt"])
	}
	parsed, err := time.Parse(time.RFC3339Nano, got)
	if err != nil || !parsed.Equal(at) {
		t.Fatalf("volStatsAt = %q (%v), want %s", got, err, at.Format(time.RFC3339Nano))
	}
}
