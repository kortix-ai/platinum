package main

import "testing"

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
