//go:build linux

package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestJuiceFSSelfWriterMarkerRetainsOrphanWithoutAttachmentJSON(t *testing.T) {
	withJuiceFSAbsentSandboxProcs(t)
	withAttachmentRoot(t, t.TempDir())
	c, _, _ := juicefsConfinementFixture(t)
	meta := juicefsAttachmentMeta{AttachmentID: "att_marker_orphan", SandboxID: "sbx_marker_orphan", VolumeID: "vol_a", OrganizationID: "org_a", AttachEpoch: 1, Mode: "rw"}
	m := &juicefsVolumeMount{meta: meta, scope: sharedVolumeProcessScope("jfs", meta.AttachmentID)}
	juicefsTransportTestScope(t, m.scope)
	process := juicefsOwnedTestChild(t, m)
	oldScopes, oldGone := juicefsAttachmentScopes, juicefsAttachmentScopeGone
	juicefsAttachmentScopes = func(string) ([]string, error) { return []string{m.scope}, nil }
	juicefsAttachmentScopeGone = func(string) (bool, sharedVolumeSystemdScopeState, error) {
		return !sharedVolumeRecordedProcessAlive(process.pid, process.start), sharedVolumeSystemdScopeState{}, nil
	}
	t.Cleanup(func() { juicefsAttachmentScopes, juicefsAttachmentScopeGone = oldScopes, oldGone })
	if err := juicefsWriteRWAttachmentMarker(c, "host_marker", meta); err != nil {
		t.Fatal(err)
	}
	markerPath := filepath.Join(juicefsVolumeDir(c, meta.OrganizationID, meta.VolumeID), juicefsRWAttachmentMarkerDir, meta.AttachmentID)
	if present, err := juicefsVolumeHasRWAttachmentMarker(c, meta.OrganizationID, meta.VolumeID, "host_marker", true); err == nil && !present {
		t.Fatal("missing local JSON erased a live orphan's cross-host writer fence")
	}
	if !sharedVolumeRecordedProcessAlive(process.pid, process.start) {
		t.Fatal("delete proof stopped an unowned live writer")
	}
	if _, err := os.Stat(markerPath); err != nil {
		t.Fatal("orphan writer marker was removed before transport absence")
	}
	if err := stopJuiceFSVirtiofsProcess(process); err != nil {
		t.Fatal(err)
	}
	if present, err := juicefsVolumeHasRWAttachmentMarker(c, meta.OrganizationID, meta.VolumeID, "host_marker", true); err != nil || present {
		t.Fatalf("exact dead transport could not retire its stale marker: present=%v err=%v", present, err)
	}
	if _, err := os.Stat(markerPath); !os.IsNotExist(err) {
		t.Fatal("proven stale marker was not retracted")
	}
}

func TestJuiceFSSelfWriterMarkerRequiresEveryNegativeTransportProof(t *testing.T) {
	for _, mode := range []string{"scope inventory", "scope state", "bind export", "mount inventory", "active map", "durable JSON", "corrupt JSON", "live device", "unknown device", "tracked guest", "marker attachment", "marker sandbox", "marker epoch"} {
		t.Run(mode, func(t *testing.T) {
			withAttachmentRoot(t, t.TempDir())
			c, _, _ := juicefsConfinementFixture(t)
			meta := juicefsAttachmentMeta{AttachmentID: "att_marker_proof", SandboxID: "sbx_marker_proof", VolumeID: "vol_a", OrganizationID: "org_a", AttachEpoch: 1, Mode: "rw"}
			oldScopes, oldGone, oldMount, oldInfo := juicefsAttachmentScopes, juicefsAttachmentScopeGone, juicefsAttachmentExportMountState, juicefsCHInfo
			juicefsAttachmentScopes = func(string) ([]string, error) { return nil, nil }
			juicefsAttachmentExportMountState = func(string) (string, string, bool, error) { return "", "", false, nil }
			vmsMu.Lock()
			oldVM, tracked := vms[meta.SandboxID]
			vmsMu.Unlock()
			t.Cleanup(func() {
				juicefsAttachmentScopes, juicefsAttachmentScopeGone, juicefsAttachmentExportMountState, juicefsCHInfo = oldScopes, oldGone, oldMount, oldInfo
				juicefsVolumes.Delete(meta.AttachmentID)
				vmsMu.Lock()
				if tracked {
					vms[meta.SandboxID] = oldVM
				} else {
					delete(vms, meta.SandboxID)
				}
				vmsMu.Unlock()
			})
			if err := juicefsWriteRWAttachmentMarker(c, "host_marker", meta); err != nil {
				t.Fatal(err)
			}
			markerPath := filepath.Join(juicefsVolumeDir(c, meta.OrganizationID, meta.VolumeID), juicefsRWAttachmentMarkerDir, meta.AttachmentID)
			switch mode {
			case "scope inventory":
				juicefsAttachmentScopes = func(string) ([]string, error) { return nil, errors.New("scope inventory unavailable") }
			case "scope state":
				juicefsAttachmentScopes = func(string) ([]string, error) { return []string{"scope_test"}, nil }
				juicefsAttachmentScopeGone = func(string) (bool, sharedVolumeSystemdScopeState, error) {
					return false, sharedVolumeSystemdScopeState{}, errors.New("scope state unavailable")
				}
			case "bind export":
				juicefsAttachmentExportMountState = func(string) (string, string, bool, error) { return "", "", true, nil }
			case "mount inventory":
				juicefsAttachmentExportMountState = func(string) (string, string, bool, error) {
					return "", "", false, errors.New("mount inventory unavailable")
				}
			case "active map":
				juicefsVolumes.Store(meta.AttachmentID, &juicefsVolumeMount{meta: meta})
			case "durable JSON":
				if err := writeJuiceFSAttachmentState(&juicefsVolumeMount{meta: meta}, "active", ""); err != nil {
					t.Fatal(err)
				}
			case "corrupt JSON":
				if err := os.WriteFile(juicefsAttachmentStatePath(meta.AttachmentID), []byte("corrupt"), 0600); err != nil {
					t.Fatal(err)
				}
			case "live device", "unknown device", "tracked guest":
				vm := &vmEntry{apiSock: "/test/api.sock"}
				if mode == "tracked guest" {
					vm.apiSock = ""
				}
				vmsMu.Lock()
				vms[meta.SandboxID] = vm
				vmsMu.Unlock()
				juicefsCHInfo = func(string) ([]byte, error) {
					if mode == "unknown device" {
						return nil, errors.New("device inventory unavailable")
					}
					return []byte(`{"config":{"fs":[{"tag":"` + sharedVolumeTag(meta.AttachmentID) + `"}]}}`), nil
				}
			case "marker attachment", "marker sandbox", "marker epoch":
				marker := juicefsRWAttachmentMarker{HostID: "host_marker", AttachmentID: meta.AttachmentID, SandboxID: meta.SandboxID, AttachEpoch: meta.AttachEpoch}
				if mode == "marker attachment" {
					marker.AttachmentID = "att_wrong"
				}
				if mode == "marker sandbox" {
					marker.SandboxID = ""
				}
				if mode == "marker epoch" {
					marker.AttachEpoch = 0
				}
				encoded, _ := json.Marshal(marker)
				if err := os.WriteFile(markerPath, encoded, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if present, err := juicefsVolumeHasRWAttachmentMarker(c, meta.OrganizationID, meta.VolumeID, "host_marker", true); err == nil && !present {
				t.Fatal("unproven writer identity was reclaimed from HostID alone")
			}
			if _, err := os.Stat(markerPath); err != nil {
				t.Fatal("unproven writer marker was removed")
			}
		})
	}
}
