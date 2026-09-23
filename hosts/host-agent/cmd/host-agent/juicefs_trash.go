package main

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// JuiceFS Trash: the declared retention, and why it is declared here.
//
// JuiceFS CE moves an unlinked file (and an removed directory) into a single,
// FILESYSTEM-WIDE `.trash` tree instead of freeing its blocks. That tree lives
// at the root of the mount, OUTSIDE every tenant volume's directory quota:
//
//	/orgs/<org>/volumes/<vol>/live   <- the quota boundary (juicefsInternalPath)
//	/.trash/<YYYY-MM-DD-HH>/...      <- where a tenant `rm` actually puts bytes
//
// The host agent's own destructive paths already bypass this: every one of them
// goes through `juicefs rmr --skip-trash` (juicefs_confinement_linux.go). A
// tenant `rm` inside a guest does not, and cannot — it is an ordinary unlink
// through virtio-fs and then FUSE.
//
// So until this file existed, deleted tenant bytes were retained for
// `TrashDays` days, counted against no quota, reported by no usage surface, and
// billed at nothing. The retention was whatever JuiceFS CE's built-in default
// happened to be (1 day) because `juicefs format` was called without
// `--trash-days` and `juicefs config --trash-days` was never called at all.
// Measured on the two-host development rig: 3.5 GiB in `.trash` against volumes
// of 1-5 GiB each, and at one point 51% of every byte the filesystem was using.
//
// THE VALUE, AND THE REASONING.
//
// juicefsTrashRetentionDaysDefault is ONE day, which is numerically the same as
// the JuiceFS default it replaces. That is deliberate and it is not a no-op:
//
//   - One day is a real choice, not an inherited one. A tenant `rm` inside a
//     sandbox is the single case trash can still catch — the agent's own
//     deletes skip it — and an accidental `rm -rf` in a dev sandbox is a real,
//     common, recoverable mistake. One day is long enough for a human to
//     notice within a working session and short enough that the reservoir is
//     bounded at one day of one tenant's write bandwidth.
//   - Zero was considered and rejected HERE, not by omission. Zero makes quota
//     exact and removes the accounting hole completely, and there is a strong
//     case for it: no product surface exposes trash, so today nobody can
//     actually recover from it without a root shell on a host. But `juicefs
//     config --trash-days 0` also EMPTIES the existing trash on the spot, for
//     every org at once, and turning a filesystem-wide recovery window off is
//     not a change that should ride in on a bug fix. It is a product decision
//     with an operator gate (PT_JUICEFS_TRASH_DAYS + the apply flag below), and
//     this code makes it one line of configuration instead of a code change.
//   - Anything above the max below is refused. The reservoir scales linearly
//     with retention: at a sustained 10 MiB/s write-delete loop one 1 GiB
//     volume pins ~840 GiB of object storage per day of retention. Thirty days
//     of that is not a retention policy, it is an outage.
//
// WHAT IS DELIBERATELY NOT HERE: this value is not part of
// juicefsConfigFingerprint. The fingerprint is the storage-identity contract
// between every host and the control plane; folding a retention policy into it
// would fence the entire fleet out of scheduling the moment an operator edited
// one number, for a setting that has no bearing on whether two hosts are
// looking at the same filesystem.
const (
	juicefsTrashRetentionDaysDefault = int64(1)
	juicefsTrashRetentionDaysMax     = int64(30)
	// The hour-bucket name format JuiceFS CE uses under `.trash`
	// (`time.Now().UTC().Format("2006-01-02-15")` in pkg/meta/base.go).
	juicefsTrashBucketLayout = "2006-01-02-15"
	juicefsTrashDirName      = ".trash"
	// A census of hour buckets is bounded even though it should never need to
	// be: retention is capped at 30 days, so 24*30+2 = 722 is the ceiling a
	// correct filesystem can produce. Reading more than this means something is
	// wrong with the filesystem, not that we should walk it.
	juicefsTrashBucketCensusMax = 4096
	// How often the observation is refreshed. Trash is a slow-moving capacity
	// figure, not a lifecycle signal, and the heartbeat is every five seconds:
	// measuring on the beat would put two metadata round-trips per host into
	// the hot path for a number that cannot usefully change that fast.
	juicefsTrashRefreshInterval = 5 * time.Minute
	// Hard ceiling on one measurement. `summary` is run NON-strict (see
	// juicefsTrashSummaryRow) so it should cost O(hour buckets), but a bound
	// is what makes that a promise rather than a hope.
	juicefsTrashMeasureTimeout = 30 * time.Second
	// Backoff after a measurement that produced nothing. A measurement that
	// keeps failing is usually failing because it keeps TIMING OUT, and a
	// timeout means the filesystem already did up to 30 s of metadata work for
	// no answer. Retrying that every five minutes on every host, forever, is
	// the telemetry becoming the load — which is the exact failure mode this
	// gauge exists to catch someone else causing.
	juicefsTrashFailureBackoff = 30 * time.Minute
)

