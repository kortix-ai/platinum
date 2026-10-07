package main

import "testing"

func TestGrowDiskFindsTheRootDiskFirst(t *testing.T) {
	info := []byte(`{"config":{"disks":[
		{"id":"_disk0","path":"/var/platinum/data/vms/sbx_A/rootfs.ext4"},
		{"id":"_disk1","path":"/var/platinum/data/templates/_kernel/kmod-6.8.0-88-generic-96ad1f88190c02c4.sqfs"}]}}`)
	id, path, err := parseCHRootDisk(info)
	if err != nil || id != "_disk0" || path != "/var/platinum/data/vms/sbx_A/rootfs.ext4" {
		t.Fatalf("parseCHRootDisk = %q %q %v", id, path, err)
	}
	for _, bad := range []string{`{}`, `{"config":{"disks":[]}}`, `{"config":{"disks":[{"id":"_disk0"}]}}`, `not json`} {
		if _, _, err := parseCHRootDisk([]byte(bad)); err == nil {
			t.Errorf("parseCHRootDisk(%s) accepted", bad)
		}
	}
}

func TestGrowDiskRefusalsThatNobodyCanActOnDoNotPage(t *testing.T) {
	for msg, quiet := range map[string]bool{
		growDiskUnsupported + "the guest agent predates grow_rootfs and the image has no resize2fs": true,
		"sandbox sbx_A not running on this host":                                                    true,
		"grow_disk: ch-remote resize-disk: exit status 1: Error":                                    false,
		"grow_disk: grow the guest filesystem: resize2fs exit 1":                                    false,
	} {
		if got := isSubjectGoneFailure("sandbox.grow_disk", msg); got != quiet {
			t.Errorf("isSubjectGoneFailure(grow_disk, %q) = %v, want %v", msg, got, quiet)
		}
	}
	if isSubjectGoneFailure("sandbox.exec", growDiskUnsupported+"x") {
		t.Error("the grow_disk refusal must not quiet other ops")
	}
}
