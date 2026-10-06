package main

import (
	"errors"
	"strings"
	"testing"
)

// fakeSystemctl records which units were probed so a test can assert that
// pt-builds.slice is NEVER probed once pt-vms.slice has already failed.
type fakeSystemctl struct {
	out    map[string]string
	errs   map[string]error
	probed []string
}

func (f *fakeSystemctl) loadState(unit string) (string, error) {
	f.probed = append(f.probed, unit)
	if err, ok := f.errs[unit]; ok {
		return "", err
	}
	return f.out[unit], nil
}

func okLookPath(string) (string, error)  { return "/usr/bin/systemd-run", nil }
func badLookPath(string) (string, error) { return "", errors.New("executable file not found in $PATH") }

func TestProbeLaunchMode(t *testing.T) {
	t.Run("systemd-run missing", func(t *testing.T) {
		f := &fakeSystemctl{}
		m := probeLaunchMode(badLookPath, f.loadState)
		if m.SystemdRun || m.VMSlice || m.BuildSlice {
			t.Fatalf("expected all false, got %+v", m)
		}
		if !strings.Contains(m.Reason, "PATH") {
			t.Fatalf("reason %q should mention PATH", m.Reason)
		}
		if len(f.probed) != 0 {
			t.Fatalf("systemctl must not be called when systemd-run is absent, probed %v", f.probed)
		}
	})

	t.Run("vms slice not loaded short-circuits the build probe", func(t *testing.T) {
		f := &fakeSystemctl{out: map[string]string{
			"pt-vms.slice":    "LoadState=not-found\n",
			"pt-builds.slice": "LoadState=loaded\n",
		}}
		m := probeLaunchMode(okLookPath, f.loadState)
		if !m.SystemdRun || m.VMSlice || m.BuildSlice {
			t.Fatalf("expected SystemdRun only, got %+v", m)
		}
		if m.Reason != "pt-vms.slice not loaded" {
			t.Fatalf("unexpected reason %q", m.Reason)
		}
		for _, u := range f.probed {
			if u == "pt-builds.slice" {
				t.Fatal("pt-builds.slice must NEVER be probed once pt-vms.slice has failed")
			}
		}
	})

	t.Run("vms loaded builds missing keeps the flags split", func(t *testing.T) {
		f := &fakeSystemctl{out: map[string]string{
			"pt-vms.slice":    "LoadState=loaded\n",
			"pt-builds.slice": "LoadState=not-found\n",
		}}
		m := probeLaunchMode(okLookPath, f.loadState)
		if !m.VMSlice || m.BuildSlice {
			t.Fatalf("expected VMSlice=true BuildSlice=false, got %+v", m)
		}
	})

	t.Run("both loaded is healthy", func(t *testing.T) {
		f := &fakeSystemctl{out: map[string]string{
			"pt-vms.slice":    "LoadState=loaded\n",
			"pt-builds.slice": "LoadState=loaded\n",
		}}
		m := probeLaunchMode(okLookPath, f.loadState)
		if !m.SystemdRun || !m.VMSlice || !m.BuildSlice || m.Reason != "" {
			t.Fatalf("expected fully healthy with empty reason, got %+v", m)
		}
	})

	t.Run("systemctl error is distinguished from not-loaded", func(t *testing.T) {
		f := &fakeSystemctl{errs: map[string]error{"pt-vms.slice": errors.New("timeout")}}
		m := probeLaunchMode(okLookPath, f.loadState)
		if m.VMSlice || m.BuildSlice {
			t.Fatalf("expected no slices on error, got %+v", m)
		}
		if !strings.Contains(m.Reason, "systemctl failed") {
			t.Fatalf("reason %q must distinguish a systemctl failure from an unloaded unit", m.Reason)
		}
	})
}

