package main

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// Host input chains as `nft -j list ruleset` prints them: pt_guest_in offers
// the cache port (PT_GUEST_HOST_TCP_PORTS=7470), and the host's own input
// chain either has install-runner-cache.sh's rule or only its closing drop.
const (
	fwChains = `{"nftables":[
{"chain":{"family":"inet","table":"platinum_filter","name":"pt_guest_in","hook":"input","prio":-10,"policy":"accept"}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"match":{"op":"!=","left":{"meta":{"key":"iifname"}},"right":"pt-*"}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":7470}},{"accept":null}]}},
{"rule":{"family":"inet","table":"platinum_filter","chain":"pt_guest_in","expr":[{"counter":"c_guest_in"},{"drop":null}]}},
{"chain":{"family":"inet","table":"platinum_filter","name":"input","hook":"input","prio":0,"policy":"accept"}},
`
	fwCacheRule = `{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"==","left":{"meta":{"key":"iifname"}},"right":"pt-br0"}},{"match":{"op":"==","left":{"payload":{"protocol":"tcp","field":"dport"}},"right":7470}},{"accept":null}]}},
`
	fwNewDrop = `{"rule":{"family":"inet","table":"platinum_filter","chain":"input","expr":[{"match":{"op":"in","left":{"ct":{"key":"state"}},"right":"new"}},{"drop":null}]}}
]}`
	fwOpen   = fwChains + fwCacheRule + fwNewDrop
	fwClosed = fwChains + fwNewDrop
)

func TestRcRelayFollowsHostFirewall(t *testing.T) {
	const id, ip = "sbx_rcfw", "10.42.7.9"
	short, err := os.MkdirTemp("", "rcfw")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(short) })
	oldRoot := dataRoot
	dataRoot = short
	t.Cleanup(func() { dataRoot = oldRoot })
	if err := os.MkdirAll(jailDirFor(id), 0o755); err != nil {
		t.Fatal(err)
	}
	cache, err := net.Listen("unix", filepath.Join(short, "relay.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer cache.Close()
	t.Setenv("PT_RUNNER_CACHE_RELAY_SOCKET", filepath.Join(short, "relay.sock"))
	t.Setenv("PT_GUEST_INPUT", "enforce")
	t.Setenv("PT_GUEST_HOST_TCP_PORTS", "7470")
	t.Setenv("PT_RUNNER_CACHE_PORT", "")

	var mu sync.Mutex
	ruleset, listErr := fwClosed, error(nil)
	oldList := rcRelayListRuleset
	rcRelayListRuleset = func() ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		return []byte(ruleset), listErr
	}
	set := func(rs string, err error) {
		mu.Lock()
		ruleset, listErr = rs, err
		mu.Unlock()
		rcRelayRefreshFirewall()
	}
	t.Cleanup(func() {
		rcRelayListRuleset = oldList
		rcRelayStop(id)
		rcFwMu.Lock()
		rcFwRaw, rcFwErr, rcFwAt, rcFwLogged = nil, nil, time.Time{}, ""
		rcFwMu.Unlock()
	})
	vmsMu.Lock()
	oldVMs := vms
	vms = map[string]*vmEntry{id: {ip: ip}}
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		vms = oldVMs
		vmsMu.Unlock()
	})
	served := func() bool {
		rcRelaysMu.Lock()
		_, ok := rcRelays[id]
		rcRelaysMu.Unlock()
		_, statErr := os.Stat(rcRelaySocketPath(id))
		if ok != (statErr == nil) {
			t.Fatalf("relay entry %v but socket stat %v", ok, statErr)
		}
		return ok
	}

	// pt_guest_in lets the port in, but the host's own input chain drops new
	// guest connections to it: the bridge path is closed, so no relay.
	set(fwClosed, nil)
	rcRelayEnsure(id, ip)
	if served() {
		t.Fatal("relay served although the host input chain denies guests the cache")
	}

	// The installer's rule opens the chain: the relay follows.
	set(fwOpen, nil)
	rcRelayEnsure(id, ip)
	if !served() {
		t.Fatal("relay not served on a host whose firewall admits guests to the cache")
	}

	// The operator closes it again: the next reconcile closes the relay.
	mu.Lock()
	ruleset = fwClosed
	mu.Unlock()
	rcRelayReconcile()
	if served() {
		t.Fatal("reconcile kept a relay the host firewall now denies")
	}

	// An unreadable ruleset denies.
	set(fwOpen, nil)
	rcRelayReconcile()
	if !served() {
		t.Fatal("reconcile did not bring the relay back")
	}
	mu.Lock()
	listErr = errors.New("nft: command not found")
	mu.Unlock()
	rcRelayReconcile()
	if served() {
		t.Fatal("relay kept although the host firewall cannot be read")
	}
}
