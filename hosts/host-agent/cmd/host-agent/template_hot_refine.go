package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

// A TEMPLATE'S WAKE-UP LIST, REFINED (restore_clone's hotRefine; the control
// plane's flags.template_hot_refine; 0, the default, is off).
//
// The list a template's first warm restore records (template_hot.go) holds the
// pages that restore faulted on. Every later restore replays it, and still
// faults on the pages the recording restore never touched before its prefault
// reached them: Prod us-node1 (EPYC 7452, 2026-12-16, bench-lab browser
// restores of a 24,484-page list, bpftrace on handle_userfault), 7,246-8,085
// data pages and 234-353 holes per restore, each a round trip to CH's handler
// thread while Chromium starts (32-64 us per nested page fault against 2-4 us
// for a page already installed: ~13k such faults, about 600 ms of vCPU time per
// restore). Those misses are the same pages from one restore to the next
// (78-92% shared pairwise); the union of one restore's misses covers 84% of the
// next one's, of three 96%.
//
// So, with hotRefine N, up to N restores of an image that already has a list
// also ask CH to record (patch 0012 writes that session's faults alone: with a
// list replayed, its misses), and the collector appends the misses the list
// does not hold yet to the list, in the order they were touched, up to CH's cap.
// The list's head, which CH installs before the guest runs (patch 0010's first
// 16,384 pages), is left as it was: the misses join its tail, which CH replays
// ahead of the prefault sweep (0008) while the guest starts. A refining restore
// is otherwise a replaying one; like a recording one it serves no holes
// natively (holes_native.go), so the holes it faults on are recorded too.
//
// Bounds and accounting as for the first recording: one recording per image at
// a time (the same in-flight key), the image must be warm, and N refinements
// per image per host, counted on disk (memory-hot.<identity>.refines) and given
// back when the clone is torn down before its prefault is done. A re-bake gives
// the image a new identity: its count and list start over. Never fails a
// restore.

// templateHotRefineMax caps the control plane's hotRefine.
const templateHotRefineMax = 8

func templateHotRefinesPath(snapDir, id string) string {
	return filepath.Join(snapDir, templateHotPrefix+id+".refines")
}

// templateHotRefine is run right after templateHotPrepare: when that restore
// replays its image's list and the command asks for refinement (refine > 0),
// it also asks CH to record. It returns step with Refine set when it did.
func templateHotRefine(sandboxID, snapDir, cloneSnapDir, jailDir string, step templateHotStep, refine int) templateHotStep {
	if refine <= 0 || step.Mode != "replay" {
		return step
	}
	if refine > templateHotRefineMax {
		refine = templateHotRefineMax
	}
	// Logged when it records, or when it could not for another reason than the
	// image's refinements being spent or taken (every later restore, quietly).
	switch why := templateHotRefineStart(sandboxID, snapDir, cloneSnapDir, jailDir, refine); why {
	case "":
		step.Refine = true
		log.Printf("[perf] %s template-hot %s refine recording", sandboxID, filepath.Base(snapDir))
	case "refinements spent", "recording", "ch cannot record":
	default:
		log.Printf("[perf] %s template-hot %s refine skipped(%s)", sandboxID, filepath.Base(snapDir), why)
	}
	return step
}

