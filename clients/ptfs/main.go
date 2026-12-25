// Command ptfs mounts a Platinum volume on any Linux or macOS machine.
//
// A shared volume (the default type) mounts read-write and live: what this
// machine writes is uploaded when a file is closed (FUSE) or has had no
// write for a second (NFS), and what other machines and sandboxes write
// shows up within the refresh interval. A block volume, a mount pinned
// with --at, or a key that may only read mounts read-only. Everything goes
// through the public files API, which owns what every read and write means.
// Linux uses FUSE; macOS (or --nfs) uses an NFSv3 server on 127.0.0.1
// mounted by the OS's own NFS client, with no kernel extension.
//
//	ptfs mount [flags] VOLUME DIR
//	ptfs unmount DIR
//	ptfs version
//
// The API key comes from PT_API_KEY or PLATINUM_API_KEY, or from the
// --profile entry of ~/.config/platinum/credentials. It is never printed and
// never accepted as an argument.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var version = "0.2.0" // set by the release build (-ldflags -X main.version=...)

var quiet bool

func logf(format string, a ...any) {
	if !quiet {
		fmt.Fprintf(os.Stderr, "ptfs: "+format+"\n", a...)
	}
}

func onSignal(f func()) {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGINT, syscall.SIGTERM)
	go func() { <-ch; f() }()
}

func apiKey(profile string) (string, error) {
	for _, k := range []string{"PT_API_KEY", "PLATINUM_API_KEY"} {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v, nil
		}
	}
	home, _ := os.UserHomeDir()
	b, err := os.ReadFile(filepath.Join(home, ".config", "platinum", "credentials"))
	if err != nil {
		return "", fmt.Errorf("no API key: set PT_API_KEY or log in with pt")
	}
	for _, line := range strings.Split(string(b), "\n") {
		k, v, ok := strings.Cut(line, "=")
		if ok && strings.TrimSpace(k) == profile {
			return strings.TrimSpace(v), nil
		}
	}
	return "", fmt.Errorf("no credentials profile %q", profile)
}

const usage = `usage:
  ptfs mount [flags] VOLUME DIR    mount a volume (runs until unmounted)
  ptfs unmount DIR                 unmount it (pending writes are saved first)
  ptfs version`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	switch os.Args[1] {
	case "version", "--version":
		fmt.Println(version)
	case "mount":
		mountCmd(os.Args[2:])
	case "unmount", "umount":
		if len(os.Args) != 3 {
			fmt.Fprintln(os.Stderr, usage)
			os.Exit(2)
		}
		if err := unmount(os.Args[2]); err != nil {
			fail(err)
		}
	default:
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
}

