package volimg

import (
	"errors"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"sort"
	"strings"
	"syscall"
	"testing"
)

// checkFull diffs the image in full against the base: the ops must give an
// index equal to a full walk.
func (r *deltaRig) checkFull(name string, fs *Volfs, id string, full []EntryOp) {
	r.t.Helper()
	d := &deltaRun{ctx: r.ctx, fs: fs, base: r.base, vid: VidOf(id), now: map[uint32]*Entry{}, emitted: map[string]bool{},
		paths: NewPathBudget(), walked: map[uint32]string{}, rescannedAt: map[string]bool{}}
	r.must(d.fullDiff())
	x, err := WriteIndex(r.ctx, r.st, "org", r.base, d.ops)
	r.must(err)
	if err := DiffFullIndex(r.ctx, x, full, nil); err != nil {
		r.t.Fatalf("%s: full diff: %v", name, err)
	}
}

// debugfs runs requests against the image once the helper is closed: the
// changes pt-volfs has no call for (a second link, an inode left in use with
// no name, as an unlinked file still open is).
func debugfs(r *deltaRig, reqs ...string) {
	r.t.Helper()
	if _, err := exec.LookPath("debugfs"); err != nil {
		r.t.Skip("debugfs is not installed")
	}
	prev := r.raw
	r.raw = func() {
		if prev != nil {
			prev()
		}
		f, err := os.CreateTemp(r.t.TempDir(), "debugfs")
		r.must(err)
		_, err = f.WriteString(strings.Join(reqs, "\n") + "\n")
		r.must(err)
		f.Close()
		out, err := exec.Command("debugfs", "-w", "-f", f.Name(), r.img).CombinedOutput()
		if err != nil {
			r.t.Fatalf("debugfs %q: %v\n%s", reqs, err, out)
		}
	}
}

// e2fsckD rebuilds every directory's index (htree) once the helper is
// closed, moving their blocks.
func e2fsckD(r *deltaRig) {
	prev := r.raw
	r.raw = func() {
		if prev != nil {
			prev()
		}
		out, err := exec.Command("e2fsck", "-fyD", r.img).CombinedOutput()
		var ee *exec.ExitError
		if err != nil && !(errors.As(err, &ee) && ee.ExitCode() == 1) {
			r.t.Fatalf("e2fsck -fyD: %v\n%s", err, out)
		}
	}
}

func inoOf(r *deltaRig, fs *Volfs, p string) uint64 {
	e, err := fs.Stat(p)
	r.must(err)
	return e.Ino
}

// Changes a container runtime makes on its disk, and ones pt-volfs has no
// call for, each indexed as a full walk does and without one.
func TestBuildDeltaOverlayChurn(t *testing.T) {
	type step = deltaStep
	cases := []deltaCase{
		{"hard links", []step{
			{"ln a/f0 b/l0, ln a/f1 a/l1", func(r *deltaRig, fs *Volfs) {
				debugfs(r, "ln /a/f0 /b/l0", fmt.Sprintf("sif <%d> links_count 2", inoOf(r, fs, "a/f0")),
					"ln /a/f1 /a/l1", fmt.Sprintf("sif <%d> links_count 2", inoOf(r, fs, "a/f1")))
			}},
			{"rm a/f0 (b/l0 stays)", func(r *deltaRig, fs *Volfs) {
				if _, err := fs.Stat("b/l0"); err != nil {
					r.t.Fatalf("debugfs made no link: %v", err)
				}
				r.must(fs.Remove("a/f0", false))
			}},
		}},
		{"unlinked while open", []step{
			{"unlink a/f2, its inode stays in use with no link", func(r *deltaRig, fs *Volfs) {
				debugfs(r, "unlink /a/f2", fmt.Sprintf("sif <%d> links_count 0", inoOf(r, fs, "a/f2")))
			}},
		}},
		{"whiteouts and an opaque dir", []step{
			{"mknod whiteouts, opaque xattr", func(r *deltaRig, fs *Volfs) {
				for _, p := range []string{"a/f3", "b/wh"} {
					if p == "a/f3" {
						r.must(fs.Remove(p, false))
					}
					_, err := fs.Mknod(p, Attrs{Mode: syscall.S_IFCHR})
					r.must(err)
				}
				mkdir(r, fs, "a/opq")
				blob := append([]byte("trusted.overlay.opaque\x00"), 1, 0, 'y')
				_, err := fs.SetAttr("a/opq", Attrs{Mode: 0o755, MtimeNs: 1_700_000_000_000_000_000}, true, blob)
				r.must(err)
			}},
		}},
		{"directory replaced by a file", []step{
			{"mkdir a/d/e, files", func(r *deltaRig, fs *Volfs) {
				mkdir(r, fs, "a/d")
				mkdir(r, fs, "a/d/e")
				mkfile(r, fs, "a/d/e/x")
			}},
			{"rm -r a/d, create file a/d", func(r *deltaRig, fs *Volfs) {
				discard(r, fs, "a/d", true)
				mkfile(r, fs, "a/d")
			}},
		}},
		{"layer moved into another, the old one deleted", []step{
			{"layer l1", func(r *deltaRig, fs *Volfs) {
				mkdir(r, fs, "l1")
				mkdir(r, fs, "l1/diff")
				for i := 0; i < 20; i++ {
					mkdata(r, fs, fmt.Sprintf("l1/diff/f%d", i), 4)
				}
			}},
			{"mv l1/diff a/diff, rm -r l1", func(r *deltaRig, fs *Volfs) {
				r.must(fs.Rename("l1/diff", "a/diff"))
				discard(r, fs, "l1", true)
			}},
		}},
		{"htree directory split", []step{
			{"fill a, index it", func(r *deltaRig, fs *Volfs) {
				for i := 0; i < 600; i++ {
					mkfile(r, fs, fmt.Sprintf("a/entry-with-a-long-name-%04d", i))
				}
				e2fsckD(r)
			}},
			{"grow a past its leaves, remove some", func(r *deltaRig, fs *Volfs) {
				for i := 600; i < 1400; i++ {
					mkfile(r, fs, fmt.Sprintf("a/entry-with-a-long-name-%04d", i))
				}
				for i := 0; i < 1400; i += 5 {
					r.must(fs.Remove(fmt.Sprintf("a/entry-with-a-long-name-%04d", i), false))
				}
			}},
			{"rebuild every index again", func(r *deltaRig, fs *Volfs) { e2fsckD(r) }},
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := newDeltaRig(t)
			r.checkFullDiff = true
			r.commit("populate", func(fs *Volfs) { populate(r, fs) })
			for _, s := range c.steps {
				r.commit(s.name, func(fs *Volfs) { s.change(r, fs) })
			}
			for i, st := range r.stats {
				if st.FullRescan {
					t.Errorf("commit %d fell back to a full rescan: %+v", i, st)
				}
			}
		})
	}
}

