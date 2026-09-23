package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestJuiceFSTrashRetentionIsDeclaredAndBounded(t *testing.T) {
	for _, tc := range []struct {
		name    string
		set     bool
		value   string
		want    int64
		wantErr bool
	}{
		{name: "unset takes the declared default", set: false, want: juicefsTrashRetentionDaysDefault},
		{name: "empty takes the declared default", set: true, value: "", want: juicefsTrashRetentionDaysDefault},
		{name: "zero is a legal explicit choice", set: true, value: "0", want: 0},
		{name: "whitespace is tolerated", set: true, value: " 7 ", want: 7},
		{name: "the ceiling is accepted", set: true, value: "30", want: 30},
		{name: "above the ceiling is refused", set: true, value: "31", wantErr: true},
		{name: "negative is refused", set: true, value: "-1", wantErr: true},
		{name: "non-numeric is refused", set: true, value: "forever", wantErr: true},
		{name: "a float is refused", set: true, value: "1.5", wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.set {
				t.Setenv("PT_JUICEFS_TRASH_DAYS", tc.value)
			} else {
				os.Unsetenv("PT_JUICEFS_TRASH_DAYS")
			}
			got, err := juicefsTrashRetentionDays()
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected refusal for %q, got %d", tc.value, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error for %q: %v", tc.value, err)
			}
			if got != tc.want {
				t.Fatalf("PT_JUICEFS_TRASH_DAYS=%q -> %d, want %d", tc.value, got, tc.want)
			}
		})
	}
}

// The whole point of the change is that the number is CHOSEN. A default that
// silently drifted back to "whatever JuiceFS does" would put us back where we
// started, so pin it.
func TestJuiceFSTrashDeclaredDefaultIsPinnedAndMatchesTheBootstrapScript(t *testing.T) {
	if juicefsTrashRetentionDaysDefault != 1 {
		t.Fatalf("declared trash retention default changed to %d; that is a product decision, update the reasoning in juicefs_trash.go and the bootstrap script together", juicefsTrashRetentionDaysDefault)
	}
	script, err := os.ReadFile("../../../../infra/scripts/juicefs-bootstrap.sh")
	if err != nil {
		t.Skipf("bootstrap script not readable from this tree: %v", err)
	}
	body := string(script)
	if !strings.Contains(body, `: "${PT_JUICEFS_TRASH_DAYS:=1}"`) {
		t.Fatal("the bootstrap script no longer declares the same default retention as the agent")
	}
	if !strings.Contains(body, `--trash-days "$PT_JUICEFS_TRASH_DAYS"`) {
		t.Fatal("`juicefs format` no longer passes the declared retention; a fresh filesystem would inherit the JuiceFS default again")
	}
	// A fleet-wide retention change must not be a side effect of a host reboot.
	if !strings.Contains(body, `PT_JUICEFS_TRASH_DAYS_APPLY`) {
		t.Fatal("the bootstrap script can reconfigure a live filesystem without an explicit operator gate")
	}
}

// The host agent's own destructive paths must keep bypassing trash. If they
// ever stopped, a volume delete would move the whole volume into the shared
// reservoir instead of freeing it, which is the same defect at ~1000x the size.
func TestJuiceFSHostDeletesStillSkipTrash(t *testing.T) {
	body, err := os.ReadFile("juicefs_confinement_linux.go")
	if err != nil {
		t.Fatalf("read confinement: %v", err)
	}
	if !strings.Contains(string(body), `"rmr", "--skip-trash"`) {
		t.Fatal("host-side JuiceFS removal no longer uses --skip-trash")
	}
}

// Retention is policy, not identity. Folding it into the fingerprint would
// cordon the entire fleet out of scheduling the moment an operator edited one
// number, for a value that says nothing about which filesystem a host is on.
func TestJuiceFSTrashRetentionIsNotPartOfTheStorageFingerprint(t *testing.T) {
	c := juicefsConfig{
		MetaURL:        "postgres://juicefs_dev@meta.example:5432/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=2&max_idle_conns=1&max_life_time=300",
		Endpoint:       "https://s3.fr-par.scw.cloud",
		Region:         "fr-par",
		Bucket:         "pt-juicefs",
		Prefix:         "platinum-dev-juicefs",
		MountRoot:      "/var/lib/platinum/juicefs/dev",
		CacheSizeMiB:   1024,
		FreeSpaceRatio: "0.2",
		FilesystemName: "platinum-dev-juicefs",
		FilesystemUUID: "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0",
		MetaTLSCAHash:  strings.Repeat("a", 64),
	}
	t.Setenv("PT_JUICEFS_TRASH_DAYS", "1")
	one, err := juicefsConfigFingerprint(c)
	if err != nil {
		t.Fatalf("fingerprint: %v", err)
	}
	t.Setenv("PT_JUICEFS_TRASH_DAYS", "30")
	thirty, err := juicefsConfigFingerprint(c)
	if err != nil {
		t.Fatalf("fingerprint: %v", err)
	}
	if one != thirty {
		t.Fatal("trash retention leaked into the storage identity fingerprint; changing it would fence the whole fleet")
	}
}

