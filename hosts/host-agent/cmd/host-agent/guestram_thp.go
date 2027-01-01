package main

// Huge pages for guest RAM (PT_GUEST_RAM_THP=1). Guest RAM is a shared memfd,
// and with the kernel's default shmem_enabled=never CH's thp=on gets 4 KiB
// pages: a guest's boot faults its memory in 4 KiB at a time, ~40-55 ms per GB
// of guest RAM on prod (2026-10-29: 1 GB guests ready in 635 ms, 16 GB in
// 1,259 ms). shmem_enabled=advise lets CH's MADV_HUGEPAGE take 2 MiB pages.
// defrag=defer keeps a huge-page miss from compacting inline: with the default
// madvise an 8 GB boot stalled 5.5-6.2 s in direct compaction on dev.
//
// Dev A/B (8 GB guest, CH 0001-0008, 3 vs 4 cycles): boot 1,209-1,291 ms ->
// 755-811 ms, teardown 253-306 -> 125-138 ms; snapshot write, memory image
// size (+1%), resume guest_ready and host RSS (+2%) unchanged; memory intact
// across every on-demand restore.
//
// Off unless the flag is set, and never reverted here: the kernel's defaults
// come back on the next boot. Run once at host-agent startup.

import (
	"log"
	"os"
	"path/filepath"
	"strings"
)

// thpRoot is /sys/kernel/mm/transparent_hugepage (replaced in tests).
var thpRoot = "/sys/kernel/mm/transparent_hugepage"

func tuneGuestRAMHugePages() {
	if strings.TrimSpace(os.Getenv("PT_GUEST_RAM_THP")) != "1" {
		return
	}
	for _, w := range []struct{ file, val string }{{"shmem_enabled", "advise"}, {"defrag", "defer"}} {
		if err := os.WriteFile(filepath.Join(thpRoot, w.file), []byte(w.val), 0o644); err != nil {
			log.Printf("[host-agent] guest RAM huge pages: write %s=%s: %v", w.file, w.val, err)
			return
		}
	}
	log.Printf("[host-agent] guest RAM huge pages on (PT_GUEST_RAM_THP=1: shmem_enabled=advise defrag=defer)")
}
