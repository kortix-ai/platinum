package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type retainedJoinRecoveryFixture struct {
	operationID, uuid, bootstrapFingerprint, configFingerprint string
	payload                                                    json.RawMessage
	journalPath                                                string
}

func newRetainedJoinRecoveryFixture(t *testing.T) retainedJoinRecoveryFixture {
	t.Helper()

	config := juicefsConfig{
		MetaURL:          "postgres://juicefs@metadata.example.test/juicefs_dev?sslmode=verify-ca&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=1&max_idle_conns=0&max_life_time=60",
		MetaTLSCAHash:    strings.Repeat("a", 64),
		Endpoint:         "https://s3.example.test",
		Region:           "fr-par",
		Bucket:           "platinum-test",
		Prefix:           "platinum-test",
		StorageProjectID: "12345678-1234-1234-1234-123456789abc",
		MountRoot:        t.TempDir(),
		CacheSizeMiB:     1024,
		FreeSpaceRatio:   "0.10",
		FilesystemName:   "platinum-test",
		FilesystemUUID:   "550e8400-e29b-41d4-a716-446655440000",
	}
	bootstrapFingerprint, err := juicefsBootstrapFingerprint(config)
	if err != nil {
		t.Fatal(err)
	}
	configFingerprint, err := juicefsConfigFingerprint(config)
	if err != nil {
		t.Fatal(err)
	}
	f := retainedJoinRecoveryFixture{
		operationID:          "jfop_retained_join_owner",
		uuid:                 config.FilesystemUUID,
		bootstrapFingerprint: bootstrapFingerprint,
		configFingerprint:    configFingerprint,
		journalPath:          filepath.Join(t.TempDir(), "join-command.json"),
	}
	f.payload, err = json.Marshal(map[string]any{
		"operationId":          f.operationID,
		"filesystemUuid":       f.uuid,
		"bootstrapFingerprint": f.bootstrapFingerprint,
		"configFingerprint":    f.configFingerprint,
		"recovery":             map[string]any{"retainedOwner": true},
	})
	if err != nil {
		t.Fatal(err)
	}

	oldOperations, oldPath := juicefsOperationStateRoot, juicefsJoinCommandStatePath
	oldConfig := juicefsJoinConfigFromEnv
	oldSystemctl, oldMountState := juicefsJoinRecoverySystemctl, juicefsJoinRecoveryMountState
	oldCacheFloor, oldMetadata := juicefsJoinRecoveryCacheHasFreeFloor, juicefsJoinRecoveryMetadataProbe
	oldGeneration, oldObjectProbe := juicefsMountGenerationProbe, juicefsObjectStoreProbe
	oldObjectPublished := juicefsObjectStoreFreshPublished
	oldWriteReceipt := juicefsJoinRecoveryWriteReceipt
	juicefsOperationStateRoot = t.TempDir()
	juicefsJoinCommandStatePath = func() string { return f.journalPath }
	juicefsJoinConfigFromEnv = func() (juicefsConfig, error) { return config, nil }
	juicefsJoinRecoverySystemctl = func(_ context.Context, _ ...string) error { return nil }
	juicefsJoinRecoveryMountState = func(string) (string, string, bool, error) { return "fuse.juicefs", "", true, nil }
	juicefsJoinRecoveryCacheHasFreeFloor = func(juicefsConfig) bool { return true }
	juicefsJoinRecoveryMetadataProbe = func(context.Context, juicefsConfig) error { return nil }
	juicefsMountGenerationProbe = func(juicefsConfig) (string, error) { return "mount-generation-17", nil }
	juicefsObjectStoreProbe = func(juicefsConfig) error { return nil }
	juicefsJoinRecoveryWriteReceipt = juicefsWriteOperationReceipt
	t.Setenv("PT_JUICEFS_VOLUMES_ENABLED", "1")
	t.Setenv("PT_JUICEFS_BOOTSTRAP_OWNER", "0")

	juicefsRootMountState.Lock()
	oldFenced, oldRecovering := juicefsRootMountState.fenced, juicefsRootMountState.recovering
	juicefsRootMountState.fenced, juicefsRootMountState.recovering = false, false
	juicefsRootMountState.Unlock()
	juicefsObjectProbeCache.Lock()
	oldObjectAt, oldObjectHealthy, oldObjectRunning, oldObjectGeneration := juicefsObjectProbeCache.at, juicefsObjectProbeCache.healthy, juicefsObjectProbeCache.running, juicefsObjectProbeCache.generation
	juicefsObjectProbeCache.at, juicefsObjectProbeCache.healthy, juicefsObjectProbeCache.running, juicefsObjectProbeCache.generation = time.Time{}, false, false, 0
	juicefsObjectProbeCache.Unlock()
	t.Cleanup(func() {
		juicefsOperationStateRoot, juicefsJoinCommandStatePath = oldOperations, oldPath
		juicefsJoinConfigFromEnv = oldConfig
		juicefsJoinRecoverySystemctl, juicefsJoinRecoveryMountState = oldSystemctl, oldMountState
		juicefsJoinRecoveryCacheHasFreeFloor, juicefsJoinRecoveryMetadataProbe = oldCacheFloor, oldMetadata
		juicefsMountGenerationProbe, juicefsObjectStoreProbe = oldGeneration, oldObjectProbe
		juicefsObjectStoreFreshPublished = oldObjectPublished
		juicefsJoinRecoveryWriteReceipt = oldWriteReceipt
		juicefsRootMountState.Lock()
		juicefsRootMountState.fenced, juicefsRootMountState.recovering = oldFenced, oldRecovering
		juicefsRootMountState.Unlock()
		juicefsObjectProbeCache.Lock()
		juicefsObjectProbeCache.at, juicefsObjectProbeCache.healthy, juicefsObjectProbeCache.running, juicefsObjectProbeCache.generation = oldObjectAt, oldObjectHealthy, oldObjectRunning, oldObjectGeneration
		juicefsObjectProbeCache.Unlock()
	})

	journal := juicefsBootstrapCommandState{OperationID: f.operationID, Fingerprint: f.bootstrapFingerprint, ConfigFingerprint: f.configFingerprint, UUID: f.uuid, State: "joining"}
	if err := writeJuiceFSJSON(f.journalPath, journal); err != nil {
		t.Fatal(err)
	}
	receipt := juicefsOperationReceipt{OperationID: f.operationID, Kind: "join", State: "manual_required", CommandOp: "volume.juicefs_join", FilesystemUUID: f.uuid, BootstrapFingerprint: f.bootstrapFingerprint, ConfigFingerprint: f.configFingerprint, Resolution: "bootstrap_identity"}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(f.operationID), receipt); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestJuiceFSObjectStoreHealthyFreshReturnsItsOwnProbeResult(t *testing.T) {
	oldProbe, oldPublished := juicefsObjectStoreProbe, juicefsObjectStoreFreshPublished
	juicefsObjectProbeCache.Lock()
	oldAt, oldHealthy, oldRunning, oldGeneration := juicefsObjectProbeCache.at, juicefsObjectProbeCache.healthy, juicefsObjectProbeCache.running, juicefsObjectProbeCache.generation
	juicefsObjectProbeCache.at, juicefsObjectProbeCache.healthy, juicefsObjectProbeCache.running, juicefsObjectProbeCache.generation = time.Time{}, false, false, 0
	juicefsObjectProbeCache.Unlock()
	t.Cleanup(func() {
		juicefsObjectStoreProbe, juicefsObjectStoreFreshPublished = oldProbe, oldPublished
		juicefsObjectProbeCache.Lock()
		juicefsObjectProbeCache.at, juicefsObjectProbeCache.healthy, juicefsObjectProbeCache.running, juicefsObjectProbeCache.generation = oldAt, oldHealthy, oldRunning, oldGeneration
		juicefsObjectProbeCache.Unlock()
	})

	firstPublished, releaseFirst := make(chan struct{}), make(chan struct{})
	firstPublish := true
	probeCalls := 0
	juicefsObjectStoreProbe = func(juicefsConfig) error {
		probeCalls++
		if probeCalls == 1 {
			return errors.New("first probe failed")
		}
		return nil
	}
	juicefsObjectStoreFreshPublished = func() {
		if firstPublish {
			firstPublish = false
			close(firstPublished)
			<-releaseFirst
		}
	}

	firstResult := make(chan bool, 1)
	go func() { firstResult <- juicefsObjectStoreHealthyFresh(juicefsConfig{}) }()
	<-firstPublished
	if !juicefsObjectStoreHealthyFresh(juicefsConfig{}) {
		t.Fatal("second fresh probe did not return its successful result")
	}
	close(releaseFirst)
	if <-firstResult {
		t.Fatal("first failed probe borrowed the later successful cache result")
	}
}

