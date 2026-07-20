package main

// KSM (Kernel Same-page Merging) tuning. Without this, the kernel KSM
// daemon scans only 100 pages/sec which never keeps up with our spawn
// rate — page-sharing across CoW-restored sandboxes was the cardinal
// reason warm-pool restores fit so many VMs into 64 GiB. 2000 pages/scan
// + 20 ms sleep gives us ≈100 k pages/sec scanning, which catches up
// with a 50-VM pool refill in ~30 s.
//
// Run once at host-agent startup.

import (
	"log"
	"os"
)

func tuneKSM() {
	writes := map[string]string{
		"/sys/kernel/mm/ksm/run":                "1",
		"/sys/kernel/mm/ksm/pages_to_scan":      "2000",
		"/sys/kernel/mm/ksm/sleep_millisecs":    "20",
		"/sys/kernel/mm/ksm/merge_across_nodes": "1",
	}
	for path, val := range writes {
		_ = os.WriteFile(path, []byte(val), 0644)
	}
	log.Printf("[host-agent] KSM tuned (pages_to_scan=2000, sleep=20ms)")
}
