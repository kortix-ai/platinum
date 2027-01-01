//go:build linux

package client2

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime/pprof"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

// fuseClients: n FUSE mounts of one volume, with their clients.
func fuseClients(t *testing.T, n int, mod func(*Config)) ([]string, []*Client) {
	if os.Getenv("SFS_FUSE_TEST") == "" || os.Geteuid() != 0 {
		t.Skip("set SFS_FUSE_TEST=1 and run as root")
	}
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "fusetest", t.TempDir(), false
	var kv metad.KV = metad.NewMemKV()
	if cl := os.Getenv("SFS_FUSE_FDB_CLUSTER"); cl != "" { // FoundationDB-backed metad (build with -tags fdb)
		k, err := metad.OpenKV("fdb", cl)
		if err != nil {
			t.Fatal(err)
		}
		kv = k
		cfg.Prefix = fmt.Sprintf("fusetest%d", time.Now().UnixNano())
	}
	s, err := metad.New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	var mu sync.Mutex
	byMnt := map[string]*Client{}
	testMounted = func(c *Client) { mu.Lock(); byMnt[c.cfg.Mountpoint] = c; mu.Unlock() }
	var mnts []string
	var cs []*Client
	for i := 0; i < n; i++ {
		m := filepath.Join(t.TempDir(), "m")
		os.MkdirAll(m, 0o755)
		c := Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "fv", Cache: t.TempDir(),
			ID: "fuse" + string(rune('a'+i)), Mountpoint: m, ReqTimeout: 5 * time.Second}
		if mod != nil {
			mod(&c)
		}
		go Mount(c)
		var got *Client
		for k := 0; k < 200 && got == nil; k++ {
			time.Sleep(25 * time.Millisecond)
			mu.Lock()
			got = byMnt[m]
			mu.Unlock()
		}
		if got == nil {
			t.Fatal("mount did not come up")
		}
		mnts = append(mnts, m)
		cs = append(cs, got)
	}
	t.Cleanup(func() {
		for _, c := range cs {
			c.testHold.Store(false)
		}
		for _, m := range mnts {
			syscall.Unmount(m, 2)
		}
		s.Close()
		testMounted = nil
	})
	return mnts, cs
}

func waitStat(t *testing.T, p string) {
	t.Helper()
	for i := 0; i < 400; i++ {
		if _, err := os.Stat(p); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("%s never appeared", p)
}

// git's create_tmpfile through the kernel: open(O_CREAT|O_EXCL) of
// objects/ab/tmp fails ENOENT, mkdir objects/ab answers EEXIST (another
// mount made it), and the retried open must find the directory although this
// mount's stream has not delivered that mkdir (the kernel's negative dentry
// for objects/ab and the client's cache both say it is missing).
func TestFUSEMkdirEEXISTThenCreate(t *testing.T) {
	for _, mode := range []struct {
		name string
		mod  func(*Config)
	}{
		{"shared", func(c *Config) { c.NoLeases = true }},
		{"leases", nil},
		{"shared-neg1s", func(c *Config) { c.NoLeases = true; c.NegTimeout = time.Second }},
	} {
		t.Run(mode.name, func(t *testing.T) {
			m, cs := fuseClients(t, 2, mode.mod)
			a, b := m[0], m[1]
			if err := os.Mkdir(filepath.Join(a, "objects"), 0o755); err != nil {
				t.Fatal(err)
			}
			waitStat(t, filepath.Join(b, "objects"))
			fails := 0
			for i := 0; i < 20; i++ {
				xx := filepath.Join("objects", string(rune('a'+i))+"x")
				if _, err := os.Stat(filepath.Join(b, xx)); !os.IsNotExist(err) {
					t.Fatalf("stat %s: %v", xx, err)
				}
				cs[1].testHold.Store(true)
				if err := os.Mkdir(filepath.Join(a, xx), 0o755); err != nil {
					t.Fatal(err)
				}
				tmp := filepath.Join(b, xx, "tmp_obj")
				f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o444)
				if err == nil {
					f.Close()
					cs[1].testHold.Store(false)
					continue // the lookup happened to reach metad (not stale): nothing to test this round
				}
				if err := os.Mkdir(filepath.Join(b, xx), 0o755); !os.IsExist(err) {
					t.Fatalf("mkdir %s on b: %v, want EEXIST", xx, err)
				}
				f, err = os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o444)
				if err != nil {
					fails++
					t.Logf("round %d: create %s after mkdir EEXIST: %v", i, tmp, err)
				} else {
					f.Close()
				}
				cs[1].testHold.Store(false)
			}
			if fails > 0 && mode.name != "shared-neg1s" {
				t.Fatalf("%d/20 creates after mkdir EEXIST failed", fails)
			}
			if mode.name == "shared-neg1s" {
				t.Logf("with kernel negative dentries (neg-timeout 1s): %d/20 creates after mkdir EEXIST failed", fails)
			}
		})
	}
}