func (f retainedJoinRecoveryFixture) journal(t *testing.T) juicefsBootstrapCommandState {
	t.Helper()
	var state juicefsBootstrapCommandState
	if err := readJuiceFSJSON(f.journalPath, &state); err != nil {
		t.Fatal(err)
	}
	return state
}

func (f retainedJoinRecoveryFixture) receipt(t *testing.T) juicefsOperationReceipt {
	t.Helper()
	got, err := juicefsReadOperationReplayReceipt(f.operationID)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func TestJuiceFSJoinRecoveryReplaysRetainedJournalAndRecoversReceiptWrite(t *testing.T) {
	f := newRetainedJoinRecoveryFixture(t)
	if result, handled, err := juicefsRecoverReceiptReplay("volume.juicefs_join", f.payload); err != nil || !handled || result["recoveredRetainedOwner"] != true {
		t.Fatalf("retained joining journal did not replay through production recovery: result=%v handled=%t err=%v", result, handled, err)
	}
	if got := f.journal(t); got.State != "ready" || got.OperationID != f.operationID {
		t.Fatalf("recovery did not durably advance the original join journal: %+v", got)
	}
	if got := f.receipt(t); got.State != "succeeded" || got.Result["recoveredRetainedOwner"] != true {
		t.Fatalf("recovery did not complete the original manual receipt: %+v", got)
	}

	f = newRetainedJoinRecoveryFixture(t)
	juicefsJoinRecoveryWriteReceipt = func(juicefsOperationReceipt) error { return errors.New("injected receipt fsync failure") }
	if _, handled, err := juicefsRecoverReceiptReplay("volume.juicefs_join", f.payload); !handled || err == nil {
		t.Fatalf("injected post-journal receipt failure was not retained as retryable: handled=%t err=%v", handled, err)
	}
	if got := f.journal(t); got.State != "ready" {
		t.Fatalf("journal was not durable before the injected receipt failure: %+v", got)
	}
	if got := f.receipt(t); got.State != "manual_required" {
		t.Fatalf("failed receipt write changed original receipt: %+v", got)
	}
	juicefsJoinRecoveryWriteReceipt = juicefsWriteOperationReceipt
	if result, handled, err := juicefsRecoverReceiptReplay("volume.juicefs_join", f.payload); err != nil || !handled || result["recoveredRetainedOwner"] != true {
		t.Fatalf("exact retry after receipt failure did not converge: result=%v handled=%t err=%v", result, handled, err)
	}
	if got := f.receipt(t); got.State != "succeeded" {
		t.Fatalf("exact retry did not complete original receipt: %+v", got)
	}
}

func TestJuiceFSJoinRecoveryRejectsChangedOrUnfreshReadback(t *testing.T) {
	for name, prepare := range map[string]func(t *testing.T, f retainedJoinRecoveryFixture){
		"wrong UUID": func(t *testing.T, f retainedJoinRecoveryFixture) {
			if _, err := joinJuiceFS(f.operationID, "550e8400-e29b-41d4-a716-446655440001", f.bootstrapFingerprint, f.configFingerprint, &juicefsJoinRecoveryContext{RetainedOwner: true}); err == nil {
				t.Fatal("foreign filesystem UUID crossed retained journal identity")
			}
		},
		"mount changed during probe": func(t *testing.T, f retainedJoinRecoveryFixture) {
			reads := 0
			juicefsMountGenerationProbe = func(juicefsConfig) (string, error) {
				reads++
				if reads == 1 {
					return "mount-generation-17", nil
				}
				return "mount-generation-18", nil
			}
			if _, handled, err := juicefsRecoverReceiptReplay("volume.juicefs_join", f.payload); !handled || err == nil {
				t.Fatalf("mount generation change was accepted: handled=%t err=%v", handled, err)
			}
		},
		"dependency outage": func(t *testing.T, f retainedJoinRecoveryFixture) {
			juicefsJoinRecoveryMetadataProbe = func(context.Context, juicefsConfig) error { return errors.New("metadata unavailable") }
			if _, handled, err := juicefsRecoverReceiptReplay("volume.juicefs_join", f.payload); !handled || err == nil {
				t.Fatalf("dependency outage was accepted: handled=%t err=%v", handled, err)
			}
		},
		"preexisting object probe": func(t *testing.T, f retainedJoinRecoveryFixture) {
			calls := 0
			juicefsObjectStoreProbe = func(juicefsConfig) error { calls++; return nil }
			juicefsObjectProbeCache.Lock()
			juicefsObjectProbeCache.running = true
			juicefsObjectProbeCache.Unlock()
			if _, handled, err := juicefsRecoverReceiptReplay("volume.juicefs_join", f.payload); !handled || err == nil {
				t.Fatalf("pre-existing object probe was accepted: handled=%t err=%v", handled, err)
			}
			if calls != 0 {
				t.Fatalf("retained recovery borrowed or started an ambiguous object probe: calls=%d", calls)
			}
		},
		"fence changed during probe": func(t *testing.T, f retainedJoinRecoveryFixture) {
			juicefsJoinRecoveryMetadataProbe = func(context.Context, juicefsConfig) error {
				juicefsRootMountState.Lock()
				juicefsRootMountState.fenced = true
				juicefsRootMountState.Unlock()
				return nil
			}
			if _, handled, err := juicefsRecoverReceiptReplay("volume.juicefs_join", f.payload); !handled || err == nil {
				t.Fatalf("fence transition during readback was accepted: handled=%t err=%v", handled, err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newRetainedJoinRecoveryFixture(t)
			prepare(t, f)
			if got := f.journal(t); got.State != "joining" {
				t.Fatalf("failed recovery advanced the join journal: %+v", got)
			}
			if got := f.receipt(t); got.State != "manual_required" {
				t.Fatalf("failed recovery completed the manual receipt: %+v", got)
			}
		})
	}
}

func TestJuiceFSJoinRecoveryRejectsFencedOrRecoveringHostBeforeProbe(t *testing.T) {
	juicefsRootMountState.Lock()
	oldFenced, oldRecovering := juicefsRootMountState.fenced, juicefsRootMountState.recovering
	juicefsRootMountState.fenced, juicefsRootMountState.recovering = true, false
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsRootMountState.Lock()
		juicefsRootMountState.fenced, juicefsRootMountState.recovering = oldFenced, oldRecovering
		juicefsRootMountState.Unlock()
	})
	if err := (juicefsJoinRecoveryContext{RetainedOwner: true}).validate(juicefsConfig{}); err == nil {
		t.Fatal("fenced retained join recovery reached a dependency probe")
	}
	juicefsRootMountState.Lock()
	juicefsRootMountState.fenced, juicefsRootMountState.recovering = false, true
	juicefsRootMountState.Unlock()
	if err := (juicefsJoinRecoveryContext{RetainedOwner: true}).validate(juicefsConfig{}); err == nil {
		t.Fatal("recovering retained join recovery reached a dependency probe")
	}
	if err := (juicefsJoinRecoveryContext{}).validate(juicefsConfig{}); err == nil {
		t.Fatal("missing retained-owner marker reached a dependency probe")
	}
}