// A directory of 20k files (100k with PT_VOLFS_BIG=1 and no race detector:
// the same htree delta path, at several minutes and too much for CI):
// created, then thinned and refilled with renames from another directory.
// The files are empty, so the image holds little beyond inode tables and
// the directory itself.
func TestBuildDeltaHugeDirectory(t *testing.T) {
	if testing.Short() {
		t.Skip("short")
	}
	n := 20_000
	if os.Getenv("PT_VOLFS_BIG") == "1" && !raceEnabled {
		n = 100_000
	}
	r := newDeltaRigSized(t, 128<<20, n+n/5)
	r.checkFullDiff = true
	r.commit(fmt.Sprintf("%d files", n), func(fs *Volfs) {
		populate(r, fs)
		mkdir(r, fs, "big")
		for i := 0; i < n; i++ {
			mkfile(r, fs, fmt.Sprintf("big/f%06d", i))
		}
	})
	r.commit("thin big, move b's files in", func(fs *Volfs) {
		for i := 0; i < n; i += 97 {
			r.must(fs.Remove(fmt.Sprintf("big/f%06d", i), false))
		}
		for i := 0; i < 4; i++ {
			r.must(fs.Rename(fmt.Sprintf("b/f%d", i), fmt.Sprintf("big/from-b-%d", i)))
		}
		mkfile(r, fs, "big/zz-last")
	})
	for i, st := range r.stats {
		if st.FullRescan {
			t.Errorf("commit %d fell back to a full rescan: %+v", i, st)
		}
	}
}