func templateHotRefineStart(sandboxID, snapDir, cloneSnapDir, jailDir string, refine int) string {
	if !chHasTemplateHotRecord() {
		return "ch cannot record"
	}
	id, err := templateHotIdentity(snapDir)
	if err != nil {
		return "no identity"
	}
	listPath := templateHotListPath(snapDir, id)
	countPath := templateHotRefinesPath(snapDir, id)
	// The list this restore replayed must be this image's: a re-bake between templateHotPrepare and here gives the
	// image another identity, which has no list yet (its first restore records one; nothing to refine).
	if _, err := os.Lstat(listPath); err != nil {
		return "no list"
	}
	// The cheap refusals first (templateHotPrepareTemplate's order): a recording image, spent refinements.
	templateHotInFlight.Lock()
	busy := templateHotInFlight.m[listPath]
	templateHotInFlight.Unlock()
	if busy {
		return "recording"
	}
	if n, ok := readAttempts(countPath); !ok || n >= refine {
		return "refinements spent"
	}
	if r := templateHotResidency(snapDir); r >= 0 && r < templateHotWarmFrac {
		return "image cold"
	}
	templateHotInFlight.Lock()
	defer templateHotInFlight.Unlock()
	if templateHotInFlight.m[listPath] {
		return "recording"
	}
	n, ok := readAttempts(countPath)
	if !ok || n >= refine {
		return "refinements spent"
	}
	if err := replaceFile(countPath, []byte(strconv.Itoa(n+1))); err != nil {
		return "count not writable"
	}
	if err := writeNewFile(filepath.Join(cloneSnapDir, templateHotRecordFile), nil); err != nil {
		return "record not writable"
	}
	r := &templateHotRecording{
		sandboxID: sandboxID, snapDir: snapDir, id: id, jailDir: jailDir,
		deadline: time.Now().Add(templateHotRecordWait()), refine: true,
	}
	templateHotInFlight.m[listPath] = true
	templateHotInFlight.byJail[jailDir] = r
	templateHotStartCollector(r)
	return ""
}

// mergeHotMisses is list with every page of misses it does not hold yet
// appended, in misses' order, at most max pages in all.
func mergeHotMisses(list, misses []uint64, max int) (merged []uint64, added int) {
	have := make(map[uint64]bool, len(list)+len(misses))
	merged = make([]uint64, 0, len(list)+len(misses))
	for _, p := range list {
		if len(merged) >= max {
			break
		}
		if !have[p] {
			have[p] = true
			merged = append(merged, p)
		}
	}
	for _, p := range misses {
		if len(merged) >= max {
			break
		}
		if !have[p] {
			have[p] = true
			merged = append(merged, p)
			added++
		}
	}
	return merged, added
}

// keepRefined appends a refining session's misses to the image's list. The list
// must still be the one of the image the session restored from.
func (r *templateHotRecording) keepRefined(misses []uint64) (added, total int, err error) {
	listPath := templateHotListPath(r.snapDir, r.id)
	data, err := readNoFollow(listPath, hotRecordMaxBytes)
	if err != nil {
		return 0, 0, fmt.Errorf("the list to refine: %w", err)
	}
	list, err := parseHotPages(data)
	if err != nil {
		return 0, 0, fmt.Errorf("the list to refine: %w", err)
	}
	merged, added := mergeHotMisses(list, misses, templateHotMaxPages())
	if added == 0 {
		removeHotRecord(r.jailDir)
		return 0, len(merged), nil
	}
	if err := r.keep(merged); err != nil {
		return 0, 0, err
	}
	return added, len(merged), nil
}

// refundTemplateHotRefine gives back a refinement whose clone ended it.
func refundTemplateHotRefine(snapDir, id string) {
	templateHotInFlight.Lock()
	defer templateHotInFlight.Unlock()
	p := templateHotRefinesPath(snapDir, id)
	if n, ok := readAttempts(p); ok && n > 0 {
		_ = replaceFile(p, []byte(strconv.Itoa(n-1)))
	}
}

// errHotEmpty: a record of no pages, which a refining session writes when it
// missed nothing.
var errHotEmpty = errors.New("memory-hot: no pages")

// parseHotRecordEmpty is errHotEmpty for a record of exactly the header and a
// count of 0, nil for anything else.
func parseHotRecordEmpty(data []byte) error {
	if len(data) == 16 && string(data[:8]) == templateHotMagic {
		for _, c := range data[8:16] {
			if c != 0 {
				return nil
			}
		}
		return errHotEmpty
	}
	return nil
}