func mountCmd(args []string) {
	fl := flag.NewFlagSet("mount", flag.ExitOnError)
	api := fl.String("api", envOr("PT_API_URL", "https://api.platinum.dev"), "API base URL")
	at := fl.String("at", "", "mount this commit, stamp or tag, read-only (default: the live head)")
	readOnly := fl.Bool("read-only", false, "never write")
	profile := fl.String("profile", "default", "credentials profile")
	useNFS := fl.Bool("nfs", runtime.GOOS != "linux", "serve over NFS loopback instead of FUSE")
	cacheDir := fl.String("cache", defaultCache(), "content cache directory")
	cacheMax := fl.Int64("cache-max-mb", 10<<10, "content cache size cap, MiB (0: no cap)")
	refresh := fl.Duration("refresh", 2*time.Second, "how often a live mount checks for changes from elsewhere")
	idle := fl.Duration("idle", time.Second, "NFS: upload a file after this long without a write")
	conc := fl.Int("concurrency", 8, "requests in flight at most")
	rate := fl.Float64("rate", 20, "requests per second at most")
	debug := fl.Bool("debug", false, "log every FUSE request")
	keepOwner := fl.Bool("keep-owner", false, "show the volume's own uid/gid instead of the mounting user's")
	fl.BoolVar(&quiet, "quiet", false, "no progress output")
	_ = fl.Parse(args)
	if fl.NArg() != 2 {
		fmt.Fprintln(os.Stderr, "usage: ptfs mount [flags] VOLUME DIR")
		fl.PrintDefaults()
		os.Exit(2)
	}
	vol, dir := fl.Arg(0), fl.Arg(1)
	if v, ref, ok := strings.Cut(vol, "@"); ok && *at == "" {
		vol, *at = v, ref
	}
	key, err := apiKey(*profile)
	if err != nil {
		fail(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	a := NewAPI(*api, key, vol, *conc, *rate)
	inf, err := a.Info(ctx)
	if err != nil {
		fail(fmt.Errorf("volume %s: %w", vol, err))
	}
	shared := inf.Type == "sharedfs"
	live := shared && *at == ""
	writable := live && !*readOnly
	switch {
	case !shared && !*readOnly:
		logf("%s is a block volume: it mounts read-only, as of its head now", vol)
	case shared && *at != "" && !*readOnly:
		logf("--at mounts read-only")
	}
	if writable {
		ok, err := a.CanWrite(ctx)
		if err != nil {
			fail(fmt.Errorf("volume %s: %w", vol, err))
		}
		if !ok {
			logf("this API key may only read %s: mounting read-only", vol)
			writable = false
		}
	}

	t0 := time.Now()
	commit, entries, err := a.List(ctx, *at)
	if err != nil {
		fail(fmt.Errorf("list %s: %w", vol, err))
	}
	if commit == "" && !live {
		fail(fmt.Errorf("list %s: the API did not say which commit it listed", vol))
	}
	tree := BuildTree(commit, entries)
	if !*keepOwner {
		// A volume's owners are the sandbox's (often root or 1000); on
		// another machine they mean nothing, and tools like git refuse a
		// repository someone else owns. Show everything as the mounting user.
		tree.SetOwner(uint32(os.Getuid()), uint32(os.Getgid()))
	}
	files, bytes := tree.Stats()
	logf("listed %s: %d files, %s, in %.2fs", vol, files, human(bytes), time.Since(t0).Seconds())
	// Uploads use their own context: an unmount must not cut one short.
	v, err := OpenVolume(context.Background(), a, tree, Options{
		Live: live, Writable: writable, CacheRoot: *cacheDir, CacheMax: *cacheMax << 20,
		FlushOnRelease: !*useNFS, Idle: *idle, LocalOnly: macMetadata,
	})
	if err != nil {
		fail(err)
	}
	if writable {
		if inf.ID == "" {
			fail(fmt.Errorf("volume has no stable ID for write recovery"))
		}
		home, e := os.UserConfigDir()
		if e != nil {
			fail(e)
		}
		// Use the immutable ID even if the name is reassigned while we are mounted.
		a.volume = inf.ID
		v.stageDir = filepath.Join(home, "platinum", "ptfs", "pending", safe(a.base+"\x00"+inf.ID))
		if e = os.MkdirAll(v.stageDir, 0700); e != nil {
			fail(e)
		}
		if e = v.recoverWrites(); e != nil {
			fail(e)
		}
	}
	label := vol
	if !live {
		label += "@" + commit
	}
	started := func() {
		if writable {
			go v.Flusher(ctx)
		}
		go v.Refresher(ctx, *refresh)
		go func() {
			for {
				v.PruneCache()
				select {
				case <-ctx.Done():
					return
				case <-time.After(5 * time.Minute):
				}
			}
		}()
	}
	if *useNFS {
		err = mountNFS(ctx, v, dir, label, started)
	} else {
		err = mountFUSE(v, dir, *debug, label, started)
	}
	cancel()
	if writable {
		// Whatever is still pending is saved before exiting, retried for
		// up to two minutes (a rate limit or a network blip passes).
		n := v.FlushAll()
		for wait, deadline := time.Second, time.Now().Add(2*time.Minute); n > 0 && time.Now().Before(deadline); wait = min(2*wait, 15*time.Second) {
			logf("%d file(s) not saved yet; retrying in %s", n, wait)
			time.Sleep(wait)
			n = v.FlushAll()
		}
		if n > 0 {
			logf("%d file(s) could not be saved; their bytes were not uploaded", n)
			os.Exit(1)
		}
	}
	if err != nil {
		fail(err)
	}
	logf("unmounted; %d fetches (%s), %d cache hits, %d uploads (%s)", v.Fetches.Load(), human(v.FetchedB.Load()), v.CacheHits.Load(), v.Uploads.Load(), human(v.UploadedB.Load()))
}

// macMetadata: the files macOS writes beside others on a file system
// without extended attributes. On macOS they stay local to this mount.
func macMetadata(name string) bool {
	return runtime.GOOS == "darwin" && (strings.HasPrefix(name, "._") || name == ".DS_Store")
}

func modeWord(v *Volume) string {
	switch {
	case v.writable:
		return "read-write, live"
	case v.live:
		return "read-only, live"
	}
	return "read-only, pinned"
}

// mountNFS serves v on loopback, mounts it with the OS's NFS client, and
// waits for a signal or an outside unmount.
func mountNFS(ctx context.Context, v *Volume, dir, label string, started func()) error {
	addr, err := serveNFS(ctx, v)
	if err != nil {
		return err
	}
	p := strconv.Itoa(addr.Port)
	// A pinned mount's attributes never change; a live one's are kept a
	// second, so another machine's change is seen within refresh + 1s.
	ac := "actimeo=3600"
	if v.live {
		ac = "actimeo=1"
	}
	ro := ""
	if !v.writable {
		ro = "rdonly,"
	}
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	dir = absDir
	var cmd *exec.Cmd
	if runtime.GOOS == "darwin" {
		cmd = exec.Command("mount_nfs", "-o", "vers=3,tcp,nosuid,nodev,"+ro+"locallocks,nobrowse,noresvport,nonegnamecache,"+ac+",rsize=1048576,wsize=1048576,port="+p+",mountport="+p, "127.0.0.1:/", dir)
	} else {
		ro = strings.ReplaceAll(ro, "rdonly", "ro")
		cmd = exec.Command("mount", "-t", "nfs", "-o", "vers=3,tcp,nosuid,nodev,"+ro+"nolock,"+ac+",rsize=1048576,wsize=1048576,port="+p+",mountport="+p, "127.0.0.1:/", dir)
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("%s: %v: %s", cmd.Path, err, strings.TrimSpace(string(out)))
	}
	logf("mounted %s on %s (NFS loopback on port %s, %s)", label, dir, p, modeWord(v))
	started()
	done := make(chan struct{})
	// Exit only once the unmount took: a ptfs that exits under a busy mount
	// leaves a dead NFS mount that hangs whatever touches it.
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		for range ch {
			if out, err := exec.Command("umount", dir).CombinedOutput(); err != nil {
				logf("cannot unmount %s yet (%s); close what uses it and signal again", dir, strings.TrimSpace(string(out)))
				continue
			}
			close(done)
			return
		}
	}()
	// An outside `umount` ends the mount too.
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-done:
			return nil
		case <-tick.C:
			if !mounted(dir) {
				return nil
			}
		}
	}
}