// The control plane mints a fresh `jfenroll_<ulid>` whenever it has no
// enrollment row for a host. If that row is lost for a host that already
// joined, every later join arrives under a token the host has never seen, and
// collapsing "different token" with "different filesystem" refused all of them
// forever while CP waited for a receipt that could not exist. Observed live: a
// host mounted, healthy and serving, refusing 11 consecutive joins.
func TestJuiceFSJoinAdoptsReissuedOperationIdForUnchangedIdentity(t *testing.T) {
	f := newRetainedJoinRecoveryFixture(t)
	// Same filesystem, same fingerprints, already `ready` -- only the
	// control-plane token differs, exactly as a lost enrollment row produces.
	prior := juicefsBootstrapCommandState{OperationID: "jfenroll_an_older_token", Fingerprint: f.bootstrapFingerprint,
		ConfigFingerprint: f.configFingerprint, UUID: f.uuid, State: "ready"}
	if err := writeJuiceFSJSON(f.journalPath, prior); err != nil {
		t.Fatal(err)
	}
	if _, err := joinJuiceFS(f.operationID, f.uuid, f.bootstrapFingerprint, f.configFingerprint, nil); err != nil &&
		strings.Contains(err.Error(), "conflicts with durable host identity") {
		t.Fatalf("a re-issued operation id was refused for an unchanged identity: %v", err)
	}
	if got := f.journal(t); got.OperationID != f.operationID {
		t.Fatalf("journal did not adopt the re-issued operation id: %+v", got)
	}
}

