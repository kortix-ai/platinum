package main

import (
	"strings"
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
