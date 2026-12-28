package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A move or a removal of the log, or of a sync, that the guest did not make
// leaves this mount's files as they were, so what a program then does with them
// is its own change. Recorded as made, it read as the writer's, and the volume's
// next version did not have it. That shows once the volume holds the files as
// they were before the writer's change, after a restore. What the guest did make
// is the writer's change, and a restore undoes it.
func TestVolLogStepsNotMade(t *testing.T) {
	type tree = map[string]uint64 // a file's size says which it is, a folder has 0
	b, c, d := uint64(2), uint64(3), uint64(4)
	rm := func(p string) func(string) error {
		return func(dir string) error { return os.Remove(filepath.Join(dir, p)) }
	}
	nothing := func(string) error { return nil }
	for i, tc := range []struct {
		name     string
		files    tree
		log      []string // the writer's changes, "from to", or what it removed
		answers  []string // of the agent, by move; "": none at all. nil: an older one
		restored int      // to the version after so many of them
		program  func(dir string) error
		want     tree // the volume then
	}{
		{"deleted", tree{"c": c, "d": d}, []string{"d c"}, []string{"BUSY"}, 0, rm("d"), tree{"c": c}},
		{"moved", tree{"d": d}, []string{"d c"}, []string{"KEPT"}, 0, func(dir string) error { return os.Rename(dir+"/d", dir+"/c") }, tree{"c": d}},
		{"an older agent", tree{"c": c, "d": d}, []string{"d c"}, nil, 0, rm("d"), tree{"c": 9}},
		{"the records are refused once", tree{"c": c, "d": d}, []string{"d c"}, []string{"BUSY", "BUSY"}, 0, rm("d"), tree{"c": c}},
		{"the first of two is deleted", tree{"b": b, "d": d}, []string{"b c", "d c"}, []string{"OK", "BUSY"}, 1, rm("c"), tree{"d": d}},
		{"the first of two is deleted, no answer to the second", tree{"b": b, "d": d}, []string{"b c", "d c"}, []string{"OK", ""}, 1, rm("c"), tree{"d": d}},
		{"no answer to the second of two", tree{"b": b, "c": c, "d": d}, []string{"b c", "d c"}, []string{"OK", ""}, 2, nothing, tree{"c": d}},
		{"a chain", tree{"b": b}, []string{"b c", "c d"}, []string{"BUSY", "KEPT"}, 1, nothing, tree{"c": b}},
		{"the end of a chain", tree{"b": b}, []string{"b c", "c d"}, []string{"OK", "BUSY"}, 1, rm("c"), tree{}},
		{"no answer to the end of a chain", tree{"b": b}, []string{"b c", "c d"}, []string{"OK", "", "BUSY"}, 2, nothing, tree{"d": b}},
		{"a rotation", tree{"b": b, "c": c}, []string{"c d", "b c"}, []string{"OK", "BUSY"}, 0, nothing, tree{"b": b, "c": c}},
		{"a folder", tree{"e": 0}, []string{"e"}, []string{}, 0, rm("e"), tree{}},
		{"a folder that did go", tree{"e": 0}, []string{"e"}, []string{}, 0, nothing, tree{"e": 0}},
		{"a file", tree{"d": d}, []string{"d"}, []string{"BUSY"}, 0, rm("d"), tree{}},
		{"a file, no answer", tree{"d": d}, []string{"d"}, []string{""}, 0, rm("d"), tree{}},
		{"a file that did go", tree{"d": d}, []string{"d"}, []string{"DEL"}, 0, nothing, tree{"d": d}},
		{"a move that was made", tree{"b": b}, []string{"b c"}, []string{"OK"}, 0, nothing, tree{"b": b}},
		{"a sync, a folder", tree{"e": 0}, []string{"e"}, []string{}, 0, rm("e"), tree{}},
		{"a sync, a folder that did go", tree{"e": 0}, []string{"e"}, []string{}, 0, nothing, tree{"e": 0}},
		{"a sync, a file", tree{"d": d}, []string{"d"}, []string{"BUSY"}, 0, rm("d"), tree{}},
		{"a sync, a file, no answer", tree{"d": d}, []string{"d"}, []string{""}, 0, rm("d"), tree{}},
		{"a sync, a file that did go", tree{"d": d}, []string{"d"}, []string{"DEL"}, 0, nothing, tree{"d": d}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Its own: what the log touched, a sync of the same mount leaves alone.
			sbx, mount := fmt.Sprintf("sbx_unmade%d", i), fmt.Sprintf("vm_unmade%d", i)
			dr, ctx := newSwapDrive(t, sbx, mount), context.Background()
			info := dr.rig.info
			dr.rig.info = func(mi *vold.MountInfo) { info(mi); mi.Policy.DriveLog = true }
			start := time.Now().UnixMilli() - 60_000
			version := func(n int) [16]byte {
				v, _ := volimg.ParseULID(vidAt(start+int64(n)*1000, 'v'))
				return v
			}
			index := func(m map[string]*volimg.Entry) *volimg.Index {
				var es []*volimg.Entry
				for _, e := range m {
					es = append(es, e)
				}
				return nsIndex(t, es...)
			}
			guest := func() map[string]*volimg.Entry {
				m := map[string]*volimg.Entry{}
				err := filepath.WalkDir(dr.root, func(p string, de fs.DirEntry, err error) error {
					if rel, _ := filepath.Rel(dr.root, p); err == nil && rel != "." {
						s := swapStamp(t, p)
						e := &volimg.Entry{Path: rel, Type: volimg.TypeFile, Mode: 0o100644, Size: uint64(s.Size), Ino: s.Ino, MtimeNs: s.MtimeNs, CtimeNs: s.CtimeNs}
						if de.IsDir() {
							e.Type, e.Mode, e.Size = volimg.TypeDir, 0o40755, 0
						}
						m[rel] = e
					}
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
				return m
			}
			put := func(p string, size uint64) {
				if err := os.WriteFile(filepath.Join(dr.root, p), make([]byte, size), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			for p, size := range tc.files {
				if size > 0 {
					put(p, size)
				} else if err := os.Mkdir(filepath.Join(dr.root, p), 0o755); err != nil {
					t.Fatal(err)
				}
			}

			// The writer's versions of the volume, and its log.
			versions := []map[string]*volimg.Entry{guest()}
			var committed []*volimg.Entry
			for _, e := range versions[0] {
				e.Vid = version(0)
				committed = append(committed, e)
			}
			dr.base = dr.commit("vc_base", committed...)
			var entries []volLogEntry
			for i, l := range tc.log {
				was, now := versions[i], map[string]*volimg.Entry{}
				for p, e := range was {
					now[p] = e
				}
				from, to, move := strings.Cut(l, " ")
				delete(now, from)
				e := volLogEntry{Seq: int64(i + 1), Path: from, Op: "rmdir", BaseVid: volimg.VidString(was[from].Vid)}
				if was[from].Type == volimg.TypeFile {
					e.Op = "del"
				}
				if move {
					moved := *was[from]
					moved.Path, moved.Vid, now[to] = to, version(i+1), &moved
					e = volLogEntry{Seq: e.Seq, Path: to, Op: "mv", Vid: volimg.VidString(moved.Vid), SrcPath: from, SrcBaseVid: e.BaseVid, Commit: dr.commit("vc_"+from, &moved)}
					if o := was[to]; o != nil {
						e.BaseVid = volimg.VidString(o.Vid)
					}
				}
				versions, entries = append(versions, now), append(entries, e)
			}

			var mu sync.Mutex     // also of the answers
			var daemon vold.Mount // the records of a real one
			refuse := strings.HasPrefix(tc.name, "the records")
			dr.rig.adopt = func(r *http.Request) {
				var b struct{ Adopt, Placed []vold.AdoptEntry }
				_ = json.NewDecoder(r.Body).Decode(&b)
				mu.Lock()
				defer mu.Unlock()
				if refuse && len(b.Adopt) > 0 && b.Adopt[0].Size < 0 {
					refuse = false
					panic(http.ErrAbortHandler)
				}
				daemon.Adopt(b.Adopt)
				daemon.Placed(b.Placed)
			}
			answers, caps := tc.answers, []string{volGuestStageCap, volGuestSwapCap, volGuestMoveCap}
			if answers == nil {
				caps = nil
			}
			volStageGuest(t, sbx, caps, func(files []volSwapReq) (lines []string, failed string) {
				mu.Lock()
				defer mu.Unlock()
				for _, f := range files {
					if _, err := os.Lstat(f.Tmp); err == nil && !reflect.DeepEqual(f.Staged, swapStamp(t, f.Tmp)) {
						t.Errorf("expects %+v at %s, there is %+v", f.Staged, f.Tmp, swapStamp(t, f.Tmp))
					}
					l := answers[0]
					if answers = answers[1:]; l == "" {
						return nil, ""
					} else if l == "OK" {
						if err := os.Rename(f.Tmp, f.Path); err != nil {
							t.Error(err)
						}
						l = fmt.Sprintf("OK %d", swapStamp(t, f.Path).CtimeNs)
					} else if l == "DEL" {
						_ = os.Remove(f.Path)
					}
					lines = append(lines, l)
				}
				return lines, ""
			}, func(cmd []string) {
				if cmd[2] == volNSScript && caps == nil {
					put("c", 9) // the program does, so the script leaves both
				} else if (cmd[0] == "delete_path" || cmd[2] == volNSScript) && !strings.HasSuffix(tc.name, "did go") {
					put("e/new", 1)
				}
			})
			rest := volLogFold(nil, entries)
			if strings.HasPrefix(tc.name, "a sync") {
				var es []*volimg.Entry
				for _, e := range versions[len(tc.log)] {
					es = append(es, e)
				}
				dr.head, rest = dr.commit("vc_head", es...), nil
				_, _ = dr.rig.run()
			}
			for len(rest) > 0 {
				st := &volLogRunState{gate: volLogGate{mountID: mount}}
				left, n, err := volLogApply(ctx, st, sbx, mount, rest, 0, func() bool { return false })
				st.gate.drop()
				if n["skipped"] > 0 || (err != nil) != (len(left) > 0) {
					t.Fatalf("%v: %v, %d left", n, err, len(left))
				}
				mu.Lock()
				told := len(answers) == 0
				mu.Unlock()
				if rest = left; told {
					break
				}
			}
			_ = os.Remove(dr.root + "/e/new")
			if err := tc.program(dr.root); err != nil {
				t.Fatal(err)
			}

			// This mount's next commit, and its merge.
			const id = "vc_7ZZZZZZZZZ0000000000000000"
			var ops []volimg.EntryOp
			side := guest()
			for p, e := range side {
				if o := versions[0][p]; o != nil && o.Ino == e.Ino && o.Size == e.Size && o.MtimeNs == e.MtimeNs && (o.CtimeNs == e.CtimeNs || o.Type == volimg.TypeDir) {
					side[p] = o
					continue
				}
				e.Vid = volimg.VidOf(id)
				ops = append(ops, volimg.EntryOp{Entry: e})
			}
			for p := range versions[0] {
				if side[p] == nil {
					ops = append(ops, volimg.EntryOp{Del: true, Path: p})
				}
			}
			var adopt []vold.AdoptEntry
			for _, name := range []string{"adopt", "adoptNext"} { // nothing gives them
				f := reflect.ValueOf(&daemon).Elem().FieldByName(name)
				for _, a := range *(*map[string]vold.AdoptEntry)(f.Addr().UnsafePointer()) {
					adopt = append(adopt, a)
				}
			}
			decided := volAdoptOps(ops, adopt, nil)
			gone, _, err := volRemovedCopies(adopt, decided, func(p string) (bool, error) { return side[p] != nil, nil })
			if err != nil {
				t.Fatal(err)
			}
			base := index(versions[0])
			volume := volimg.NewHeadView(index(versions[tc.restored]))
			if foreign, _ := volForeignOnly(ctx, base, ops, id, adopt, true); !foreign || len(gone) > 0 { // else it is not merged
				changes, err := volimg.Diff(ctx, base, index(side))
				if err != nil {
					t.Fatal(err)
				}
				o := volimg.PlanOpts{SideVid: volimg.VidOf(id), KeepBoth: true, BaseVid: version(0)}
				for _, r := range gone {
					v, _ := volimg.ParseULID(r.Vid)
					o.Removed = append(o.Removed, volimg.RemovedCopy{Path: r.Path, Vid: v})
				}
				if _, err := volimg.PlanJobOpts(ctx, volume, base, index(side), changes, "", o); err != nil {
					t.Fatal(err)
				}
			}
			kids, err := volume.Children(ctx, "", "", 0)
			if err != nil {
				t.Fatal(err)
			}
			got := tree{}
			for _, e := range kids {
				got[e.Path] = e.Size
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Errorf("the volume has %v, want %v; records %+v", got, tc.want, adopt)
			}
		})
	}
}

// The records of a step that was not made are corrected also when the run was
// given up meanwhile, but only while the hold of the commits is sure to last.
func TestVolLogCorrectsRecordsOnlyUnderTheHold(t *testing.T) {
	const sbx, mount = "sbx_correct", "vm_correct"
	for _, tc := range []struct {
		name     string
		left     time.Duration // of the hold, once the agent has answered
		corrects bool
	}{
		{"in time", 2500 * time.Millisecond, true},
		{"too late", 500 * time.Millisecond, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dr := newSwapDrive(t, sbx, mount)
			info := dr.rig.info
			dr.rig.info = func(mi *vold.MountInfo) { info(mi); mi.Policy.DriveLog = true }
			d := dr.has("d")
			dr.base = dr.commit("vc_base", d)
			e := volLogEntry{Seq: 1, Path: "c", Op: "mv", Vid: volimg.VidString([16]byte{2}), SrcPath: "d", SrcBaseVid: volimg.VidString(d.Vid), Commit: dr.commit("vc_head", dr.file("c", 2, 3))}
			asked := make(chan time.Time, 1)
			dr.rig.adopt = func(r *http.Request) {
				var b struct{ Adopt []vold.AdoptEntry }
				_ = json.NewDecoder(r.Body).Decode(&b)
				if len(b.Adopt) > 0 && b.Adopt[0].Size < 0 {
					asked <- time.Now()
					select { // the daemon does not answer
					case <-r.Context().Done():
					case <-time.After(5 * time.Second):
					}
				}
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			volStageGuest(t, sbx, []string{volGuestStageCap, volGuestSwapCap, volGuestMoveCap}, func([]volSwapReq) ([]string, string) {
				t.Cleanup(monoclock.Advance(volLogHoldLease - tc.left))
				defer cancel()
				return []string{"BUSY"}, ""
			}, func([]string) {})
			st := &volLogRunState{gate: volLogGate{mountID: mount}}
			left, _, err := volLogApply(ctx, st, sbx, mount, volLogFold(nil, []volLogEntry{e}), 0, func() bool { return false })
			st.gate.drop()
			if err == nil || len(left) != 1 {
				t.Errorf("%v, %d left: want the move planned again", err, len(left))
			}
			select {
			case at := <-asked:
				if took := time.Since(at); !tc.corrects || took > 2*time.Second {
					t.Errorf("corrected, and waited for %s", took)
				}
			default:
				if tc.corrects {
					t.Error("not corrected")
				}
			}
		})
	}
}

// A program that writes to a file the log has moved, and sets its mtime back,
// leaves its size and mtime as they were: only the ctime the file got with the
// move tells its version from the writer's. So the record of the move gets it
// however late the answers are, and if it cannot, it is like no file.
func TestVolLogRecordOfAMoveHasItsCtime(t *testing.T) {
	const sbx, mount = "sbx_ctime", "vm_ctime"
	for _, tc := range []struct {
		name          string
		left          time.Duration // of the hold, after the step behind the move
		lost, refused bool          // the report of the ctime
		older, before bool          // the agent has no swap_files; the program writes before its script runs
		writers       bool          // the moved file as it is reads as the writer's
	}{
		{"in time", volLogHoldLease, false, false, false, false, true},
		{"late", 500 * time.Millisecond, false, false, false, false, true},
		{"after the hold", -time.Second, false, false, false, false, true},
		{"no answer to the report", volLogHoldLease, true, false, false, false, true},
		{"the report is refused", volLogHoldLease, false, true, false, false, false},
		{"an older agent", volLogHoldLease, false, false, true, false, true},
		{"an older agent, written to before", volLogHoldLease, false, false, true, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dr := newSwapDrive(t, sbx, mount)
			info := dr.rig.info
			dr.rig.info = func(mi *vold.MountInfo) { info(mi); mi.Policy.DriveLog = true }
			a, c := dr.root+"/a", dr.root+"/c"
			if err := os.WriteFile(a, []byte("the writer's"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(dr.root+"/gone", 0o755); err != nil {
				t.Fatal(err)
			}
			at := func(p string) *volimg.Entry {
				s := swapStamp(t, p)
				return &volimg.Entry{Path: filepath.Base(p), Type: volimg.TypeFile, Mode: 0o100644, Vid: [16]byte{1}, Size: uint64(s.Size), Ino: s.Ino, MtimeNs: s.MtimeNs, CtimeNs: s.CtimeNs}
			}
			edit := func(p string) { // a program's, with the mtime set back
				was := at(p)
				f, err := os.OpenFile(p, os.O_WRONLY, 0)
				if err != nil {
					t.Error(err)
					return
				}
				_, _ = f.WriteString("the program's"[:was.Size])
				f.Close()
				if err := os.Chtimes(p, time.Now(), time.Unix(0, was.MtimeNs)); err != nil {
					t.Error(err)
				}
				if is := at(p); is.Ino != was.Ino || is.Size != was.Size || is.MtimeNs != was.MtimeNs || is.CtimeNs == was.CtimeNs {
					t.Errorf("%+v, was %+v", is, was)
				}
			}
			src, dir := at(a), at(dr.root+"/gone")
			dir.Type, dir.Mode, dir.Size = volimg.TypeDir, 0o40755, 0
			dr.base = dr.commit("vc_base", src, dir)
			head := *src
			head.Path, head.Vid = "c", [16]byte{2}
			was := volimg.VidString([16]byte{1})
			entries := []volLogEntry{
				{Seq: 1, Path: "c", Op: "mv", Vid: volimg.VidString(head.Vid), SrcPath: "a", SrcBaseVid: was, Commit: dr.commit("vc_head", &head)},
				{Seq: 2, Path: "gone", Op: "rmdir", BaseVid: was},
			}
			var mu sync.Mutex
			var daemon vold.Mount // the records of a real one
			dr.rig.adopt = func(r *http.Request) {
				var b struct{ Adopt, Placed []vold.AdoptEntry }
				_ = json.NewDecoder(r.Body).Decode(&b)
				mu.Lock()
				defer mu.Unlock()
				if len(b.Placed) > 0 && tc.refused {
					panic(http.ErrAbortHandler)
				}
				daemon.Adopt(b.Adopt)
				if daemon.Placed(b.Placed); len(b.Placed) > 0 && tc.lost {
					panic(http.ErrAbortHandler)
				}
			}
			caps := []string{volGuestStageCap, volGuestSwapCap, volGuestMoveCap}
			if tc.older {
				caps = nil
			}
			volStageGuest(t, sbx, caps, func([]volSwapReq) ([]string, string) {
				if err := os.Rename(a, c); err != nil {
					t.Error(err)
				}
				return []string{fmt.Sprintf("OK %d", swapStamp(t, c).CtimeNs)}, ""
			}, func(cmd []string) {
				if cmd[2] == volNSScript {
					t.Cleanup(monoclock.Advance(volLogHoldLease - tc.left))
				}
				if cmd[2] == volNSScript && tc.before {
					edit(a)
				}
			})
			st := &volLogRunState{gate: volLogGate{mountID: mount}}
			_, n, err := volLogApply(context.Background(), st, sbx, mount, volLogFold(nil, entries), 0, func() bool { return false })
			st.gate.drop()
			if n["applied"] != 2 || (err != nil) != (tc.lost || tc.refused) {
				t.Fatalf("%v: %v", n, err)
			}

			matches := func(e *volimg.Entry) (is bool) {
				mu.Lock()
				defer mu.Unlock()
				for _, name := range []string{"adopt", "adoptNext"} { // nothing gives them
					f := reflect.ValueOf(&daemon).Elem().FieldByName(name)
					if r, ok := (*(*map[string]vold.AdoptEntry)(f.Addr().UnsafePointer()))["c"]; ok && volAdoptMatches(e, r) {
						is = true
					}
				}
				return is
			}
			if matches(at(c)) != tc.writers {
				t.Errorf("the moved file reads as the writer's: %v, want %v", !tc.writers, tc.writers)
			}
			edit(c)
			if matches(at(c)) {
				t.Error("what the program wrote reads as the writer's")
			}
		})
	}
}

// Moves are only begun while the hold of the commits is sure to outlast them
// and the correction of their records. What was recorded ahead of moves that
// were not begun is taken back.
func TestVolLogMovesNotBegun(t *testing.T) {
	const sbx, mount = "sbx_begin", "vm_begin"
	for _, tc := range []struct {
		name            string
		hold, record    time.Duration // what each takes
		refused, capped bool          // the records ahead; the agent has swap_files
	}{
		{"the hold comes late", volLogHoldLease - volSwapAfter + 2*time.Second, 0, false, true},
		{"the records take long", 0, volLogHoldLease - volSwapAfter - 4*time.Second, false, true},
		{"the records take long, an older agent", 0, volLogHoldLease - volSwapAfter - 4*time.Second, false, false},
		{"no answer to the records", 0, 0, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dr := newSwapDrive(t, sbx, mount)
			info := dr.rig.info
			dr.rig.info = func(mi *vold.MountInfo) { info(mi); mi.Policy.DriveLog = true }
			d := dr.has("d")
			dr.base = dr.commit("vc_base", d)
			e := volLogEntry{Seq: 1, Path: "c", Op: "mv", Vid: volimg.VidString([16]byte{2}), SrcPath: "d", SrcBaseVid: volimg.VidString(d.Vid), Commit: dr.commit("vc_head", dr.file("c", 2, 3))}
			dr.rig.hold = func(_ http.ResponseWriter, _ *http.Request, ms int64) bool {
				if ms > 0 {
					t.Cleanup(monoclock.Advance(tc.hold))
				}
				return false
			}
			var mu sync.Mutex
			var daemon vold.Mount // the records of a real one
			ahead := 0
			dr.rig.adopt = func(r *http.Request) {
				var b struct{ Adopt []vold.AdoptEntry }
				_ = json.NewDecoder(r.Body).Decode(&b)
				mu.Lock()
				defer mu.Unlock()
				daemon.Adopt(b.Adopt)
				if len(b.Adopt) > 0 && b.Adopt[0].Size >= 0 {
					ahead++
					t.Cleanup(monoclock.Advance(tc.record))
					if tc.refused {
						panic(http.ErrAbortHandler)
					}
				}
			}
			caps := []string{volGuestStageCap, volGuestSwapCap, volGuestMoveCap}
			if !tc.capped {
				caps = nil
			}
			volStageGuest(t, sbx, caps, func([]volSwapReq) ([]string, string) {
				t.Error("the agent was asked to move")
				return []string{"KEPT"}, ""
			}, func(cmd []string) {
				if cmd[2] == volNSScript {
					t.Error("the script was run")
				}
			})
			st := &volLogRunState{gate: volLogGate{mountID: mount}}
			left, _, err := volLogApply(context.Background(), st, sbx, mount, volLogFold(nil, []volLogEntry{e}), 0, func() bool { return false })
			st.gate.drop()
			if err == nil || len(left) != 1 {
				t.Errorf("%v, %d left: want the move planned again", err, len(left))
			}
			mu.Lock()
			defer mu.Unlock()
			if (ahead == 0) != (tc.hold > 0) {
				t.Errorf("recorded ahead %d times", ahead)
			}
			f := reflect.ValueOf(&daemon).Elem().FieldByName("adopt") // nothing gives them
			for p, r := range *(*map[string]vold.AdoptEntry)(f.Addr().UnsafePointer()) {
				if r.Gone || p == "c" && r.Size >= 0 {
					t.Errorf("%s is still recorded as moved: %+v", p, r)
				}
			}
		})
	}
}

// The script of an older agent ends while there is time to correct the records.
// If the agent does not answer it may still run, so the hold is left to lapse.
func TestVolLogScriptEndsInTheHold(t *testing.T) {
	const sbx = "sbx_script"
	var ms int
	silent := false
	fakeGuest(t, sbx, func(req map[string]json.RawMessage, c net.Conn) {
		if silent {
			_, _ = c.Read(make([]byte, 1)) // until the host has given up
			return
		}
		_ = json.Unmarshal(req["timeout_ms"], &ms)
		_ = writeJSON(c, volGuestFileResp{OK: true, Stdout: "KEPT\n"})
	})
	step := []volNSStep{{kind: 'R', e: volLogEntry{Path: "x"}}}
	for _, tc := range []struct{ hold, least, most time.Duration }{
		{volLogHoldLease, 9 * time.Second, 10 * time.Second},
		{volSwapAfter + volSwapTimeout, 4 * time.Second, volSwapTimeout},
	} {
		g := volGuestFS{sandboxID: sbx, root: t.TempDir(), held: &volHeld{}}
		g.held.extend(monoclock.Now(), tc.hold)
		_, err := g.nsScript(context.Background(), step, nil)
		if got := time.Duration(ms) * time.Millisecond; err != nil || got < tc.least || got > tc.most || g.held.unsure.Load() {
			t.Errorf("%s of the hold left: the script may take %s, %v", tc.hold, got, err)
		}
	}

	g := volGuestFS{sandboxID: sbx, root: t.TempDir(), held: &volHeld{}}
	ms = 0
	g.held.extend(monoclock.Now(), volSwapAfter)
	if _, err := g.nsScript(context.Background(), step, nil); !errors.Is(err, errVolNotAsked) || ms != 0 || g.held.unsure.Load() {
		t.Errorf("no time left: %v, the script was given %d ms", err, ms)
	}
	silent = true
	sock := filepath.Join(jailDirFor(sbx), "vsock.sock")
	if err := os.Rename(sock, sock+".later"); err != nil { // the agent takes no calls yet
		t.Fatal(err)
	}
	time.AfterFunc(1500*time.Millisecond, func() { _ = os.Rename(sock+".later", sock) })
	g.held.extend(monoclock.Now(), volSwapAfter+100*time.Millisecond)
	at := time.Now()
	_, err := g.nsScript(context.Background(), step, nil)
	if took := time.Since(at); err == nil || errors.Is(err, errVolNotAsked) || !g.held.unsure.Load() || took > 2500*time.Millisecond {
		t.Errorf("no answer: %v after %s, the hold is left to lapse: %v", err, took, g.held.unsure.Load())
	}
}

// Where the script of an older agent cannot say what it moved, the file counts
// as the guest's by now.
func TestVolLogScriptMoveWithoutItsCtime(t *testing.T) {
	const (
		sbx  = "sbx_noctime"
		at   = "3|7|regular file|2026-12-01 10:00:00.5 +0000"
		was  = "2026-12-01 10:00:00.7 +0000|"
		then = "|2026-12-01 10:00:01.5 +0000"
	)
	touched := fmt.Sprintf("OK %d", volSwapTouched)
	says := ""
	fakeGuest(t, sbx, func(_ map[string]json.RawMessage, c net.Conn) {
		_ = writeJSON(c, volGuestFileResp{OK: true, Stdout: says + "\n"})
	})
	g := volGuestFS{sandboxID: sbx, root: t.TempDir()}
	for line, want := range map[string]string{
		"KEPT":                             "KEPT",
		"OK " + was + at + then:            fmt.Sprintf("OK %d", time.Date(2026, 12, 1, 10, 0, 1, 5e8, time.UTC).UnixNano()),
		"OK " + was:                        touched,
		"OK " + was + at:                   touched,
		"OK " + was + at + "|no":           touched,
		"OK " + was + "4" + at[1:] + then:  touched, // written to since
		"OK " + then[1:] + "|" + at + then: touched, // and before
		"OK no|" + at + then:               touched,
	} {
		says = line
		if got, err := g.nsScript(context.Background(), []volNSStep{{kind: 'M', e: volLogEntry{Path: "b", SrcPath: "a"}, expSrc: at, src: volSwapExpect(at + "|" + was[:len(was)-1])}}, nil); err != nil || got[0] != want {
			t.Errorf("%q: %v %v, want %s", line, got, err, want)
		}
	}
}
