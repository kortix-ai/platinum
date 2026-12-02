package egresspolicy

import (
	"sort"
	"sync"
	"time"
)

// BlockedCapacity is how many distinct (destination, port, protocol) entries
// one sandbox's blocked log holds. A new key past it evicts the entry seen
// least recently.
const BlockedCapacity = 200

// maxBlockedDest bounds a destination as stored: a DNS name is at most 253
// bytes, and an SNI or Host header the guest wrote is clipped to the same.
const maxBlockedDest = 253

// Blocked-log vocabulary. Via names the mechanism that refused the traffic.
const (
	ViaProxy    = "proxy"    // the egress proxy refused a :80/:443 connection or request by name
	ViaFirewall = "firewall" // the per-sandbox nftables chain dropped a packet
	ViaDNS      = "dns"      // the host resolver refused a name
)

// BlockedEntry is one aggregated row. It carries a destination (a name or an
// address), a port and a protocol, and never a URL path, query, header or body.
type BlockedEntry struct {
	Destination string    `json:"destination"`
	Port        int       `json:"port"`
	Protocol    string    `json:"protocol"`
	Via         string    `json:"via"`
	Count       uint64    `json:"count"`
	FirstSeen   time.Time `json:"first_seen"`
	LastSeen    time.Time `json:"last_seen"`
}

type blockedKey struct {
	dest  string
	port  int
	proto string
}

// BlockedLog is one sandbox's bounded, aggregated record of refused egress.
// Safe for concurrent use.
type BlockedLog struct {
	mu      sync.Mutex
	m       map[blockedKey]*BlockedEntry
	evicted uint64
}

// NewBlockedLog returns an empty log.
func NewBlockedLog() *BlockedLog { return &BlockedLog{m: map[blockedKey]*BlockedEntry{}} }

// Record counts one refusal at time at.
func (b *BlockedLog) Record(dest string, port int, proto, via string, at time.Time) {
	if len(dest) > maxBlockedDest {
		dest = dest[:maxBlockedDest]
	}
	if port < 0 || port > 65535 {
		port = 0
	}
	at = at.UTC()
	k := blockedKey{dest, port, proto}
	b.mu.Lock()
	defer b.mu.Unlock()
	if e, ok := b.m[k]; ok {
		e.Count++
		if at.After(e.LastSeen) {
			e.LastSeen = at
		}
		return
	}
	if len(b.m) >= BlockedCapacity {
		var oldest blockedKey
		first := true
		for key, e := range b.m {
			if first || e.LastSeen.Before(b.m[oldest].LastSeen) {
				oldest, first = key, false
			}
		}
		delete(b.m, oldest)
		b.evicted++
	}
	b.m[k] = &BlockedEntry{Destination: dest, Port: port, Protocol: proto, Via: via, Count: 1, FirstSeen: at, LastSeen: at}
}

// Snapshot returns the entries, most recently seen first, and how many entries
// were evicted so far.
func (b *BlockedLog) Snapshot() ([]BlockedEntry, uint64) {
	b.mu.Lock()
	out := make([]BlockedEntry, 0, len(b.m))
	for _, e := range b.m {
		out = append(out, *e)
	}
	ev := b.evicted
	b.mu.Unlock()
	sort.Slice(out, func(i, j int) bool {
		if !out[i].LastSeen.Equal(out[j].LastSeen) {
			return out[i].LastSeen.After(out[j].LastSeen)
		}
		return out[i].Destination < out[j].Destination
	})
	return out, ev
}
