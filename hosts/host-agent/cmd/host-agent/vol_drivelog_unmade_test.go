package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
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

// A move or a removal of the log that the guest did not make leaves this
// mount's files as they were, so what a program then does with them is its own
// change. Recorded as made, it read as the writer's, and the volume's next
// version did not have it. That shows once the volume holds the files as they
// were before the writer's change, after a restore.
func TestVolLogStepsNotMade(t *testing.T) {
	const sbx, mount = "sbx_unmade", "vm_unmade"
	type tree = map[string]uint64 // a file's size says which it is, a folder has 0
	b, c, d := uint64(2), uint64(3), uint64(4)
	rm := func(p string) func(string) error {
		return func(dir string) error { return os.Remove(filepath.Join(dir, p)) }
	}
	nothing := func(string) error { return nil }
	for _, tc := range []struct {
		name     string
		files    tree
		log      []string // the writer's changes, "from to", or a folder it removed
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
	} {
		t.Run(tc.name, func(t *testing.T) {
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
					}
					lines = append(lines, l)
				}
				return lines, ""
			}, func(cmd []string) {
				if cmd[2] == volNSScript && caps == nil {
					put("c", 9) // the program does, so the script leaves both
				} else if cmd[2] == volNSScript {
					put("e/new", 1)
				}
			})
			for rest := volLogFold(nil, entries); len(rest) > 0; {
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
		{"in time", 1200 * time.Millisecond, true},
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