// This is the evidence behind juicefsTrashAttributionVerdict: an entry carries
// two inode numbers and a basename, and nothing else. No org, no volume, no
// path. A reviewer should be able to run this and see the attribution ceiling
// for themselves.
func TestJuiceFSTrashEntryCarriesNoPath(t *testing.T) {
	entry, ok := juicefsParseTrashEntry("1234-5678-report.csv")
	if !ok || entry.ParentInode != 1234 || entry.Inode != 5678 || entry.BaseName != "report.csv" {
		t.Fatalf("unexpected parse: %+v ok=%v", entry, ok)
	}
	// A basename may itself contain hyphens; only the first two separators are
	// structural.
	entry, ok = juicefsParseTrashEntry("7-9-a-b-c")
	if !ok || entry.ParentInode != 7 || entry.Inode != 9 || entry.BaseName != "a-b-c" {
		t.Fatalf("hyphenated basename mis-parsed: %+v ok=%v", entry, ok)
	}
	// The inode numbers are at the FRONT, so MaxName truncation can only ever
	// cost the basename. That is the one piece attribution would not have
	// needed anyway.
	long := "10-11-" + strings.Repeat("x", juicefsTrashEntryMaxName)
	long = long[:juicefsTrashEntryMaxName]
	entry, ok = juicefsParseTrashEntry(long)
	if !ok || entry.ParentInode != 10 || entry.Inode != 11 || !entry.Truncated {
		t.Fatalf("truncated entry mis-parsed: %+v ok=%v", entry, ok)
	}
	for _, bad := range []string{"", "plain-name", "-1-2-x", "a-2-x", "1-b-x", "1--x", "12345"} {
		if _, ok := juicefsParseTrashEntry(bad); ok {
			t.Fatalf("%q was accepted as a trash entry", bad)
		}
	}
	// And the verdict itself: no code anywhere may turn a trash entry into a
	// per-volume charge on the strength of this much information.
	if !strings.Contains(juicefsTrashAttributionVerdict, "filesystem-wide") {
		t.Fatal("the attribution verdict no longer says the figure is filesystem-wide")
	}
}