// The relaxation is only for the token. A journal that names a different
// filesystem, or different fingerprints, is a real identity change and must
// still refuse -- that is what this guard exists for.
func TestJuiceFSJoinStillRefusesChangedDurableIdentity(t *testing.T) {
	for name, mutate := range map[string]func(s *juicefsBootstrapCommandState){
		"different filesystem uuid":   func(s *juicefsBootstrapCommandState) { s.UUID = "550e8400-e29b-41d4-a716-4466554409ff" },
		"different bootstrap digest":  func(s *juicefsBootstrapCommandState) { s.Fingerprint = strings.Repeat("b", 64) },
		"different config digest":     func(s *juicefsBootstrapCommandState) { s.ConfigFingerprint = strings.Repeat("c", 64) },
		"journal never reached ready": func(s *juicefsBootstrapCommandState) { s.State = "joining" },
	} {
		t.Run(name, func(t *testing.T) {
			f := newRetainedJoinRecoveryFixture(t)
			prior := juicefsBootstrapCommandState{OperationID: "jfenroll_an_older_token", Fingerprint: f.bootstrapFingerprint,
				ConfigFingerprint: f.configFingerprint, UUID: f.uuid, State: "ready"}
			mutate(&prior)
			if err := writeJuiceFSJSON(f.journalPath, prior); err != nil {
				t.Fatal(err)
			}
			_, err := joinJuiceFS(f.operationID, f.uuid, f.bootstrapFingerprint, f.configFingerprint, nil)
			if err == nil || !strings.Contains(err.Error(), "conflicts with durable host identity") {
				t.Fatalf("a changed durable identity was not refused: err=%v", err)
			}
			if got := f.journal(t); got.OperationID != "jfenroll_an_older_token" {
				t.Fatalf("a refused join must not restamp the journal: %+v", got)
			}
		})
	}
}
