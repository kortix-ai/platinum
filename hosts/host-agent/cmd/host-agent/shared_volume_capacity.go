package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

const (
	sharedVolumeRcloneMemoryMaxMiB       = int64(512)
	sharedVolumeVirtiofsdMemoryMaxMiB    = int64(512)
	sharedVolumeHelperMemoryBudgetFactor = int64(16)
	sharedVolumeMemoryPerAttachmentSlot  = (sharedVolumeRcloneMemoryMaxMiB + sharedVolumeVirtiofsdMemoryMaxMiB) * (1 << 20) * sharedVolumeHelperMemoryBudgetFactor
	// Linux MemTotal excludes firmware/kernel-reserved memory. On nominal 32 GiB
	// metal that routinely reports about 30.4 GiB, raw floor(total/16 GiB) loses
	// the second 1 GiB helper slot solely to accounting overhead. Bound the
	// admission calculation (not any helper MemoryMax) by a small fixed slack.
	// At the earliest new boundary (30 GiB -> two slots), helpers remain capped
	// at 2 GiB / 30 GiB = 6.67% of actual reported memory.
	sharedVolumeHostMemoryAccountingSlackBytes = int64(2 << 30)
	sharedVolumeMinAttachmentSlots             = 1
	sharedVolumeMaxAttachmentSlots             = 32
)

// sharedVolumeAttachmentLimitForMemory keeps aggregate helper MemoryMax below
// roughly 6.25% of host RAM. Each attachment owns a 512 MiB rclone and a
// 512 MiB Shared-only virtiofsd, so one slot requires 16 GiB of host RAM. The
// pt-vms.slice aggregate limit remains the last-resort fleet fence; this gate
// prevents one beta organization from reaching it merely by multiplying
// otherwise-valid attachments.
func sharedVolumeAttachmentLimitForMemory(totalBytes int64) int {
	accountedBytes := totalBytes
	if accountedBytes > 0 {
		// Clamp addition at MaxInt64: malformed/absurd meminfo must not wrap into
		// a negative value that accidentally changes capacity admission.
		if accountedBytes > (1<<63-1)-sharedVolumeHostMemoryAccountingSlackBytes {
			accountedBytes = 1<<63 - 1
		} else {
			accountedBytes += sharedVolumeHostMemoryAccountingSlackBytes
		}
	}
	limit := int(accountedBytes / sharedVolumeMemoryPerAttachmentSlot)
	if limit < sharedVolumeMinAttachmentSlots {
		return sharedVolumeMinAttachmentSlots
	}
	if limit > sharedVolumeMaxAttachmentSlots {
		return sharedVolumeMaxAttachmentSlots
	}
	return limit
}

func detectSharedVolumeHostAttachmentLimit() int {
	data, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return sharedVolumeMinAttachmentSlots
	}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 || fields[0] != "MemTotal:" {
			continue
		}
		kib, parseErr := strconv.ParseInt(fields[1], 10, 64)
		if parseErr != nil || kib <= 0 || kib > (1<<63-1)/1024 {
			return sharedVolumeMinAttachmentSlots
		}
		return sharedVolumeAttachmentLimitForMemory(kib * 1024)
	}
	return sharedVolumeMinAttachmentSlots
}

var sharedVolumeHostAttachmentLimit = detectSharedVolumeHostAttachmentLimit

func sharedVolumeAttachmentCapacityError(limit, reserved int) error {
	return fmt.Errorf("shared-volume process admission denied: host attachment limit=%d reserved_attachments=%d", limit, reserved)
}
