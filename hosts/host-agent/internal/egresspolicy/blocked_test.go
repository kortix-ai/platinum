package egresspolicy

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestBlockedLogAggregatesPerDestinationPortProtocol(t *testing.T) {
	b := NewBlockedLog()
	t0 := time.Date(2026, 11, 30, 1, 0, 0, 0, time.UTC)
	b.Record("www.google.com", 443, "tcp", ViaProxy, t0)
	b.Record("www.google.com", 443, "tcp", ViaProxy, t0.Add(2*time.Second))
	b.Record("www.google.com", 80, "tcp", ViaProxy, t0.Add(time.Second))
	b.Record("162.159.200.1", 123, "udp", ViaFirewall, t0.Add(3*time.Second))
	got, ev := b.Snapshot()
	if ev != 0 || len(got) != 3 {
		t.Fatalf("got %d entries (%d evicted), want 3 distinct keys: %+v", len(got), ev, got)
	}
	if got[0].Destination != "162.159.200.1" || got[0].Protocol != "udp" || got[0].Via != ViaFirewall {
		t.Fatalf("most recent first: %+v", got[0])
	}
	g := got[1]
	if g.Destination != "www.google.com" || g.Port != 443 || g.Count != 2 || !g.FirstSeen.Equal(t0) || !g.LastSeen.Equal(t0.Add(2*time.Second)) {
		t.Fatalf("aggregation lost count or times: %+v", g)
	}
}

func TestBlockedLogIsBoundedAndEvictsTheLeastRecentlySeen(t *testing.T) {
	b := NewBlockedLog()
	t0 := time.Unix(1_800_000_000, 0)
	for i := 0; i < BlockedCapacity; i++ {
		b.Record(fmt.Sprintf("h%d.example", i), 443, "tcp", ViaProxy, t0.Add(time.Duration(i)*time.Second))
	}
	// h0 is seen again: h1 is now the least recently seen.
	b.Record("h0.example", 443, "tcp", ViaProxy, t0.Add(time.Hour))
	b.Record("new.example", 443, "tcp", ViaProxy, t0.Add(2*time.Hour))
	got, ev := b.Snapshot()
	if len(got) != BlockedCapacity || ev != 1 {
		t.Fatalf("len=%d evicted=%d, want %d and 1", len(got), ev, BlockedCapacity)
	}
	for _, e := range got {
		if e.Destination == "h1.example" {
			t.Fatal("the least recently seen entry must be the one evicted")
		}
	}
	// A guest-chosen name cannot grow an entry past a DNS name's length.
	b.Record(strings.Repeat("a", 5000), 53, "dns", ViaDNS, t0.Add(3*time.Hour))
	got, _ = b.Snapshot()
	if len(got[0].Destination) != maxBlockedDest {
		t.Fatalf("destination stored at %d bytes, want %d", len(got[0].Destination), maxBlockedDest)
	}
}