// unlink answering ENOENT (another mount removed the file): stat right after
// must not find it, though the kernel had a positive dentry and the stream lags.
func TestFUSEUnlinkENOENTThenStat(t *testing.T) {
	m, cs := fuseClients(t, 2, func(c *Config) { c.NoLeases = true })
	a, b := m[0], m[1]
	os.Mkdir(filepath.Join(a, "d"), 0o755)
	bad := 0
	for i := 0; i < 20; i++ {
		n := filepath.Join("d", "f"+string(rune('a'+i)))
		os.WriteFile(filepath.Join(a, n), []byte("x"), 0o644)
		waitStat(t, filepath.Join(b, n))
		cs[1].testHold.Store(true)
		if err := os.Remove(filepath.Join(a, n)); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(filepath.Join(b, n)); !os.IsNotExist(err) {
			t.Fatalf("unlink %s on b: %v, want ENOENT", n, err)
		}
		if _, err := os.Stat(filepath.Join(b, n)); !os.IsNotExist(err) {
			bad++
			t.Logf("round %d: stat %s after unlink ENOENT: %v", i, n, err)
		}
		cs[1].testHold.Store(false)
	}
	if bad > 0 {
		t.Fatalf("%d/20 stats after unlink ENOENT found the file", bad)
	}
}

// The gitcas "is not a valid object" errors: git mktree ignores a failed
// object write (it prints "error: unable to create temporary file" and the
// tree's id, exit 0), so the next git commit-tree dies "<tree> is not a
// valid object". The failed write is the mkdir-EEXIST-then-create class
// above: the tree's objects/xx dir was just made by another mount. Run with
// git: mount b (stream lagging) writes a tree whose objects/xx mount a made.
func TestFUSEGitMktreeIntoDirFromOtherMount(t *testing.T) {
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("no git")
	}
	m, cs := fuseClients(t, 2, func(c *Config) { c.NoLeases = true })
	a, b := m[0], m[1]
	env := append(os.Environ(), "HOME="+t.TempDir(), "GIT_CONFIG_NOSYSTEM=1", "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t",
		"GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
	git := func(stdin string, args ...string) (string, string, error) {
		cmd := exec.Command(gitBin, args...)
		cmd.Env = env
		cmd.Stdin = strings.NewReader(stdin)
		var out, errb strings.Builder
		cmd.Stdout, cmd.Stderr = &out, &errb
		err := cmd.Run()
		return strings.TrimSpace(out.String()), strings.TrimSpace(errb.String()), err
	}
	ga, gb := filepath.Join(a, "repo.git"), filepath.Join(b, "repo.git")
	if _, e, err := git("", "init", "-q", "--bare", ga); err != nil {
		t.Fatal(e, err)
	}
	git("", "--git-dir="+ga, "config", "core.createObject", "rename")
	waitStat(t, filepath.Join(gb, "objects"))
	rounds := 0
	for i := 0; i < 10; i++ {
		blob, e, err := git(fmt.Sprintf("blob %d\n", i), "--git-dir="+gb, "hash-object", "-w", "--stdin")
		if err != nil {
			t.Fatal(e, err)
		}
		line := fmt.Sprintf("100644 blob %s\tf%d\n", blob, i)
		tree, _, err := git(line, "--git-dir="+gb, "mktree", "--missing") // its id (writes it too, harmlessly)
		if err != nil {
			t.Fatal(err)
		}
		// make a fresh tree id: drop the object b just wrote, and its dir
		os.Remove(filepath.Join(gb, "objects", tree[:2], tree[2:]))
		if os.Remove(filepath.Join(gb, "objects", tree[:2])) != nil {
			continue // the dir holds other objects (the blob): not a fresh dir
		}
		gone := false
		for k := 0; k < 400 && !gone; k++ { // a sees the dir gone
			_, err := os.Stat(filepath.Join(ga, "objects", tree[:2]))
			gone = os.IsNotExist(err)
			time.Sleep(10 * time.Millisecond)
		}
		if !gone {
			t.Fatalf("round %d: a still sees objects/%s", i, tree[:2])
		}
		rounds++
		os.ReadDir(filepath.Join(gb, "objects")) // b: the listing without xx
		cs[1].testHold.Store(true)
		if err := os.Mkdir(filepath.Join(ga, "objects", tree[:2]), 0o755); err != nil {
			t.Fatal(err)
		}
		got, e, err := git(line, "--git-dir="+gb, "mktree")
		if err != nil || got != tree || e != "" {
			t.Fatalf("round %d: mktree on b: %q %q %v", i, got, e, err)
		}
		if _, e, err := git("", "--git-dir="+gb, "commit-tree", tree, "-m", "x"); err != nil {
			t.Fatalf("round %d: commit-tree on b: %s %v", i, e, err)
		}
		cs[1].testHold.Store(false)
	}
	if rounds < 5 {
		t.Fatalf("only %d rounds ran", rounds)
	}
}

