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
