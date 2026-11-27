package main

import (
	"testing"
	"time"
)

func TestOnlySharedfsAttachmentsAreServed(t *testing.T) {
	a := volShareAtt{AttachmentID: "mnt_01", VolumeID: "vol_01", MountPath: "/mnt/data", Kind: sharedfsKind}
	if err := a.valid(); err != nil {
		t.Fatalf("sharedfs attachment: %v", err)
	}
	a.Kind = ""
	if a.valid() == nil {
		t.Fatal("a block volume's node-replica attachment was accepted")
	}
	a.Kind = "other"
	if a.valid() == nil {
		t.Fatal("an unknown kind was accepted")
	}
}

func TestSharedfsDefaultCacheScalesWithMemory(t *testing.T) {
	for _, c := range []struct{ mem, want int }{{0, 256}, {8 << 10, 256}, {32 << 10, 512}, {128 << 10, 2048}, {1 << 20, 4096}} {
		if got := sharedfsDefaultCacheMB(c.mem); got != c.want {
			t.Errorf("%d MiB of memory: %d MiB cache, want %d", c.mem, got, c.want)
		}
	}
	if hostMemTotalMB() <= 0 {
		t.Skip("no /proc/meminfo here")
	}
}

func TestSharedfsRootIsTheClientMount(t *testing.T) {
	old := dataRoot
	dataRoot = "/var/platinum/data"
	t.Cleanup(func() { dataRoot = old })
	a := volShareAtt{AttachmentID: "mnt_01", VolumeID: "vol_01", MountPath: "/mnt/data", Kind: sharedfsKind}
	if got, want := volShareAttRoot(a), "/var/platinum/data/sharedfs/vol_01/mnt"; got != want {
		t.Fatalf("root %q, want %q", got, want)
	}
}

func TestUnescapeMountinfo(t *testing.T) {
	if got := unescapeMountinfo(`/var/a\040b`); got != "/var/a b" {
		t.Fatalf("%q", got)
	}
	if got := unescapeMountinfo("/plain"); got != "/plain" {
		t.Fatalf("%q", got)
	}
}

func TestSharedfsBackoffDelay(t *testing.T) {
	for fails, want := range map[int]time.Duration{0: 0, 1: 30 * time.Second, 2: time.Minute, 3: 2 * time.Minute, 5: 8 * time.Minute, 6: 10 * time.Minute, 40: 10 * time.Minute} {
		if got := sharedfsBackoffDelay(fails); got != want {
			t.Errorf("%d failures: %v, want %v", fails, got, want)
		}
	}
}