// juicefsTrashRetentionDays is the DECLARED retention: what this fleet says the
// filesystem's TrashDays should be. It is not proof of what the filesystem
// actually has — juicefsFilesystemTrashDays reads that — and the gap between
// the two is the thing an operator most wants to see.
func juicefsTrashRetentionDays() (int64, error) {
	raw := strings.TrimSpace(os.Getenv("PT_JUICEFS_TRASH_DAYS"))
	if raw == "" {
		return juicefsTrashRetentionDaysDefault, nil
	}
	days, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || days < 0 || days > juicefsTrashRetentionDaysMax {
		return 0, errors.New("PT_JUICEFS_TRASH_DAYS must be an integer between 0 and 30")
	}
	return days, nil
}

func juicefsTrashDir(c juicefsConfig) string {
	return filepath.Join(c.MountRoot, juicefsTrashDirName)
}

// juicefsTrashObservation is a filesystem-wide capacity figure. It is
// DELIBERATELY not per volume and not per organization; see
// juicefsTrashAttributionVerdict for why inventing that number would be worse
// than not having it.
type juicefsTrashObservation struct {
	// Measured distinguishes "this filesystem is holding zero trashed bytes"
	// from "this host could not find out". Every consumer must project the
	// second as unavailable, never as zero: a silent zero is exactly how the
	// old behaviour read, and reading like health is what let 3.5 GiB
	// accumulate unnoticed.
	Measured bool
	// Present is false when `.trash` does not exist at all, which is what a
	// filesystem formatted with --trash-days 0 looks like. That IS a measured
	// zero, not a failure.
	Present bool
	Bytes   int64
	Inodes  int64
	// Buckets is the number of `YYYY-MM-DD-HH` directories currently under
	// `.trash`, and OldestBucketAgeHours the age of the oldest parseable one.
	// Together they are the cheap growth/retention signal: a bucket count well
	// above 24*TrashDays+2 means cleanup is not keeping up.
	Buckets              int64
	OldestBucketAgeHours int64
	OldestBucketKnown    bool
	// DeclaredRetentionDays is this host's declared policy;
	// ObservedRetentionDays is what `juicefs config` says the filesystem is
	// actually running. ObservedRetentionKnown is false when that read failed.
	DeclaredRetentionDays  int64
	ObservedRetentionDays  int64
	ObservedRetentionKnown bool
	ObservedAt             time.Time
}

// juicefsTrashSummaryRow is juicefsSummaryRow's non-strict twin, and the
// difference is the whole reason this function exists rather than reusing it.
//
// `--strict` walks every entry. On a tenant volume that is bounded by the
// tenant's own inode quota, which is why the usage path can afford it. `.trash`
// has NO quota — that is the defect — so its entry count is bounded only by how
// many files every tenant on the filesystem has ever deleted inside the
// retention window. A strict walk there is an unbounded metadata read whose
// cost an unprivileged tenant controls directly: delete a million files and the
// host agent's own telemetry becomes the load. Non-strict reads JuiceFS's
// maintained per-directory stats instead, so the cost is O(hour buckets).
//
// The trade is that the figure is JuiceFS's own accounting rather than a
// re-count. That is the right trade for an operator capacity gauge and it would
// be the wrong trade for a billable number — which is one more reason this
// figure is not wired into billing.
func juicefsTrashSummaryRow(c juicefsConfig, path string) ([]string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), juicefsTrashMeasureTimeout)
	defer cancel()
	out, err := juicefsCommand(ctx, c, "summary", "--csv", "--depth", "0", path)
	if err != nil {
		return nil, err
	}
	rows, err := csv.NewReader(strings.NewReader(string(out))).ReadAll()
	if err != nil || len(rows) != 2 || len(rows[1]) != 4 {
		return nil, errors.New("invalid JuiceFS trash summary")
	}
	return rows[1][1:], nil
}