// Open by path through FUSE while another mount replaces the file by rename
// in a tight loop: errors the application sees after the kernel's own ESTALE
// retry, per 100k opens; leases on and off, with and without a delay
// injected between the kernel's LOOKUP and OPEN. A measurement (logged);
// it fails only on a wrong read (bytes of no version written).
// SFS_FUSE_STRESS_N = opens per case (default 2000).
func TestFUSEOpenUnderRenameStress(t *testing.T) {
	n := 2000
	if v := os.Getenv("SFS_FUSE_STRESS_N"); v != "" {
		fmt.Sscan(v, &n)
	}
	for _, leases := range []bool{false, true} {
		for _, delay := range []time.Duration{0, 2 * time.Millisecond} {
			t.Run(fmt.Sprintf("leases=%v/delay=%v", leases, delay), func(t *testing.T) {
				mnts, _ := fuseClients(t, 2, func(c *Config) { c.NoLeases = !leases })
				a, b := mnts[0], mnts[1]
				os.MkdirAll(filepath.Join(a, "d"), 0o755)
				os.WriteFile(filepath.Join(a, "d", "f"), []byte("v-0000000"), 0o644)
				waitStat(t, filepath.Join(b, "d", "f"))
				stop := make(chan struct{})
				var wg sync.WaitGroup
				wg.Add(1)
				go func() { // writer: replace d/f by rename, as fast as it goes
					defer wg.Done()
					for i := 1; ; i++ {
						select {
						case <-stop:
							return
						default:
						}
						tmp := filepath.Join(a, "d", fmt.Sprintf(".f.%d", i%4))
						if os.WriteFile(tmp, []byte(fmt.Sprintf("v-%07d", i)), 0o644) == nil {
							os.Rename(tmp, filepath.Join(a, "d", "f"))
						}
					}
				}()
				testFuseOpenDelay.Store(int64(delay))
				var opsMu sync.Mutex
				seen := map[string]int{} // requests from an armed thread (reval.go)
				revalTestOps = func(op string) { opsMu.Lock(); seen[op]++; opsMu.Unlock() }
				defer func() { revalTestOps = nil }()
				errs := map[string]int{}
				p := filepath.Join(b, "d", "f")
				// a read stuck over 3 s: dump every goroutine once (where the
				// reader waits) to $SFS_FUSE_STRESS_DUMP
				var cur atomic.Int64
				dumped := false
				wdStop := make(chan struct{})
				defer close(wdStop)
				if dp := os.Getenv("SFS_FUSE_STRESS_DUMP"); dp != "" {
					go func() {
						for {
							select {
							case <-wdStop:
								return
							case <-time.After(500 * time.Millisecond):
							}
							if st := cur.Load(); st != 0 && time.Since(time.Unix(0, st)) > 3*time.Second && !dumped {
								dumped = true
								if f, err := os.Create(fmt.Sprintf("%s-leases%v-delay%v.txt", dp, leases, delay)); err == nil {
									pprof.Lookup("goroutine").WriteTo(f, 2)
									f.Close()
								}
							}
						}
					}()
				}
				for i := 0; i < n; i++ {
					cur.Store(time.Now().UnixNano())
					got, err := os.ReadFile(p)
					cur.Store(0)
					if err != nil {
						errs[err.(*os.PathError).Err.Error()]++
						continue
					}
					if len(got) != 9 || !strings.HasPrefix(string(got), "v-") {
						t.Errorf("read %q: not a version anyone wrote", got)
					}
				}
				testFuseOpenDelay.Store(0)
				close(stop)
				wg.Wait()
				var parts []string
				total := 0
				for e, k := range errs {
					parts = append(parts, fmt.Sprintf("%s=%d", e, k))
					total += k
				}
				opsMu.Lock()
				var sp []string
				for op, k := range seen {
					sp = append(sp, fmt.Sprintf("%s=%d", op, k))
				}
				opsMu.Unlock()
				t.Logf("STRESS leases=%v delay=%v: %d opens, %d errors (%.1f per 100k): %s | armed-thread requests: %s", leases, delay, n, total, float64(total)*1e5/float64(n), strings.Join(parts, " "), strings.Join(sp, " "))
			})
		}
	}
}

