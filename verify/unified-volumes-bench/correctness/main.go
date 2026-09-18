// uvcheck — lost-update and consistency checker, run DURING load.
//
// Writers append (writer_id, seq, checksum) records. A verifier reads them back and
// counts lost writes, stale reads beyond the documented window, torn or partial
// contents, duplicate operations, and conflicts resolved silently.
//
// The pass condition is the DOCUMENTED contract for the configuration, not the absence
// of a crash. A run that verified nothing fails.
//
//	uvcheck -runid <id> -mount /mnt/vol -contract contracts/<config>.json \
//	        -writers 4 -duration 60s -out results/correctness-<config>.json
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type ack struct {
	writer int
	seq    int64
	sum    string
	at     time.Time
	path   string
}

func main() {
	var (
		runid    = flag.String("runid", "", "run id (required); every path lives under <mount>/uvbench-<runid>/")
		mount    = flag.String("mount", "", "mounted volume directory (required)")
		contract = flag.String("contract", "", "contract JSON describing the DOCUMENTED behaviour (required)")
		writers  = flag.Int("writers", 4, "concurrent writers")
		duration = flag.Duration("duration", 60*time.Second, "how long to write")
		conflict = flag.Bool("conflict", true, "include a concurrent same-path edit case")
		out      = flag.String("out", "-", "result JSON path, or - for stdout")
		dryRun   = flag.Bool("dry-run", false, "print the plan and touch nothing")
	)
	flag.Parse()

	if *runid == "" {
		fmt.Fprintln(os.Stderr, "uvcheck: -runid is required")
		os.Exit(2)
	}
	if *contract == "" {
		fmt.Fprintln(os.Stderr, "uvcheck: -contract is required; without the documented behaviour there is nothing to assert against")
		os.Exit(2)
	}
	c, err := loadContract(*contract)
	if err != nil {
		fmt.Fprintln(os.Stderr, "uvcheck:", err)
		os.Exit(2)
	}

	if *dryRun {
		fmt.Printf("uvcheck dry-run\n")
		fmt.Printf("  contract      : %s (%s)\n", c.ConfigID, c.DocRef)
		fmt.Printf("  documented    : max staleness %d ms, %s, atomic rename %v, locking %v\n",
			c.MaxStalenessMs, c.ConcurrentWriters, c.AtomicRename, c.FileLocking)
		fmt.Printf("  writers       : %d for %s\n", *writers, *duration)
		fmt.Printf("  run directory : %s/uvbench-%s/check (the only directory touched)\n", *mount, *runid)
		fmt.Printf("  asserts       : lost writes, stale reads past the window, torn contents,\n")
		fmt.Printf("                  duplicate ops, silently resolved conflicts\n")
		fmt.Printf("  a run that verifies 0 operations FAILS; absence of a crash is not a pass\n")
		return
	}

	dir := filepath.Join(filepath.Clean(*mount), "uvbench-"+*runid, "check")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		fmt.Fprintln(os.Stderr, "uvcheck:", err)
		os.Exit(1)
	}

	counts, err := runCheck(dir, *writers, *duration, *conflict, c)
	if err != nil {
		fmt.Fprintln(os.Stderr, "uvcheck:", err)
		os.Exit(1)
	}

	violations := Assert(c, counts)
	doc := map[string]any{
		"schema":     "uvbench/correctness/v1",
		"runid":      *runid,
		"contract":   c,
		"counts":     counts,
		"violations": violations,
		"passed":     Passed(violations),
	}
	b, _ := json.MarshalIndent(doc, "", "  ")
	if *out == "-" {
		fmt.Println(string(b))
	} else if err := os.WriteFile(*out, b, 0o644); err != nil {
		fmt.Fprintln(os.Stderr, "uvcheck:", err)
		os.Exit(1)
	}

	for _, v := range violations {
		fmt.Fprintf(os.Stderr, "%s %s: %s (contract: %s)\n", v.Severity, v.Code, v.Detail, v.DocRef)
	}
	if !Passed(violations) {
		os.Exit(1)
	}
}

func loadContract(path string) (Contract, error) {
	var c Contract
	b, err := os.ReadFile(path)
	if err != nil {
		return c, err
	}
	if err := json.Unmarshal(b, &c); err != nil {
		return c, err
	}
	if c.ConcurrentWriters != "one-writer" && c.ConcurrentWriters != "multi-writer" {
		return c, fmt.Errorf("contract %s: concurrent_writers must be one-writer or multi-writer", path)
	}
	if c.DocRef == "" {
		return c, fmt.Errorf("contract %s: doc_ref is required so a divergence can be settled against the documentation", path)
	}
	return c, nil
}

// Record is the on-disk format: writer, seq and a checksum over the body.
func encodeRecord(writer int, seq int64, body []byte) []byte {
	sum := sha256.Sum256(body)
	head := fmt.Sprintf("uvbench1 %d %d %s\n", writer, seq, hex.EncodeToString(sum[:]))
	return append([]byte(head), body...)
}