func TestJuiceFSTrashBucketCensus(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 9, 13, 18, 0, 0, 0, time.UTC)
	for _, name := range []string{"2026-09-13-17", "2026-09-12-09", "2026-09-13-10", "not-a-bucket"} {
		if err := os.Mkdir(filepath.Join(dir, name), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	buckets, oldestHours, known, err := juicefsTrashBucketCensus(dir, now)
	if err != nil {
		t.Fatalf("census: %v", err)
	}
	if buckets != 4 {
		t.Fatalf("buckets=%d, want 4 (unparseable entries are still present and must be counted honestly)", buckets)
	}
	if !known || oldestHours != 33 {
		t.Fatalf("oldest=%dh known=%v, want 33h from 2026-09-12-09", oldestHours, known)
	}
	empty := t.TempDir()
	buckets, _, known, err = juicefsTrashBucketCensus(empty, now)
	if err != nil || buckets != 0 || known {
		t.Fatalf("empty trash census: buckets=%d known=%v err=%v", buckets, known, err)
	}
	if _, _, _, err := juicefsTrashBucketCensus(filepath.Join(dir, "missing"), now); err == nil {
		t.Fatal("a missing trash directory must surface as an error to the caller, not as zero buckets")
	}
}

// A filesystem formatted with TrashDays=0 never creates `.trash`. That is a
// measured zero, and it must not be reported the same way as "I could not look".
func TestJuiceFSMeasureTrashAbsentDirectoryIsAMeasuredZero(t *testing.T) {
	t.Setenv("PT_JUICEFS_TRASH_DAYS", "0")
	root := t.TempDir()
	obs := juicefsMeasureTrash(juicefsConfig{MountRoot: root}, time.Now())
	if !obs.Measured {
		t.Fatal("an absent .trash is a measured zero, not an unmeasured host")
	}
	if obs.Present || obs.Bytes != 0 || obs.Inodes != 0 {
		t.Fatalf("unexpected observation for an absent trash: %+v", obs)
	}
	if obs.DeclaredRetentionDays != 0 {
		t.Fatalf("declared retention not carried: %+v", obs)
	}
	// No `juicefs` binary is reachable from a unit test, so the live retention
	// stays explicitly unknown rather than defaulting to the declared value.
	if obs.ObservedRetentionKnown {
		t.Fatal("observed retention must be unknown when the filesystem could not be read")
	}
}

// The measurement must never run on the heartbeat path, and two beats must
// never stack two measurements.
// juicefsQuiesceTrashCacheForTest empties the cache and pins the in-flight
// guard so no background refresh can run. Without the pin a lazily started
// measurement lands asynchronously and makes any cold-cache assertion a race —
// which is itself worth asserting: the refresh is deliberately off the
// heartbeat's critical path, so it completes whenever it completes.
func juicefsQuiesceTrashCacheForTest(t *testing.T) {
	t.Helper()
	juicefsResetTrashCacheForTest()
	juicefsTrashCache.inFlight.Store(true)
	t.Cleanup(juicefsResetTrashCacheForTest)
}

func TestJuiceFSTrashSnapshotServesTheCacheAndDoesNotRemeasure(t *testing.T) {
	juicefsQuiesceTrashCacheForTest(t)
	now := time.Now()
	if _, have, _ := juicefsTrashSnapshot(juicefsConfig{MountRoot: t.TempDir()}, now); have {
		t.Fatal("a cold cache must report no observation rather than an invented zero")
	}
	juicefsTrashCache.mu.Lock()
	juicefsTrashCache.have = true
	juicefsTrashCache.obs = juicefsTrashObservation{Measured: true, Present: true, Bytes: 3_758_096_384, Inodes: 4242, Buckets: 26, OldestBucketAgeHours: 25, OldestBucketKnown: true, DeclaredRetentionDays: 1, ObservedRetentionDays: 1, ObservedRetentionKnown: true}
	juicefsTrashCache.refreshed = now
	juicefsTrashCache.mu.Unlock()
	obs, have, age := juicefsTrashSnapshot(juicefsConfig{MountRoot: t.TempDir()}, now.Add(time.Minute))
	if !have || obs.Bytes != 3_758_096_384 || age != time.Minute {
		t.Fatalf("cache not served: have=%v obs=%+v age=%v", have, obs, age)
	}
}

// A measurement that keeps failing is usually failing by TIMING OUT, which
// means the filesystem already spent the budget for no answer. Retrying that on
// the normal interval on every host forever turns the gauge into the load.
func TestJuiceFSTrashFailedMeasurementBacksOff(t *testing.T) {
	juicefsQuiesceTrashCacheForTest(t)
	now := time.Now()
	juicefsTrashCache.mu.Lock()
	juicefsTrashCache.have, juicefsTrashCache.refreshed = true, now
	juicefsTrashCache.obs = juicefsTrashObservation{Measured: false, DeclaredRetentionDays: 1}
	juicefsTrashCache.mu.Unlock()

	// Released so a refresh COULD start; the backoff is what must stop it.
	juicefsTrashCache.inFlight.Store(false)
	cfg := juicefsConfig{MountRoot: t.TempDir()}

	// COUNT refreshes started, do not probe inFlight. inFlight is cleared by the
	// worker's own defer the moment the measurement returns, and against an
	// empty MountRoot that happens almost immediately — so `inFlight.Load()`
	// after the call is a race with the goroutine the call just spawned, and the
	// goroutine usually wins. It cost two CI runs on unrelated pull requests
	// before it was read as a flake rather than a break. `started` is durable:
	// it records that a refresh BEGAN, which is the actual claim here.
	before := juicefsTrashCache.started.Load()
	if _, _, _ = juicefsTrashSnapshot(cfg, now.Add(juicefsTrashRefreshInterval+time.Second)); juicefsTrashCache.started.Load() != before {
		t.Fatal("a failed measurement was retried on the normal interval instead of backing off")
	}
	if _, _, _ = juicefsTrashSnapshot(cfg, now.Add(juicefsTrashFailureBackoff+time.Second)); juicefsTrashCache.started.Load() != before+1 {
		t.Fatal("a failed measurement is never retried after the backoff elapses")
	}
}

func TestJuiceFSTrashMetricsAreV3AndUnmeasuredIsNotZero(t *testing.T) {
	juicefsQuiesceTrashCacheForTest(t)
	now := time.Now()
	juicefsTrashCache.mu.Lock()
	juicefsTrashCache.have, juicefsTrashCache.refreshed = true, now
	juicefsTrashCache.obs = juicefsTrashObservation{Measured: false, DeclaredRetentionDays: 1}
	juicefsTrashCache.mu.Unlock()

	m := juicefsHeartbeatMetrics{Version: 2}
	juicefsApplyTrashMetrics(&m, juicefsConfig{}, now)
	if m.Version != 3 {
		t.Fatalf("version=%d, want 3", m.Version)
	}
	if m.TrashMeasured == nil || *m.TrashMeasured {
		t.Fatal("an unmeasured observation must be reported as unmeasured, not omitted")
	}
	if m.TrashBytes != 0 || m.TrashOldestBucketAgeHours != nil {
		t.Fatal("an unmeasured observation must not carry numbers")
	}
	if m.TrashRetentionDaysObserved != nil {
		t.Fatal("an unread live retention must stay absent, not collapse onto the declared value")
	}

	juicefsTrashCache.mu.Lock()
	juicefsTrashCache.obs = juicefsTrashObservation{Measured: true, Present: true, Bytes: 3_758_096_384, Inodes: 4242, Buckets: 26, OldestBucketAgeHours: 25, OldestBucketKnown: true, DeclaredRetentionDays: 1, ObservedRetentionDays: 7, ObservedRetentionKnown: true}
	juicefsTrashCache.mu.Unlock()
	m = juicefsHeartbeatMetrics{Version: 2}
	juicefsApplyTrashMetrics(&m, juicefsConfig{}, now)
	if m.TrashBytes != 3_758_096_384 || m.TrashInodes != 4242 || m.TrashBuckets != 26 {
		t.Fatalf("measured observation not carried: %+v", m)
	}
	if m.TrashRetentionDaysObserved == nil || *m.TrashRetentionDaysObserved != 7 || m.TrashRetentionDaysDeclared != 1 {
		t.Fatal("declared and observed retention must both be reported so a divergence is visible")
	}

	// A cold cache leaves the payload at v2 rather than claiming an empty
	// reservoir it has not looked at.
	juicefsQuiesceTrashCacheForTest(t)
	m = juicefsHeartbeatMetrics{Version: 2}
	juicefsApplyTrashMetrics(&m, juicefsConfig{MountRoot: t.TempDir()}, now)
	if m.Version != 2 || m.TrashMeasured != nil {
		t.Fatalf("a cold cache must stay on the v2 wire: %+v", m)
	}
}

// The control plane validates each wire version STRICTLY: an unexpected key in
// a v1/v2 payload is rejected. Every v3 field must therefore vanish from the
// wire when it is not set.
func TestJuiceFSTrashFieldsAreAbsentFromTheV1AndV2Wire(t *testing.T) {
	for _, version := range []int64{1, 2} {
		encoded, err := json.Marshal(juicefsHeartbeatMetrics{Version: version})
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(strings.ToLower(string(encoded)), "trash") {
			t.Fatalf("v%d payload leaked a trash field and would be rejected wholesale: %s", version, encoded)
		}
	}
	measured, present := true, true
	encoded, err := json.Marshal(juicefsHeartbeatMetrics{Version: 3, TrashMeasured: &measured, TrashPresent: &present, TrashRetentionDaysDeclared: 1})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"trashMeasured":true`, `"trashPresent":true`, `"trashRetentionDaysDeclared":1`} {
		if !strings.Contains(string(encoded), want) {
			t.Fatalf("v3 payload missing %s: %s", want, encoded)
		}
	}
}

// A tenant controls the number of trash entries. Measuring with `--strict`
// would walk every one of them, which turns the accounting pass into the
// outage it is supposed to detect.
func TestJuiceFSTrashMeasurementIsNotStrict(t *testing.T) {
	body, err := os.ReadFile("juicefs_trash.go")
	if err != nil {
		t.Fatal(err)
	}
	source := string(body)
	start := strings.Index(source, "func juicefsTrashSummaryRow")
	if start < 0 {
		t.Fatal("trash summary reader is gone")
	}
	end := strings.Index(source[start:], "\n}\n")
	if end < 0 {
		t.Fatal("could not bound the trash summary reader")
	}
	if strings.Contains(source[start:start+end], "--strict") {
		t.Fatal("the trash measurement walks every entry; its cost is then chosen by the tenant it is measuring")
	}
	if !strings.Contains(source[start:start+end], `"summary", "--csv", "--depth", "0"`) {
		t.Fatal("the trash measurement no longer reads the depth-0 rollup")
	}
}

// The trash figure reuses the usage path's root-directory correction so that
// "bytes" means the same thing on both surfaces.
func TestJuiceFSTrashUsesTheSameRootCorrectionAsVolumeUsage(t *testing.T) {
	bytes, inodes, err := juicefsSummaryLogicalUsage([]string{"3758100480", "27", "4242"})
	if err != nil {
		t.Fatal(err)
	}
	if bytes != 3758100480-juicefsSummaryRootBytes || inodes != 27+4242-juicefsSummaryRootInodes {
		t.Fatalf("bytes=%d inodes=%d", bytes, inodes)
	}
}
