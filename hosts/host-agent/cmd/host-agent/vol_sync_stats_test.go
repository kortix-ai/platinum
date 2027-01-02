package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A sync looks at 400 paths in one call. Whatever is in a link's target, it
// knows what each file was, so that a program's write is seen, and which path is
// a link, so that head's goes there. If the call fails, the next sync does it.
func TestVolSyncStatsThatCannotBeRead(t *testing.T) {
	const sbx, mount = "sbx_stats", "vm_stats"
	for name, fails := range map[string]func(c net.Conn){
		"a line break":  nil,
		"out of time":   func(c net.Conn) { _ = writeJSON(c, volGuestFileResp{Error: "timeout", ExitCode: -1}) },
		"cut off":       func(c net.Conn) { _ = writeJSON(c, volGuestFileResp{OK: true, ExitCode: -1, Stdout: "MISSING"}) },
		"no answer":     func(net.Conn) {},
		"no shell runs": func(c net.Conn) { _ = writeJSON(c, volGuestFileResp{Error: "fork/exec", ExitCode: 127}) },
	} {
		t.Run(name, func(t *testing.T) {
			d := newSwapDrive(t, sbx, mount)
			at := func(p string) string { return filepath.Join(d.root, p) }
			link := func(p, to string, vid byte) *volimg.Entry {
				return &volimg.Entry{Path: p, Type: volimg.TypeSymlink, Mode: 0o120777, Size: uint64(len(to)), Target: to, Vid: [16]byte{vid}}
			}
			links := map[string]string{"odd": "a\nb|\n", "link": "other"}
			base := []*volimg.Entry{d.has("other"), d.has("changed"), d.has("deleted")}
			for p, to := range links {
				if err := os.Symlink(to, at(p)); err != nil {
					t.Fatal(err)
				}
				base = append(base, link(p, to, 1))
			}
			d.base = d.commit("vc_base", base...)
			d.head = d.commit("vc_head", base[0], d.with("changed", 2, []byte("head's")), link("odd", "new", 2), link("link", "new", 2))

			var once sync.Once
			write := func(p string) {
				if err := os.WriteFile(at(p), []byte("a program's"), 0o644); err != nil {
					t.Error(err)
				}
			}
			var mu sync.Mutex
			fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
				var r volGuestFileReq
				b, _ := json.Marshal(req)
				_ = json.Unmarshal(b, &r)
				if r.Op == "replace_file" || r.Op == "delete_path" || r.Op == "swap_files" {
					once.Do(func() { write("changed"); write("deleted") }) // right before the step
				}
				switch r.Op {
				case "exec":
					mu.Lock()
					fail := fails
					if slices.Contains(r.Cmd, volStatAllScript) {
						fails = nil
					} else {
						fail = nil
					}
					mu.Unlock()
					if fail != nil {
						fail(c)
						return
					}
					volGuestExec(req, c)
				case "agent_info":
					_ = writeJSON(c, volGuestResp{OK: true, Caps: []string{vold.GuestCap, volGuestStageCap, volGuestSwapCap}})
				case "stat_file":
					if st, err := os.Stat(r.Path); err != nil {
						_ = writeJSON(c, volGuestFileResp{Error: err.Error()})
					} else {
						_ = writeJSON(c, volGuestFileResp{OK: true, Size: st.Size(), IsDir: st.IsDir(), Mtime: st.ModTime().UnixMilli()})
					}
				case "delete_path":
					_ = os.Remove(r.Path)
					_ = writeJSON(c, volGuestFileResp{OK: true})
				case "replace_file":
					b := make([]byte, r.Size)
					_, _ = io.ReadFull(c, b)
					_ = os.WriteFile(r.Path, b, 0o644)
					_ = writeJSON(c, volGuestFileResp{OK: true})
				case "stage_files":
					for _, f := range r.Files {
						b := make([]byte, f.Size)
						_, _ = io.ReadFull(c, b)
						_ = os.WriteFile(f.Path, b, 0o644)
						_ = os.Chtimes(f.Path, time.Time{}, time.Unix(0, f.MtimeNs))
					}
					_ = writeJSON(c, volGuestFileResp{OK: true, Results: make([]string, len(r.Files))})
				case "swap_files":
					var lines []string
					for _, f := range r.Swaps {
						if f.Expect == nil || !reflect.DeepEqual(f.Expect, swapStamp(t, f.Path)) {
							lines = append(lines, "KEPT")
						} else if f.Del {
							_ = os.Remove(f.Path)
							lines = append(lines, "DEL")
						} else {
							_ = os.Rename(f.Tmp, f.Path)
							lines = append(lines, fmt.Sprintf("OK %d", swapStamp(t, f.Path).CtimeNs))
						}
					}
					_ = writeJSON(c, volGuestFileResp{OK: true, Results: lines})
				}
			})
			for k, deferred := range []bool{fails != nil, false} {
				r, msg := d.rig.run()
				if is := strings.Contains(fmt.Sprint(r), "deferred"); is != deferred {
					t.Errorf("sync %d: %v %q, want it put off: %v", k, r, msg, deferred)
				}
			}
			for _, p := range []string{"changed", "deleted"} {
				if b, err := os.ReadFile(at(p)); string(b) != "a program's" {
					t.Errorf("%s has %q (%v): the write is lost", p, b, err)
				}
			}
			for p := range links {
				if to, _ := os.Readlink(at(p)); to != "new" {
					t.Errorf("%s points to %q, head's to new, and the mount counts as current", p, to)
				}
			}
		})
	}
}