// juicefsFilesystemTrashDays reads the LIVE retention out of the filesystem's
// own format record. Only the single integer is parsed; the rest of that JSON
// carries the bucket, endpoint and metadata coordinates and must never be
// logged, persisted, or put on a heartbeat.
func juicefsFilesystemTrashDays(c juicefsConfig) (int64, error) {
	ctx, cancel := context.WithTimeout(context.Background(), juicefsTrashMeasureTimeout)
	defer cancel()
	out, err := juicefsCommand(ctx, c, "config", c.MetaURL)
	if err != nil {
		return 0, err
	}
	var format struct {
		TrashDays *int64 `json:"TrashDays"`
	}
	if err := json.Unmarshal(out, &format); err != nil || format.TrashDays == nil {
		return 0, errors.New("JuiceFS filesystem format did not report a trash retention")
	}
	if *format.TrashDays < 0 || *format.TrashDays > int64(juicefsMetricsMaxCounter) {
		return 0, errors.New("JuiceFS filesystem reported an invalid trash retention")
	}
	return *format.TrashDays, nil
}

// juicefsTrashBucketCensus lists the hour buckets without reading any entry
// inside one. Bucket NAMES are dates, never tenant data, and nothing derived
// from an entry name leaves this function.
func juicefsTrashBucketCensus(dir string, now time.Time) (buckets int64, oldestAgeHours int64, oldestKnown bool, err error) {
	f, err := os.Open(dir)
	if err != nil {
		return 0, 0, false, err
	}
	defer f.Close()
	names, err := f.Readdirnames(juicefsTrashBucketCensusMax)
	if err != nil && len(names) == 0 {
		// io.EOF on an empty trash is not a failure: there are zero buckets.
		if errors.Is(err, os.ErrClosed) {
			return 0, 0, false, err
		}
		names = nil
	}
	var oldest time.Time
	for _, name := range names {
		buckets++
		at, parseErr := time.ParseInLocation(juicefsTrashBucketLayout, name, time.UTC)
		if parseErr != nil {
			// JuiceFS also keeps non-bucket entries here in some versions.
			// Count them so the census is honest about what is present, but
			// never let one drive the age.
			continue
		}
		if !oldestKnown || at.Before(oldest) {
			oldest, oldestKnown = at, true
		}
	}
	if oldestKnown {
		age := now.UTC().Sub(oldest)
		if age < 0 {
			age = 0
		}
		oldestAgeHours = int64(age / time.Hour)
	}
	return buckets, oldestAgeHours, oldestKnown, nil
}

// juicefsMeasureTrash produces one observation. It never returns an error for
// "trash is empty" or "trash does not exist"; those are measured facts. It
// returns an unmeasured observation when the filesystem could not answer.
func juicefsMeasureTrash(c juicefsConfig, now time.Time) juicefsTrashObservation {
	obs := juicefsTrashObservation{ObservedAt: now.UTC()}
	declared, err := juicefsTrashRetentionDays()
	if err != nil {
		return obs
	}
	obs.DeclaredRetentionDays = declared
	if observed, err := juicefsFilesystemTrashDays(c); err == nil {
		obs.ObservedRetentionDays, obs.ObservedRetentionKnown = observed, true
	}
	dir := juicefsTrashDir(c)
	info, err := os.Stat(dir)
	if err != nil {
		if os.IsNotExist(err) {
			// A filesystem running TrashDays=0 never creates `.trash`. Zero
			// retained bytes is the correct, measured answer.
			obs.Measured, obs.Present = true, false
			return obs
		}
		return obs
	}
	if !info.IsDir() {
		return obs
	}
	obs.Present = true
	row, err := juicefsTrashSummaryRow(c, dir)
	if err != nil {
		return obs
	}
	// Reuse the usage path's root-directory correction so the trash figure and
	// the volume figures mean the same thing: the CONTENTS of the directory,
	// not the directory's own inode and its fixed 4 KiB entry. The hour buckets
	// inside are contents and are counted, which is correct — they are real
	// consumed inodes.
	bytes, inodes, err := juicefsSummaryLogicalUsage(row)
	if err != nil {
		return obs
	}
	obs.Bytes, obs.Inodes = bytes, inodes
	if buckets, oldest, known, err := juicefsTrashBucketCensus(dir, now); err == nil {
		obs.Buckets, obs.OldestBucketAgeHours, obs.OldestBucketKnown = buckets, oldest, known
	}
	obs.Measured = true
	return obs
}

