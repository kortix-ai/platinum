package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

const (
	sharedVolumeMemoryPerAttachmentSlot = int64(8 << 30)
	sharedVolumeMinAttachmentSlots      = 1
	sharedVolumeMaxAttachmentSlots      = 32
)

// sharedVolumeAttachmentLimitForMemory keeps aggregate rclone MemoryMax below
// roughly 6.25% of host RAM (512 MiB per process for each 8 GiB slot). The
// pt-vms.slice aggregate limit remains the last-resort fleet fence; this gate
// prevents one beta organization from reaching it merely by multiplying
// otherwise-valid attachments.
func sharedVolumeAttachmentLimitForMemory(totalBytes int64) int {
	limit := int(totalBytes / sharedVolumeMemoryPerAttachmentSlot)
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
