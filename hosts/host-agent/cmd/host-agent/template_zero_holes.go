package main

import (
	"fmt"
	"log"
	"path/filepath"
	"time"
)

// ZERO PAGES OUT OF A TEMPLATE'S MEMORY IMAGE (the template.snapshot payload's
// zeroHoles: the control plane's flags.template_zero_holes, or an org's
// templateZeroHoles; off by default).
//
// Every restore of a stateful template copies the image's data into its guest:
// CH's prefault thread (patches 0004/0007) reads each data page of
// memory-ranges and installs it with UFFDIO_COPY, skipping only holes. A
// template builder boots without the free-page-reporting balloon (snapshot.go
// prepTemplateGuest), so the image holds every page its guest ever wrote, and
// a good part of that is zeros: the 64 MiB the snapshot prep touches and frees,
// the control agent's mlocked, never-written memory, pages the guest kernel
// zeroed and handed out. Prod us-node1's node22-us image (2026-12-15, read
// only): 110,080 data pages, 51,555 of them all zeros (47%), 44,575 of those in
// runs of 16 pages or more. Each restore copies them all, in a c100 burst
// beside 50 others: the prefault was ~44% of a restored VM's CPU there
// (uffd-prefault 336 ms of 770 ms per VM, tti-split11 2026-12-14).
//
// A hole reads as zeros, so punching a run of all-zero pages leaves the image
// reading back byte for byte the same, and CH already serves holes the way the
// guest expects (0004): the prefault skips them, a fault on one during the
// restore copies the zeros a read of the hole returns, and after "prefault done"
// the kernel hands the guest a fresh zero page on first touch. A page the guest
// never touches is never allocated on the host at all.
//
// Only runs of zeroHolesMinRunPages or more are punched, so the image keeps a
// few hundred data extents (the prefault reads extent by extent with
// SEEK_DATA/SEEK_HOLE, and every extent is one more of those). It runs once, at
// the capture, before meta.json makes the image visible: no restore can read it
// yet, and the wake-up list a later restore records (template_hot.go) is named
// by the punched image. Bounded by zeroHolesBudget; a pass cut short or a file
// system without hole punching leaves the image as it is, or partly punched,
// and either reads back the same. No fsync: a punch that a crash loses leaves
// the zeros on disk, which read back the same too. Never fails the capture.

const (
	// zeroHolesMinRunPages is the shortest all-zero run punched: 64 KiB. On
	// node22-us it keeps 86% of the zero pages and makes ~376 extents of 4.
	zeroHolesMinRunPages = 16
	// zeroHolesBudget bounds the pass, which runs inside the template.snapshot
	// command the control plane waits 180 s for (seedBaker.ts), and an 8 GiB
	// capture already takes 70-90 s of that. A 1 GiB node22 image (324 MiB of
	// data, freshly written, so its pages dirty) took 0.11 s on a Dev host's
	// XFS (2026-12-15): ~0.3 s per GiB of data.
	zeroHolesBudget = 20 * time.Second
	zeroHolesPage   = 4096
)

// zeroHolesResult is what one pass over an image did.
type zeroHolesResult struct {
	DataPages, PunchedPages, Runs int64
	Partial                       bool // the budget ran out before the end
}

// punchTemplateZeroHoles punches the all-zero page runs of snapDir's
// memory-ranges and logs what it did. Never fails the capture.
func punchTemplateZeroHoles(templateName, snapDir string) {
	start := time.Now()
	res, err := punchZeroPageRuns(filepath.Join(snapDir, "memory-ranges"), zeroHolesMinRunPages, start.Add(zeroHolesBudget))
	if err != nil {
		log.Printf("[host-agent] template-zero-holes %s: %v; the rest of the image keeps its zero pages (punched=%d before it)", templateName, err, res.PunchedPages)
		return
	}
	log.Printf("[perf] template-zero-holes %s punched=%d of data=%d pages (%s) runs=%d min_run=%d took=%dms%s",
		templateName, res.PunchedPages, res.DataPages, zeroHolesMiB(res.PunchedPages, res.DataPages), res.Runs,
		zeroHolesMinRunPages, time.Since(start).Milliseconds(), map[bool]string{true: " partial", false: ""}[res.Partial])
}

func zeroHolesMiB(punched, data int64) string {
	return fmt.Sprintf("%d of %d MiB", punched*zeroHolesPage>>20, data*zeroHolesPage>>20)
}
