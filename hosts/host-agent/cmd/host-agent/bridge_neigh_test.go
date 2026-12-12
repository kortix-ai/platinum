package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// bridgeNeighDir makes a fake /proc/sys/net/ipv4/neigh with pt-br0 and a
// sibling (default) at the kernel's defaults, and points the probe at it.
func bridgeNeighDir(t *testing.T) (root string, read func(dev, key string) string) {
	t.Helper()
	root = t.TempDir()
	old := bridgeNeighRoot
	bridgeNeighRoot = root
	t.Cleanup(func() { bridgeNeighRoot = old })
	for _, dev := range []string{"pt-br0", "default"} {
		if err := os.MkdirAll(filepath.Join(root, dev), 0o755); err != nil {
			t.Fatal(err)
		}
		for k, v := range map[string]string{"retrans_time_ms": "1000\n", "mcast_solicit": "3\n", "ucast_solicit": "3\n", "app_solicit": "0\n"} {
			if err := os.WriteFile(filepath.Join(root, dev, k), []byte(v), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	return root, func(dev, key string) string {
		b, err := os.ReadFile(filepath.Join(root, dev, key))
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(b))
	}
}

func TestEnsureBridgeNeighProbeSetsTheRetryOnTheBridgeOnly(t *testing.T) {
	t.Setenv("PT_BRIDGE_NEIGH_RETRY", "")
	_, read := bridgeNeighDir(t)

	if n := ensureBridgeNeighProbe("pt-br0"); n != 3 {
		t.Fatalf("wrote %d values, want 3", n)
	}
	for k, want := range map[string]string{"retrans_time_ms": "100", "mcast_solicit": "30", "ucast_solicit": "30", "app_solicit": "0"} {
		if got := read("pt-br0", k); got != want {
			t.Fatalf("pt-br0 %s = %q, want %q", k, got, want)
		}
	}
	// The windows stay 3 s: 30 requests 100 ms apart.
	if bridgeNeighSolicit*bridgeNeighRetransMs != 3000 {
		t.Fatalf("failure window %d ms, want the kernel's 3000", bridgeNeighSolicit*bridgeNeighRetransMs)
	}
	// Nothing else is touched.
	for k, want := range map[string]string{"retrans_time_ms": "1000", "mcast_solicit": "3", "ucast_solicit": "3"} {
		if got := read("default", k); got != want {
			t.Fatalf("default %s = %q, want it left at %q", k, got, want)
		}
	}
	// Already set: the next pass writes nothing.
	if n := ensureBridgeNeighProbe("pt-br0"); n != 0 {
		t.Fatalf("second pass wrote %d values, want 0", n)
	}
}

func TestEnsureBridgeNeighProbeOffPutsTheKernelDefaultsBack(t *testing.T) {
	_, read := bridgeNeighDir(t)
	t.Setenv("PT_BRIDGE_NEIGH_RETRY", "")
	ensureBridgeNeighProbe("pt-br0")
	t.Setenv("PT_BRIDGE_NEIGH_RETRY", "off")
	if n := ensureBridgeNeighProbe("pt-br0"); n != 3 {
		t.Fatalf("off wrote %d values, want 3", n)
	}
	for k, want := range map[string]string{"retrans_time_ms": "1000", "mcast_solicit": "3", "ucast_solicit": "3"} {
		if got := read("pt-br0", k); got != want {
			t.Fatalf("off: pt-br0 %s = %q, want the kernel default %q", k, got, want)
		}
	}
}

func TestEnsureBridgeNeighProbeWithoutTheBridgeDoesNothing(t *testing.T) {
	root := t.TempDir()
	old := bridgeNeighRoot
	bridgeNeighRoot = root
	defer func() { bridgeNeighRoot = old }()

	if n := ensureBridgeNeighProbe("pt-br0"); n != 0 {
		t.Fatalf("wrote %d values with no bridge", n)
	}
	if _, err := os.Stat(filepath.Join(root, "pt-br0")); !os.IsNotExist(err) {
		t.Fatalf("created %s for a bridge that does not exist: %v", filepath.Join(root, "pt-br0"), err)
	}
}

// ensureL2Isolation, which runs every 30 s, applies it.
func TestEnsureL2IsolationAppliesTheBridgeNeighRetry(t *testing.T) {
	src, err := os.ReadFile("l2iso.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(src), "ensureBridgeNeighProbe(l2iso.BridgeIface)") {
		t.Fatal("l2iso.go no longer calls ensureBridgeNeighProbe(l2iso.BridgeIface)")
	}
}