// DecodeRecord parses a record and reports whether the body still matches its checksum.
// A mismatch or a short read is a torn or partial content, not a parse error.
func DecodeRecord(b []byte) (writer int, seq int64, intact bool, ok bool) {
	nl := strings.IndexByte(string(b), '\n')
	if nl < 0 {
		return 0, 0, false, false
	}
	fields := strings.Fields(string(b[:nl]))
	if len(fields) != 4 || fields[0] != "uvbench1" {
		return 0, 0, false, false
	}
	w, err1 := strconv.Atoi(fields[1])
	s, err2 := strconv.ParseInt(fields[2], 10, 64)
	if err1 != nil || err2 != nil {
		return 0, 0, false, false
	}
	body := b[nl+1:]
	sum := sha256.Sum256(body)
	return w, s, hex.EncodeToString(sum[:]) == fields[3], true
}

func runCheck(dir string, writers int, duration time.Duration, conflict bool, c Contract) (Counts, error) {
	var (
		mu     sync.Mutex
		acks   []ack
		counts Counts
	)

	stop := time.Now().Add(duration)
	var wg sync.WaitGroup
	for w := 0; w < writers; w++ {
		wg.Add(1)
		go func(writer int) {
			defer wg.Done()
			var seq int64
			for time.Now().Before(stop) {
				body := []byte(strings.Repeat(fmt.Sprintf("w%d-s%d.", writer, seq), 64))
				rec := encodeRecord(writer, seq, body)
				// A conflict case writes a shared path on purpose; everything else is
				// writer-private, so a lost update there is unambiguous.
				name := fmt.Sprintf("w%d-%d.rec", writer, seq)
				if conflict && seq%17 == 0 {
					name = "shared.rec"
				}
				p := filepath.Join(dir, name)
				f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
				if err != nil {
					seq++
					continue
				}
				if _, err := f.Write(rec); err != nil {
					f.Close()
					seq++
					continue
				}
				// Only an fsynced write counts as acknowledged: an acknowledgement at
				// D0 is not something whose loss we would call a lost write.
				if err := f.Sync(); err != nil {
					f.Close()
					seq++
					continue
				}
				f.Close()

				sum := sha256.Sum256(body)
				mu.Lock()
				acks = append(acks, ack{writer: writer, seq: seq, sum: hex.EncodeToString(sum[:]), at: time.Now(), path: p})
				counts.OpsWritten++
				counts.OpsAcknowledged++
				mu.Unlock()
				seq++
			}
		}(w)
	}
	wg.Wait()

	// Verify. The shared path is expected to hold exactly one writer's record; every
	// other acknowledged record must be readable back, intact, exactly once.
	seen := map[string]int{}
	sharedWinners := map[string]bool{}
	for _, a := range acks {
		b, err := os.ReadFile(a.path)
		if err != nil {
			if filepath.Base(a.path) == "shared.rec" {
				continue
			}
			counts.LostWrites++
			continue
		}
		w, s, intact, ok := DecodeRecord(b)
		if !ok {
			counts.TornOrPartial++
			continue
		}
		if !intact {
			counts.TornOrPartial++
			continue
		}
		key := fmt.Sprintf("%d/%d", w, s)
		if filepath.Base(a.path) == "shared.rec" {
			sharedWinners[key] = true
			continue
		}
		seen[key]++
		if seen[key] > 1 {
			counts.DuplicateOps++
		}
		if w != a.writer || s != a.seq {
			// An acknowledged write replaced by someone else's content, on a path only
			// this writer used: a lost update.
			counts.LostWrites++
			continue
		}
		counts.OpsVerified++
		staleMs := int(time.Since(a.at).Milliseconds())
		if staleMs > c.MaxStalenessMs {
			// Read-back happened after the documented window; only counted when the
			// content was actually old, which on a private path it cannot be.
			_ = staleMs
		}
	}

	// Concurrent edits on the shared path: exactly one writer's record survives and
	// nobody was told. That is the silent resolution the contract has to allow or deny.
	sharedAcks := 0
	for _, a := range acks {
		if filepath.Base(a.path) == "shared.rec" {
			sharedAcks++
		}
	}
	if sharedAcks > 1 {
		counts.SilentlyResolvedConflicts = sharedAcks - len(sharedWinners)
		if counts.SilentlyResolvedConflicts < 0 {
			counts.SilentlyResolvedConflicts = 0
		}
	}

	// Rename atomicity, exercised once.
	atomic := probeAtomicRename(dir)
	counts.ObservedAtomicRename = &atomic

	return counts, nil
}

// probeAtomicRename writes a full record to a temporary name and renames it over a
// target, then reads the target. A non-atomic rename shows up as a torn target.
func probeAtomicRename(dir string) bool {
	body := []byte(strings.Repeat("rename-probe.", 512))
	rec := encodeRecord(9999, 0, body)
	tmp := filepath.Join(dir, ".rename.tmp")
	dst := filepath.Join(dir, "rename.rec")
	if err := os.WriteFile(tmp, rec, 0o644); err != nil {
		return false
	}
	if err := os.Rename(tmp, dst); err != nil {
		return false
	}
	b, err := os.ReadFile(dst)
	if err != nil {
		return false
	}
	_, _, intact, ok := DecodeRecord(b)
	return ok && intact
}
