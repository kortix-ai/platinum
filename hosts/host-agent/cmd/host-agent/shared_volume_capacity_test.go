package main

import (
	"strings"
	"testing"
)

func TestSharedVolumeAttachmentLimitBoundsAggregateHelperMemory(t *testing.T) {
	for _, tc := range []struct {
		memory int64
		want   int
	}{
		{memory: 0, want: 1},
		{memory: 8 << 30, want: 1},
		{memory: 32 << 30, want: 2},
		{memory: 64 << 30, want: 4},
		{memory: 1 << 50, want: 32},
	} {
		if got := sharedVolumeAttachmentLimitForMemory(tc.memory); got != tc.want {
			t.Fatalf("memory=%d: limit=%d, want %d", tc.memory, got, tc.want)
		}
	}
}

func TestSharedVolumeCacheAdmissionHonorsHostProcessSlots(t *testing.T) {
	previousLimit := sharedVolumeHostAttachmentLimit
	previousAvailable := sharedVolumeAvailableBytes
	sharedVolumeCacheQuotaMu.Lock()
	previousReservations := sharedVolumeCacheReservations
	previousInitialized := sharedVolumeCacheReservationsInitialized
	sharedVolumeCacheReservations = map[string]bool{}
	sharedVolumeCacheReservationsInitialized = true
	sharedVolumeCacheQuotaMu.Unlock()
	t.Cleanup(func() {
		sharedVolumeHostAttachmentLimit = previousLimit
		sharedVolumeAvailableBytes = previousAvailable
		sharedVolumeCacheQuotaMu.Lock()
		sharedVolumeCacheReservations = previousReservations
		sharedVolumeCacheReservationsInitialized = previousInitialized
		sharedVolumeCacheQuotaMu.Unlock()
	})
	sharedVolumeHostAttachmentLimit = func() int { return 1 }
	sharedVolumeAvailableBytes = func(string) (int64, error) { return 1 << 50, nil }

	if err := reserveSharedVolumeCacheBudget("att_slot_one"); err != nil {
		t.Fatalf("first host process slot was rejected: %v", err)
	}
	if err := reserveSharedVolumeCacheBudget("att_slot_one"); err != nil {
		t.Fatalf("existing attachment could not reclaim its restart slot: %v", err)
	}
	if err := reserveSharedVolumeCacheBudget("att_slot_two"); err == nil || !strings.Contains(err.Error(), "host attachment limit=1") {
		t.Fatalf("second process slot was not rejected explicitly: %v", err)
	}
}
