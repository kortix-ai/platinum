package main

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBuildVMImageVersion(t *testing.T) {
	out, err := exec.Command("bash", "../../../../infra/build-vm/build-image.sh", "--version").Output()
	if err != nil || strings.TrimSpace(string(out)) != buildVMImageVersion {
		t.Fatalf("infra/build-vm is version %q (%v), buildVMImageVersion is %s: they change together", out, err, buildVMImageVersion)
	}
}

// fakeBuildVM is a host whose build VMs run nothing: what they answer is the
// test's.
type fakeBuildVM struct {
	booted, killed []string
	alive          bool
	stdin          string
	bootErr        error
	immortal       bool
	ready          func() bool
	logs           func(req buildVMReq) (buildVMResp, error)
}

func newFakeBuildVM(t *testing.T) *fakeBuildVM {
	t.Helper()
	oldRoot, oldOps, oldPoll, oldShort := dataRoot, buildVMOps, buildVMPoll, buildVMDiskShort
	t.Cleanup(func() { dataRoot, buildVMOps, buildVMPoll, buildVMDiskShort = oldRoot, oldOps, oldPoll, oldShort })
	dataRoot, buildVMPoll = t.TempDir(), time.Millisecond
	buildVMDiskShort = func() bool { return false }
	f := &fakeBuildVM{ready: func() bool { return true }}
	buildVMOps.boot = func(id string, cid uint32, ipIdx, _ int) error {
		if _, err := os.Stat(filepath.Join(dataRoot, "vms", id, "build-ctx.ro.raw")); err != nil {
			t.Errorf("booted before its disks were there: %v", err)
		}
		if !usedIP(ipIdx) || !isBuildVM(id) || cid < buildVMFirstCid {
			t.Errorf("booted as %s, cid %d, address %d (taken: %v)", id, cid, ipIdx, usedIP(ipIdx))
		}
		if f.bootErr != nil {
			return f.bootErr
		}
		f.booted, f.alive = append(f.booted, id), true
		return nil
	}
	buildVMOps.ready = func(string) bool { return f.ready() }
	buildVMOps.alive = func(string) bool { return f.alive }
	buildVMOps.kill = func(id string) bool {
		f.killed, f.alive = append(f.killed, id), f.immortal
		return !f.immortal
	}
	buildVMOps.call = func(_ string, r buildVMReq) (buildVMResp, error) {
		switch r.Op {
		case "proc_start":
			return buildVMResp{OK: true, Handle: "h"}, nil
		case "proc_stdin":
			b, _ := base64.StdEncoding.DecodeString(r.Data)
			f.stdin += string(b)
			return buildVMResp{OK: true}, nil
		}
		return f.logs(r)
	}
	return f
}

func usedIP(idx int) bool { ipMu.Lock(); defer ipMu.Unlock(); return usedIPs[idx] }

func usedIPCount() int { ipMu.Lock(); defer ipMu.Unlock(); return len(usedIPs) }

// guestOutput answers proc_logs as the guest agent does for a command that said
// these things and ended with code.
func guestOutput(stdout, stderr string, code int) func(buildVMReq) (buildVMResp, error) {
	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	part := func(s string, from, limit int64) (string, int64) {
		s = s[min(int(from), len(s)):]
		s = s[:min(int(limit), len(s))]
		return b64(s), from + int64(len(s))
	}
	return func(r buildVMReq) (buildVMResp, error) {
		no, yes := false, true
		a := buildVMResp{OK: true, Running: &no, Drained: &yes, ExitCode: code}
		a.Stdout, a.StdoutOffset = part(stdout, r.Offset, 7)
		a.Stderr, a.StderrOffset = part(stderr, r.StderrOffset, r.Limit)
		return a, nil
	}
}

func aBuild(log *strings.Builder, collect func(jail string, result []byte) error) buildVMJob {
	return buildVMJob{
		Disks: func(_ context.Context, jail string) error {
			return os.WriteFile(filepath.Join(jail, "build-ctx.ro.raw"), []byte("src"), 0o600)
		},
		Cmd: []string{"build"}, Stdin: func() ([]byte, error) { return []byte(strings.Repeat("s", 600<<10)), nil },
		Log: func(b []byte) { log.Write(b) },
		Collect: func(_ context.Context, jail string, result []byte) error {
			return collect(jail, result)
		},
	}
}

