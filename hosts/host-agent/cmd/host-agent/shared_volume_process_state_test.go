package main

import (
	"errors"
	"io/fs"
	"strings"
	"syscall"
	"testing"
)

func TestSharedVolumeProcStateAcceptsKernelThreadGroupZero(t *testing.T) {
	// /proc/10/stat on a real kernel, unlike a PID-namespaced Docker test,
	// includes kernel threads whose process group is legitimately zero.
	fields := []string{"I", "2", "0", "0", "0", "-1", "0", "0", "0", "0", "0", "0", "0", "0", "0", "20", "0", "1", "0", "7"}
	state, err := parseSharedVolumeProcState(10, []byte("10 (rcu_tasks_kthread) "+strings.Join(fields, " ")))
	if err != nil || state.group != 0 || state.start != 7 || state.exited() {
		t.Fatalf("kernel thread prevented complete process inventory: state=%+v err=%v", state, err)
	}
	fields[2] = "-1"
	if _, err := parseSharedVolumeProcState(10, []byte("10 (kernel) "+strings.Join(fields, " "))); err == nil {
		t.Fatal("malformed negative process group was accepted")
	}
	fields[2] = "unreadable"
	if _, err := parseSharedVolumeProcState(10, []byte("10 (kernel) "+strings.Join(fields, " "))); err == nil {
		t.Fatal("unreadable process group was accepted as absence")
	}
	if _, err := sharedVolumeProcessGroupHasLiveMembers(0); err == nil {
		t.Fatal("kernel group zero was accepted as an owned attachment group")
	}
}

func TestSharedVolumeProcGoneAcceptsReapBetweenOpenAndRead(t *testing.T) {
	// A task reaped after /proc/<pid>/stat was opened fails the read with
	// ESRCH, not ENOENT. Both are exit evidence, not an inspection failure.
	for _, err := range []error{
		&fs.PathError{Op: "open", Path: "/proc/1/stat", Err: syscall.ENOENT},
		&fs.PathError{Op: "read", Path: "/proc/1/stat", Err: syscall.ESRCH},
	} {
		if !sharedVolumeProcGone(err) {
			t.Fatalf("%v was not treated as an exited process", err)
		}
	}
	if sharedVolumeProcGone(&fs.PathError{Op: "read", Path: "/proc/1/stat", Err: syscall.EACCES}) || sharedVolumeProcGone(errors.New("parse")) {
		t.Fatal("an unreadable process was treated as exited")
	}
}