// unmount unmounts dir; the ptfs serving it then saves pending writes and
// exits.
func unmount(dir string) error {
	if abs, err := filepath.Abs(dir); err == nil {
		dir = abs
	}
	var cmd *exec.Cmd
	if runtime.GOOS == "linux" {
		if _, err := exec.LookPath("fusermount3"); err == nil {
			cmd = exec.Command("fusermount3", "-u", "--", dir)
		} else if _, err := exec.LookPath("fusermount"); err == nil {
			cmd = exec.Command("fusermount", "-u", "--", dir)
		}
	}
	if cmd == nil {
		cmd = exec.Command("umount", "--", dir)
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		// an NFS mount on Linux needs umount (root), not fusermount
		if out2, err2 := exec.Command("umount", "--", dir).CombinedOutput(); err2 == nil {
			return nil
		} else {
			out = append(out, out2...)
		}
		return fmt.Errorf("unmount %s: %v: %s", dir, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func mounted(dir string) bool {
	out, err := exec.Command("mount").Output()
	if err != nil {
		return true
	}
	abs, _ := filepath.Abs(dir)
	if r, err := filepath.EvalSymlinks(abs); err == nil {
		abs = r
	}
	return strings.Contains(string(out), " on "+abs+" ")
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func defaultCache() string {
	if d, err := os.UserCacheDir(); err == nil {
		return filepath.Join(d, "ptfs")
	}
	return filepath.Join(os.TempDir(), "ptfs-cache")
}

func human(b int64) string {
	switch {
	case b >= 1<<30:
		return fmt.Sprintf("%.1f GiB", float64(b)/(1<<30))
	case b >= 1<<20:
		return fmt.Sprintf("%.1f MiB", float64(b)/(1<<20))
	case b >= 1<<10:
		return fmt.Sprintf("%.1f KiB", float64(b)/(1<<10))
	}
	return fmt.Sprintf("%d B", b)
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "ptfs:", err)
	os.Exit(1)
}