// snapshotLaunchState saves and restores the package-level launch state so these
// tests can drive it without leaking into the rest of the package.
func snapshotLaunchState(t *testing.T) {
	t.Helper()
	launchModeState.mu.Lock()
	cur, ever, uncapped := launchModeState.cur, launchModeState.everDegraded, launchModeState.uncappedVMs
	launchModeState.mu.Unlock()
	sysd, build := useSystemdRunV.Load(), useBuildSliceV.Load()
	t.Cleanup(func() {
		launchModeState.mu.Lock()
		launchModeState.cur, launchModeState.everDegraded, launchModeState.uncappedVMs = cur, ever, uncapped
		launchModeState.mu.Unlock()
		useSystemdRunV.Store(sysd)
		useBuildSliceV.Store(build)
	})
}

func TestLaunchCHArgvByMode(t *testing.T) {
	snapshotLaunchState(t)
	t.Setenv("PT_S3_ACCESS_KEY", "must-not-reach-ch")
	t.Setenv("PT_S3_SECRET_KEY", "must-not-reach-ch")
	t.Setenv("ADMIN_TOKEN", "must-not-reach-ch")

	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true, BuildSlice: true})
	cmd := launchCH("sbx1", 2, 1024, []string{"--api-socket", "/tmp/x.sock"})
	for _, entry := range cmd.Env {
		if strings.Contains(entry, "must-not-reach-ch") {
			t.Fatalf("Cloud Hypervisor inherited host-agent credential entry %q", entry)
		}
	}
	if cmd.Env == nil {
		t.Fatal("Cloud Hypervisor launch inherited the host-agent environment")
	}
	joined := strings.Join(cmd.Args, " ")
	// CH must never start with the full capability set (see chCapabilities).
	if !strings.Contains(joined, "-- "+setprivBinary+" --no-new-privs") ||
		!strings.Contains(joined, "--bounding-set=-all,+") ||
		strings.Contains(joined, "sys_admin") || strings.Contains(joined, "sys_module") {
		t.Fatalf("CH must launch through setpriv with a reduced bounding set, got %v", cmd.Args)
	}
	if !strings.Contains(joined, "systemd-run") ||
		!strings.Contains(joined, "--slice=pt-vms.slice") ||
		!strings.Contains(joined, "--property=MemoryMax=") ||
		!strings.Contains(joined, "--property=CPUQuota=") {
		t.Fatalf("enabled mode must wrap CH in a pt-vms.slice scope with caps, got %v", cmd.Args)
	}
	if _, _, uncapped := currentLaunchMode(); uncapped != 0 {
		t.Fatalf("a capped launch must not count as uncapped, got %d", uncapped)
	}

	// Degrade: bare exec, and the VM is counted as permanently uncapped.
	setLaunchMode(launchMode{SystemdRun: true, Reason: "pt-vms.slice not loaded"})
	cmd = launchCH("sbx2", 2, 1024, []string{"--api-socket", "/tmp/y.sock"})
	if cmd.Args[0] != setprivBinary {
		t.Fatalf("degraded mode must exec CH through setpriv, got %v", cmd.Args)
	}
	if strings.Contains(strings.Join(cmd.Args, " "), "systemd-run") {
		t.Fatalf("degraded mode must not use systemd-run, got %v", cmd.Args)
	}
	n := len(cmd.Args)
	if cmd.Args[n-3] != chBinary || cmd.Args[n-2] != "--api-socket" || cmd.Args[n-1] != "/tmp/y.sock" {
		t.Fatalf("degraded mode must pass the raw CH args through, got %v", cmd.Args)
	}
	m, ever, uncapped := currentLaunchMode()
	if m.VMSlice || !ever || uncapped != 1 {
		t.Fatalf("expected degraded+sticky with 1 uncapped VM, got %+v ever=%v uncapped=%d", m, ever, uncapped)
	}

	// Promote back to healthy: the sticky accounting must SURVIVE, because the
	// VM launched above is never re-parented into the slice.
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true, BuildSlice: true})
	m, ever, uncapped = currentLaunchMode()
	if !m.VMSlice {
		t.Fatal("expected VMSlice=true after promotion")
	}
	if !ever || uncapped != 1 {
		t.Fatalf("everDegraded/uncappedVMs must be sticky across promotion, got ever=%v uncapped=%d", ever, uncapped)
	}
}