// O_EXCL create answering EEXIST in a dir this mount had leased: the
// kernel's negative dentry for the name was handed out under the lease
// (lease-long TTL), another mount's create recalled the lease and made the
// name, and this mount's create, now shared, got EEXIST from metad. A stat
// right after must find the file although this mount's stream has not
// delivered the other create, and before this mount's own queued kernel
// invalidations ran (the kernel drops the dentry of an EEXIST create).
func TestFUSELeasedNegThenCreateEEXIST(t *testing.T) {
	for _, mode := range []struct {
		name string
		exp  string
	}{{"default", ""}, {"leasettl", "leasettl"}} {
		t.Run(mode.name, func(t *testing.T) {
			m, cs := fuseClients(t, 2, func(c *Config) { c.Exp = mode.exp })
			a, b := m[0], m[1]
			bad := 0
			for i := 0; i < 10; i++ {
				d := fmt.Sprintf("d%d", i)
				if err := os.Mkdir(filepath.Join(a, d), 0o755); err != nil { // a leases d
					t.Fatal(err)
				}
				in, errno := cs[0].lookup(1, d)
				if errno != 0 {
					t.Fatal(errno)
				}
				for k := 0; k < 200 && !cs[0].isLoaded(in.Ino); k++ {
					os.WriteFile(filepath.Join(a, d, fmt.Sprintf("f%d", k)), []byte("x"), 0o644)
					time.Sleep(5 * time.Millisecond)
				}
				if !cs[0].isLoaded(in.Ino) {
					t.Fatalf("%s: a never loaded it under a lease", d)
				}
				p := filepath.Join(d, "obj")
				var st syscall.Stat_t
				if err := syscall.Stat(filepath.Join(a, p), &st); err != syscall.ENOENT { // negative entry under the lease
					t.Fatalf("stat %s on a: %v", p, err)
				}
				cs[0].testHold.Store(true) // a's stream lags: b's create reaches a only through metad's EEXIST
				fd, err := syscall.Open(filepath.Join(b, p), syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL, 0o644)
				if err != nil {
					t.Fatalf("create %s on b: %v", p, err)
				}
				syscall.Close(fd)
				// a's own invalidations wait too: the stat must not depend
				// on the notifier winning the race against it
				cs[0].notif.holdQueue(true)
				_, err = syscall.Open(filepath.Join(a, p), syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL, 0o644)
				if err != syscall.EEXIST {
					t.Fatalf("create %s on a: %v, want EEXIST", p, err)
				}
				if err := syscall.Stat(filepath.Join(a, p), &st); err != nil {
					bad++
					t.Logf("round %d: stat %s right after create EEXIST: %v", i, p, err)
				}
				cs[0].notif.holdQueue(false)
				cs[0].testHold.Store(false)
			}
			if bad > 0 {
				t.Fatalf("%d/10 stats after create EEXIST did not find the file", bad)
			}
		})
	}
}

// Both the kernel view and a second mount must distinguish 000 from an
// omitted create mode, including a chmod folded into a leased create.
func TestFUSEZeroPermissions(t *testing.T) {
	m, _ := fuseClients(t, 2, nil)
	if err := os.Mkdir(filepath.Join(m[0], "private"), 0); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"created", "changed"} {
		mode := os.FileMode(0)
		if name == "changed" {
			mode = 0600
		}
		p := filepath.Join(m[0], name)
		if err := os.WriteFile(p, []byte("private"), mode); err != nil {
			t.Fatal(err)
		}
		if name == "changed" {
			if err := os.Chmod(p, 0); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, root := range m {
		for _, name := range []string{"private", "created", "changed"} {
			p := filepath.Join(root, name)
			waitStat(t, p)
			fi, err := os.Stat(p)
			if err != nil {
				t.Fatal(err)
			}
			if fi.Mode().Perm() != 0 {
				t.Errorf("%s: got %o, want 000", p, fi.Mode().Perm())
			}
		}
	}
}