// Random churn: every commit's delta, and a full diff of it, index what a
// full walk does, and no commit falls back to the full diff. One seed runs
// with a dirent scan bound small enough that only skipping freed blocks
// keeps its commits deltas.
func TestBuildDeltaRandomChurn(t *testing.T) {
	type run struct {
		seed int64
		scan int
	}
	runs := []run{{1, 0}, {2, 0}, {3, 0}, {4, 0}, {5, 32}}
	commits := 25
	if testing.Short() {
		runs, commits = []run{runs[0], runs[4]}, 8
	}
	for _, rn := range runs {
		seed := rn.seed
		t.Run(fmt.Sprintf("%d scan=%d", seed, rn.scan), func(t *testing.T) {
			if rn.scan > 0 {
				old := maxDirentScan
				maxDirentScan = rn.scan
				t.Cleanup(func() { maxDirentScan = old })
			}
			rng := rand.New(rand.NewSource(seed))
			r := newDeltaRigSized(t, 256<<20, 0)
			r.checkFullDiff = true
			files := map[string]bool{}
			dirs := map[string]bool{"": true}
			n := 0
			pick := func(m map[string]bool) string {
				ks := make([]string, 0, len(m))
				for k := range m {
					ks = append(ks, k)
				}
				sort.Strings(ks)
				if len(ks) == 0 {
					return ""
				}
				return ks[rng.Intn(len(ks))]
			}
			under := func(p string) {
				for k := range files {
					if IsUnder(k, p) {
						delete(files, k)
					}
				}
				for k := range dirs {
					if k != "" && IsUnder(k, p) {
						delete(dirs, k)
					}
				}
			}
			moveUnder := func(from, to string) {
				for _, m := range []map[string]bool{files, dirs} {
					var ks []string
					for k := range m {
						if k != "" && IsUnder(k, from) {
							ks = append(ks, k)
						}
					}
					for _, k := range ks {
						delete(m, k)
						m[to+k[len(from):]] = true
					}
				}
			}
			empty := func(d string) bool {
				for _, m := range []map[string]bool{files, dirs} {
					for k := range m {
						if k != "" && ParentOf(k) == d {
							return false
						}
					}
				}
				return true
			}
			var linked []string
			for c := 0; c < commits; c++ {
				r.commit(fmt.Sprintf("commit %d", c), func(fs *Volfs) {
					// debugfs refuses a link into a full directory: drop the
					// ones it did not make.
					for _, p := range linked {
						if _, err := fs.Stat(p); err != nil {
							delete(files, p)
						}
					}
					linked = nil
					var links []string
					for k := 0; k < 3+rng.Intn(30); k++ {
						n++
						dir := pick(dirs)
						name := Join(dir, fmt.Sprintf("n%d", n))
						switch op := rng.Intn(12); {
						case op < 3:
							if rng.Intn(3) == 0 {
								mkdata(r, fs, name, uint64(1+rng.Intn(64)))
							} else {
								mkfile(r, fs, name)
							}
							files[name] = true
						case op < 5:
							mkdir(r, fs, name)
							dirs[name] = true
						case op < 6 && len(files) > 0:
							p := pick(files)
							discard(r, fs, p, false)
							delete(files, p)
						case op < 7 && len(dirs) > 1:
							p := pick(dirs)
							if p == "" {
								break
							}
							discard(r, fs, p, true)
							under(p)
						case op < 8:
							// A file or a directory to a new name in any directory.
							var p string
							if rng.Intn(2) == 0 {
								p = pick(files)
							} else {
								p = pick(dirs)
							}
							if p == "" || IsUnder(dir, p) {
								break
							}
							r.must(fs.Rename(p, name))
							if files[p] {
								delete(files, p)
								files[name] = true
							} else {
								moveUnder(p, name)
							}
						case op < 9:
							_, err := fs.Mknod(name, Attrs{Mode: syscall.S_IFCHR})
							r.must(err)
							files[name] = true
						case op < 10:
							// mv onto an existing file (an atomic replace), and a
							// create that can take the freed inode.
							src, dst := pick(files), pick(files)
							if src == "" || src == dst {
								break
							}
							r.must(fs.Remove(dst, false))
							r.must(fs.Rename(src, dst))
							delete(files, src)
							mkfile(r, fs, name)
							files[name] = true
						case op < 11:
							// mv an empty directory onto another.
							var ds []string
							for k := range dirs {
								if k != "" && empty(k) {
									ds = append(ds, k)
								}
							}
							sort.Strings(ds)
							if len(ds) < 2 {
								break
							}
							i := rng.Intn(len(ds))
							j := (i + 1 + rng.Intn(len(ds)-1)) % len(ds)
							src, dst := ds[i], ds[j]
							r.must(fs.Remove(dst, false))
							r.must(fs.Rename(src, dst))
							delete(dirs, src)
							if dir == src {
								name = Join(dst, BaseOf(name))
							}
							mkdir(r, fs, name)
							dirs[name] = true
						default:
							if p := pick(files); p != "" {
								links = append(links, p, name)
							}
						}
					}
					// Second links, through debugfs once the helper is closed.
					var reqs []string
					seen := map[string]bool{}
					for i := 0; i+1 < len(links); i += 2 {
						src, dst := links[i], links[i+1]
						if !files[src] || seen[src] || !dirs[ParentOf(dst)] {
							continue
						}
						seen[src] = true
						e, err := fs.Stat(src)
						r.must(err)
						reqs = append(reqs, fmt.Sprintf("ln /%s /%s", src, dst), fmt.Sprintf("sif <%d> links_count %d", e.Ino, e.Nlink+1))
						files[dst] = true
						linked = append(linked, dst)
					}
					if len(reqs) > 0 {
						debugfs(r, reqs...)
					}
				})
			}
			for i, st := range r.stats {
				if st.FullRescan {
					t.Errorf("commit %d fell back to a full rescan: %+v", i, st)
				}
			}
		})
	}
}
