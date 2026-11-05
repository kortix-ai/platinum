package main

import "testing"

func TestVolMountOverlapsHygiene(t *testing.T) {
	for path, want := range map[string]bool{
		"/workspace":      false,
		"/home/user/data": false,
		"/mnt/vol":        false,
		"/etc":            true,
		"/etc/ssh":        true,
		"/etc/ssh/keys":   true,
		"/etc/other":      false,
		"/var/lib":        true,
		"/var/lib/dbus":   true,
		"/var/lib/mydata": false,
		"/tmp":            true,
		"/tmp/scratch":    true,
		"/usr":            true,
		"/":               true,
	} {
		if got := volMountOverlapsHygiene(path); got != want {
			t.Errorf("volMountOverlapsHygiene(%q) = %v, want %v", path, got, want)
		}
	}
}
