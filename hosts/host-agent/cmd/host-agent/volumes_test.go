package main

import "testing"

func TestLocalVolumeGuestMountPathValidation(t *testing.T) {
	for _, path := range []string{"/mnt/data", "/workspace/project", "/home/oai/volume"} {
		if err := validateGuestMountPath(path); err != nil {
			t.Fatalf("valid local volume mount path %q rejected: %v", path, err)
		}
	}
	for _, path := range []string{
		"", "/", "mnt/data", "/mnt/", "/mnt//data", "/mnt/./data", "/mnt/../etc",
		"/etc/hosts", "/proc/x", "/boot/kernel", "/root/.ssh", "/mnt/%2e%2e/etc", "/mnt\\data", "/mnt/data\n",
		"/mnt/cafe\u0301", // non-NFC spelling
	} {
		if err := validateGuestMountPath(path); err == nil {
			t.Fatalf("unsafe local volume mount path %q accepted", path)
		}
	}
}

func TestVolumeMountPathHierarchyCollision(t *testing.T) {
	for _, pair := range [][2]string{
		{"/mnt/project", "/mnt/project"},
		{"/mnt/project", "/mnt/project/cache"},
		{"/mnt/project/cache", "/mnt/project"},
	} {
		if !volumeMountPathsOverlap(pair[0], pair[1]) {
			t.Fatalf("expected %q and %q to overlap", pair[0], pair[1])
		}
	}
	for _, pair := range [][2]string{
		{"/mnt/project", "/mnt/project-two"},
		{"/mnt/project/a", "/mnt/project/b"},
	} {
		if volumeMountPathsOverlap(pair[0], pair[1]) {
			t.Fatalf("did not expect %q and %q to overlap", pair[0], pair[1])
		}
	}
}

func TestManagedGuestVolumeMountPathsExcludesRootButIncludesLocalAndShared(t *testing.T) {
	paths := managedGuestVolumeMountPaths(
		"/dev/vda / ext4 rw 0 0\n" +
			"/dev/vdb /mnt/local ext4 rw 0 0\n" +
			sharedVolumeTag("att_1") + " /mnt/shared virtiofs rw 0 0\n" +
			"tmpfs /run tmpfs rw 0 0\n",
	)
	if len(paths) != 2 || paths[0] != "/mnt/local" || paths[1] != "/mnt/shared" {
		t.Fatalf("managed paths=%v, want Local and Shared only", paths)
	}
}