var juicefsTrashCache struct {
	mu        sync.Mutex
	have      bool
	obs       juicefsTrashObservation
	refreshed time.Time
	inFlight  atomic.Bool
	// Bumped by every reset. A refresh goroutine captures it at spawn and
	// discards its result if it no longer matches, so a measurement that was
	// already running cannot repopulate a cache somebody has since cleared.
	gen atomic.Uint64
	// Bumped once per refresh actually STARTED. inFlight is transient — the
	// goroutine's defer clears it as soon as the measurement returns — so it
	// cannot answer "did a refresh begin?" after the fact. A test that probes
	// inFlight is racing the worker it just started, and against an empty
	// mount root the worker usually wins.
	started atomic.Uint64
}

// juicefsTrashSnapshot returns the cached observation and, when it is stale,
// starts exactly one background refresh. The heartbeat must never block on a
// metadata round-trip, and two beats must never stack two measurements.
func juicefsTrashSnapshot(c juicefsConfig, now time.Time) (juicefsTrashObservation, bool, time.Duration) {
	juicefsTrashCache.mu.Lock()
	have, obs, refreshed := juicefsTrashCache.have, juicefsTrashCache.obs, juicefsTrashCache.refreshed
	juicefsTrashCache.mu.Unlock()
	age := now.Sub(refreshed)
	interval := juicefsTrashRefreshInterval
	if have && !obs.Measured {
		interval = juicefsTrashFailureBackoff
	}
	if !have || age >= interval {
		if juicefsTrashCache.inFlight.CompareAndSwap(false, true) {
			juicefsTrashCache.started.Add(1)
			spawnGen := juicefsTrashCache.gen.Load()
			go func() {
				defer juicefsTrashCache.inFlight.Store(false)
				measured := juicefsMeasureTrash(c, time.Now())
				juicefsTrashCache.mu.Lock()
				// A reset that landed while this measurement was running wins:
				// writing anyway republishes an observation of a filesystem the
				// caller has already declared it is no longer looking at.
				if juicefsTrashCache.gen.Load() == spawnGen {
					juicefsTrashCache.have, juicefsTrashCache.obs, juicefsTrashCache.refreshed = true, measured, time.Now()
				}
				juicefsTrashCache.mu.Unlock()
			}()
		}
	}
	if !have {
		return juicefsTrashObservation{}, false, 0
	}
	if age < 0 {
		age = 0
	}
	return obs, true, age
}

// juicefsResetTrashCacheForTest is test-only plumbing; the cache is otherwise
// process-lifetime state with no reason to be cleared.
func juicefsResetTrashCacheForTest() {
	juicefsTrashCache.gen.Add(1)
	juicefsTrashCache.mu.Lock()
	juicefsTrashCache.have, juicefsTrashCache.obs, juicefsTrashCache.refreshed = false, juicefsTrashObservation{}, time.Time{}
	juicefsTrashCache.mu.Unlock()
	juicefsTrashCache.inFlight.Store(false)
}

// ---------------------------------------------------------------------------
// Attribution: why the reported figure is filesystem-wide and stays that way.
// ---------------------------------------------------------------------------