func TestABuildVMEndsWithItsBuild(t *testing.T) {
	died := errors.New("dial: no such file")
	cases := []struct {
		name  string
		set   func(f *fakeBuildVM, cancel func())
		want  func(err error) bool
		boots bool
	}{
		{"a build that worked", func(f *fakeBuildVM, _ func()) {}, func(err error) bool { return err == nil }, true},
		{"a build that failed", func(f *fakeBuildVM, _ func()) { f.logs = guestOutput("no\n", "why", 3) },
			func(err error) bool {
				var e *buildVMExit
				return errors.As(err, &e) && e.Code == 3 && string(e.Result) == "why"
			}, true},
		{"a VM that does not start", func(f *fakeBuildVM, _ func()) { f.bootErr = errors.New("ch start") },
			func(err error) bool { return err != nil }, false},
		{"a guest that never answers", func(f *fakeBuildVM, _ func()) { f.ready = func() bool { return false } },
			func(err error) bool { return err != nil }, true},
		{"a VM that dies", func(f *fakeBuildVM, _ func()) {
			f.logs = func(buildVMReq) (buildVMResp, error) { f.alive = false; return buildVMResp{}, died }
		}, func(err error) bool { return errors.Is(err, errBuildVMDied) }, true},
		{"a cancel while it boots", func(f *fakeBuildVM, cancel func()) {
			f.ready = func() bool { cancel(); select {} }
		}, func(err error) bool { return errors.Is(err, context.Canceled) }, true},
		{"a cancel while it builds", func(f *fakeBuildVM, cancel func()) {
			f.logs = func(buildVMReq) (buildVMResp, error) {
				cancel()
				yes := true
				return buildVMResp{OK: true, Running: &yes}, nil
			}
		}, func(err error) bool { return errors.Is(err, context.Canceled) }, true},
		{"a host short of disk space", func(f *fakeBuildVM, _ func()) { buildVMDiskShort = func() bool { return true } },
			func(err error) bool { return errors.Is(err, errBuildVMDiskFull) }, true},
		{"a result without an end", func(f *fakeBuildVM, _ func()) {
			f.logs = func(r buildVMReq) (buildVMResp, error) {
				return guestOutput("", strings.Repeat("x", int(r.StderrOffset)+buildVMLogChunk), 0)(r)
			}
		}, func(err error) bool { return err != nil && strings.Contains(err.Error(), "too long") }, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFakeBuildVM(t)
			f.logs = guestOutput("STEP 1\nSTEP 2\ndone\n", `{"ok":true}`, 0)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			c.set(f, cancel)
			before := usedIPCount()
			var log strings.Builder
			collected := false
			err := runBuildVM(ctx, aBuild(&log, func(jail string, result []byte) error {
				collected = true
				if f.alive {
					t.Error("its disks were taken while it could still write them")
				}
				if _, err := os.Stat(filepath.Join(jail, "build-ctx.ro.raw")); err != nil || string(result) != `{"ok":true}` {
					t.Errorf("nothing to collect: %v, %q", err, result)
				}
				return nil
			}))
			if !c.want(err) {
				t.Errorf("err = %v", err)
			}
			if collected != (err == nil) {
				t.Errorf("collected = %v after err = %v", collected, err)
			}
			if err == nil && (log.String() != "STEP 1\nSTEP 2\ndone\n" || f.stdin != strings.Repeat("s", 600<<10)) {
				t.Errorf("log %q, %d bytes of stdin", log.String(), len(f.stdin))
			}
			if (len(f.booted) == 1) != c.boots || f.alive || (c.boots && len(f.killed) == 0) {
				t.Errorf("booted %v, killed %v, still running: %v", f.booted, f.killed, f.alive)
			}
			if left, _ := os.ReadDir(filepath.Join(dataRoot, "vms")); len(left) != 0 {
				t.Errorf("left %v", left)
			}
			if !c.boots && usedIPCount() != before {
				t.Error("kept the address of a VM that never was")
			}
		})
	}
}

func TestBuildVMsNeverShareACid(t *testing.T) {
	ids, cids := map[string]bool{}, map[uint32]bool{}
	first, _ := newBuildVMID()
	for range 1000 {
		id, cid := newBuildVMID()
		if ids[id] || cids[cid] || len(id) != len(first) || cid <= 1_000_100 || cid >= 10_000_000 {
			t.Fatalf("%s, cid %d", id, cid)
		}
		ids[id], cids[cid] = true, true
	}
	// An earlier agent's is another one, at the same count too: its jail may be on its way
	// out while this agent's build has its own.
	id, _ := newBuildVMID()
	defer func(agent uint32) { buildVMAgent = agent }(buildVMAgent)
	buildVMAgent++
	buildVMSeq.Add(^uint32(0))
	if again, _ := newBuildVMID(); again == id {
		t.Errorf("two agents have the id %s", id)
	}
}

func TestABuildVMThatDoesNotEndKeepsItsDisks(t *testing.T) {
	f := newFakeBuildVM(t)
	f.logs, f.immortal = guestOutput("", "", 0), true
	var log strings.Builder
	err := runBuildVM(context.Background(), aBuild(&log, func(string, []byte) error {
		t.Error("its disks were taken while it could still write them")
		return nil
	}))
	left, _ := os.ReadDir(filepath.Join(dataRoot, "vms"))
	if err == nil || len(f.killed) != 1 || len(left) != 1 {
		t.Errorf("err = %v, killed %v, jails %v", err, f.killed, left)
	}
}