// BusyBox 1.31's stat (Alpine 3.12) gives whole seconds and no time zone. No
// step can tell then whether a file here is as the last commit has it: the sync
// fails and says what to do, and does not count the mount as at head with
// changes left out. With another stat in the sandbox, the next one brings them.
func TestVolSyncSaysWhenTheGuestsStatIsTooOld(t *testing.T) {
	const sbx, mount = "sbx_oldstat", "vm_oldstat"
	real, err := exec.LookPath("stat")
	if err != nil {
		t.Fatal(err)
	}
	path := os.Getenv("PATH")
	for name, script := range map[string]string{
		"BusyBox 1.31": real + ` "$@" | sed -E 's/(:[0-9]{2})\.[0-9]+ [+-][0-9]{4}/\1.000000000/g'`,
		"no stat":      "exit 127",
	} {
		old := t.TempDir()
		if err := os.WriteFile(filepath.Join(old, "stat"), []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		for _, what := range []string{"new", "changed", "deleted"} {
			t.Run(name+"/"+what, func(t *testing.T) {
				d := newSwapDrive(t, sbx, mount)
				other, x := d.has("other"), d.has("x")
				d.base = d.commit("vc_base", other, x)
				p, want := "x", "head's"
				switch what {
				case "new":
					p = "n"
					d.head = d.commit("vc_head", other, x, d.with(p, 2, []byte(want)))
				case "changed":
					d.head = d.commit("vc_head", other, d.with(p, 2, []byte(want)))
				case "deleted":
					want = ""
					d.head = d.commit("vc_head", other)
				}
				swapGuest(t, sbx, func(files []volSwapReq) (lines []string) {
					for _, f := range files {
						if f.Del {
							_ = os.Remove(f.Path)
							lines = append(lines, "DEL")
							continue
						}
						_ = os.Rename(f.Tmp, f.Path)
						lines = append(lines, fmt.Sprintf("OK %d", swapStamp(t, f.Path).CtimeNs))
					}
					return lines
				})
				t.Setenv("PATH", old+":"+path)
				if r, msg := d.rig.run(); !strings.Contains(msg, "Install coreutils") || !isVolumeCallerRefusal("volume.sync", r) || r["mountedCommitId"] != nil {
					t.Errorf("the sync says %v %q, want it to fail, and not to page", r, msg)
				}
				t.Setenv("PATH", path)
				if r, msg := d.rig.run(); msg != "" || r["mountedCommitId"] != "vc_head" {
					t.Errorf("with another stat the sync says %v %q", r, msg)
				}
				if b, _ := os.ReadFile(filepath.Join(d.root, p)); string(b) != want {
					t.Errorf("%s has %q, want %q", p, b, want)
				}
			})
		}
	}
}

// guestStat puts a stat in the sandbox that runs script, and returns a func
// that takes it away again. $REAL is the one that was there.
func guestStat(t *testing.T, script string) func() {
	t.Helper()
	real, err := exec.LookPath("stat")
	if err != nil {
		t.Fatal(err)
	}
	dir, path := t.TempDir(), os.Getenv("PATH")
	if err := os.WriteFile(filepath.Join(dir, "stat"), []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("REAL", real)
	t.Setenv("PATH", dir+":"+path)
	return func() { t.Setenv("PATH", path) }
}

// A stat of the mount's folder that was killed, or a folder that is not there
// for a moment, says nothing about the image: the sync is put off, and nobody
// is told to install anything.
func TestVolSyncAsksAgainAfterAFailedStatOfTheMount(t *testing.T) {
	const sbx, mount = "sbx_rootstat", "vm_rootstat"
	for name, script := range map[string]string{
		"killed": `for a; do :; done; [ "$a" != "$ROOT" ] || exit 137; exec "$REAL" "$@"`,
		"gone":   `for a; do :; done; [ "$a" != "$ROOT" ] || { mv "$ROOT" "$ROOT.away"; (sleep 0.3; mv "$ROOT.away" "$ROOT") >/dev/null 2>&1 & exit 1; }; exec "$REAL" "$@"`,
	} {
		t.Run(name, func(t *testing.T) {
			d := newSwapDrive(t, sbx, mount)
			x := d.has("x")
			d.base, d.head = d.commit("vc_base", x), d.commit("vc_head")
			swapGuest(t, sbx, func(files []volSwapReq) (lines []string) {
				for _, f := range files {
					_ = os.Remove(f.Path)
					lines = append(lines, "DEL")
				}
				return lines
			})
			t.Setenv("ROOT", d.root)
			back := guestStat(t, script)
			if r, msg := d.rig.run(); msg != "" || r["deferred"] != "stalled" {
				t.Errorf("the sync says %v %q, want it put off", r, msg)
			}
			back()
			time.Sleep(400 * time.Millisecond)
			if r, msg := d.rig.run(); msg != "" || r["mountedCommitId"] != "vc_head" {
				t.Errorf("the next sync says %v %q", r, msg)
			}
		})
	}
}

// Two things that are no old stat: a guest whose clock began at 1970, and a
// folder that stat cannot look at either.
func TestVolSyncWithAStatThatIsFine(t *testing.T) {
	const sbx = "sbx_finestat"
	swapGuest(t, sbx, func([]volSwapReq) []string { return nil })
	g := volGuestFS{sandboxID: sbx, root: t.TempDir()}
	t.Setenv("ROOT", g.root)
	back := guestStat(t, `for a; do :; done; [ "$a" != "$ROOT" ] || { echo "4096|2|directory|1970-01-01 00:00:00.000000000 +0000|1970-01-01 00:00:00.000000000 +0000"; exit; }; exec "$REAL" "$@"`)
	if l, err := g.statAll(t.Context(), []string{"x"}); err != nil || l["x"].exists {
		t.Errorf("a folder from 1970: %v, %v", l, err)
	}
	back()
	file := filepath.Join(g.root, "file")
	if err := os.WriteFile(file, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	g.root = filepath.Join(file, "data") // stat says ENOTDIR, as it would say EIO
	if _, err := g.statAll(t.Context(), []string{"x"}); !errors.Is(err, errVolSyncStalled) {
		t.Errorf("a folder that no one can look at: %v, want the sync put off", err)
	}
}

// The change log cannot put anything into such an image either. Its run ends
// put off: the mount's syncs tell the owner, and no operator is called, however
// often it runs.
func TestVolLogApplyWithAStatThatIsTooOld(t *testing.T) {
	const sbx, mount = "sbx_oldstatlog", "vm_oldstatlog"
	d := newSwapDrive(t, sbx, mount)
	d.base = d.commit("vc_base", d.has("x"))
	d.head = d.base
	swapGuest(t, sbx, func([]volSwapReq) []string { return nil })
	guestStat(t, `"$REAL" "$@" | sed -E 's/(:[0-9]{2})\.[0-9]+ [+-][0-9]{4}/\1.000000000/g'`)
	prevRun, prevLog := volLogRetryRun, log.Writer()
	volLogRetryRun = func(json.RawMessage) {}
	var logged bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() {
		log.SetOutput(prevLog)
		volLogFollowUp(mount, nil, nil)
		volLogRetryRun = prevRun
		volLogMu.Lock()
		delete(volLogCursors, mount)
		delete(volLogPending, mount)
		volLogMu.Unlock()
	})
	for i := range int64(2*volLogRetryTries + 2) {
		payload, _ := json.Marshal(volApplyTarget{SandboxID: sbx, MountID: mount, Cursor: i, Prev: i, Last: i + 1, Entries: []volLogEntry{
			{Seq: i + 1, Path: fmt.Sprintf("n%d", i), Op: "put", Vid: volimg.VidString([16]byte{2}), Size: 1, Inline: true, Mode: 0o100644, MtimeNs: 5, Data: []byte("n")}}})
		if r, err := volCmdLogApply(context.Background(), payload); err != nil || r.(map[string]any)["deferred"] != "guest_stat_too_old" {
			t.Fatalf("run %d says %v, %v, want it put off", i, r, err)
		}
	}
	log.SetOutput(prevLog)
	if strings.Contains(logged.String(), "ALERT") {
		t.Errorf("an operator was called:\n%s", logged.String())
	}
}