// juicefsTrashEntry is everything JuiceFS CE records about a trashed object.
// From pkg/meta/base.go at the pinned runtime commit:
//
//	func (m *baseMeta) trashEntry(parent, inode Ino, name string) string {
//		s := fmt.Sprintf("%d-%d-%s", parent, inode, name)
//		if len(s) > MaxName { s = s[:MaxName] }
//		return s
//	}
//
// So an entry is `<parent inode>-<own inode>-<original basename>`, filed under
// `.trash/<YYYY-MM-DD-HH>/`. There is no path, no org, no volume, and no
// filesystem-level owner beyond the numeric parent.
type juicefsTrashEntry struct {
	ParentInode uint64
	Inode       uint64
	// BaseName is the ORIGINAL basename and is therefore tenant-controlled
	// content. It is parsed only so that the parse can be proven correct; it
	// must never be logged, put on a heartbeat, or sent to the control plane.
	BaseName string
	// Truncated is true when the encoded entry hit MaxName and the basename was
	// cut. The inode numbers are at the front, so they always survive.
	Truncated bool
}

// juicefsParseTrashEntry decodes one trash entry name. It exists to make the
// attribution argument checkable rather than asserted: this is the complete set
// of facts available, and it is not enough.
func juicefsParseTrashEntry(name string) (juicefsTrashEntry, bool) {
	first := strings.IndexByte(name, '-')
	if first <= 0 {
		return juicefsTrashEntry{}, false
	}
	second := strings.IndexByte(name[first+1:], '-')
	if second < 0 {
		return juicefsTrashEntry{}, false
	}
	second += first + 1
	if second == first+1 {
		return juicefsTrashEntry{}, false
	}
	parent, err := strconv.ParseUint(name[:first], 10, 64)
	if err != nil {
		return juicefsTrashEntry{}, false
	}
	inode, err := strconv.ParseUint(name[first+1:second], 10, 64)
	if err != nil {
		return juicefsTrashEntry{}, false
	}
	return juicefsTrashEntry{
		ParentInode: parent,
		Inode:       inode,
		BaseName:    name[second+1:],
		Truncated:   len(name) >= juicefsTrashEntryMaxName,
	}, true
}

// MaxName in JuiceFS CE. An entry at exactly this length may have lost the tail
// of its basename.
const juicefsTrashEntryMaxName = 255

// juicefsTrashAttributionVerdict is the answer to "can these bytes be charged
// back to the volume they came from?", kept in code because the honest answer
// is a design constraint and not a TODO.
//
// The mechanical part is possible. Inode numbers in JuiceFS CE come from a
// monotonic `nextInode` counter and are never reused, so a parent inode is an
// unambiguous reference for the life of the filesystem — there is no risk of
// resolving one tenant's trashed file onto another tenant's recycled inode.
// `GetPaths` will resolve a live inode back to a path, and a path under
// `/orgs/<org>/volumes/<vol>/live` is an attribution.
//
// It fails on two things at once, and the second is disqualifying:
//
//  1. The common case breaks the chain. `rm -rf` unlinks the files first and
//     then removes their directories, and JuiceFS sends the directories to
//     trash too. By the time anything scans, a file's recorded parent is no
//     longer at a volume path — it is itself a trash entry, whose own parent is
//     usually another trash entry. Attribution then means reconstructing a
//     deleted subtree by joining trash entries to each other by inode, across
//     hour buckets, while the hourly cleaner deletes buckets underneath the
//     scan. Renames and hard links make even a complete reconstruction
//     ambiguous about which volume a file "came from".
//
//  2. The cost is controlled by the attacker. Every form of attribution has to
//     enumerate trash entries, and the number of trash entries is exactly the
//     quantity a tenant inflates in the abuse case this work exists to catch.
//     A tenant who deletes ten million small files would make the host agent's
//     accounting pass ten million metadata reads — turning the meter into the
//     outage. There is no bound to put on it that does not also make the
//     resulting number wrong.
//
// So: the retained bytes are reported as a filesystem-wide figure with a
// declared retention beside them, and they are NOT charged to a volume's quota
// and NOT fed to billing. A figure that is honest about being unattributed is
// strictly better than a per-tenant number that is confidently wrong, and a
// wrong per-tenant number here would bill one org for another org's deletions.
const juicefsTrashAttributionVerdict = "filesystem-wide: JuiceFS records only <parentInode>-<inode>-<name> per trashed entry, " +
	"rm -rf trashes the parent directories too, and any entry-level walk costs what the tenant chooses to make it"
