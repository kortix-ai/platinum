// Command ptfs mounts a Platinum volume on any Linux or macOS machine.
//
// Milestone B1 of docs/internal/shared-volumes.md: read-only, pinned to one
// commit (head when the mount starts, or the ref given), over the public
// files API, with a content cache on local disk. Linux uses FUSE; macOS (or
// --nfs) uses an NFSv3 server on 127.0.0.1 mounted by the OS's NFS client.
//
//	ptfs mount [--api URL] [--at REF] [--nfs] [--cache DIR] VOLUME DIR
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

const version = "0.1.0"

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

func main() {
	if len(os.Args) < 2 || os.Args[1] != "mount" {
		if len(os.Args) >= 2 && os.Args[1] == "version" {
			fmt.Println(version)
			return
		}
		fmt.Fprintln(os.Stderr, "usage: ptfs mount [--api URL] [--at REF] [--nfs] [--cache DIR] VOLUME DIR")
		os.Exit(2)
	}
	fl := flag.NewFlagSet("mount", flag.ExitOnError)
	api := fl.String("api", envOr("PT_API_URL", "https://api.platinum.dev"), "API base URL")
	at := fl.String("at", "", "commit id or tag (default: head when the mount starts)")
	profile := fl.String("profile", "default", "credentials profile")
	useNFS := fl.Bool("nfs", runtime.GOOS != "linux", "serve over NFS loopback instead of FUSE")
	cacheDir := fl.String("cache", defaultCache(), "content cache directory")
	conc := fl.Int("concurrency", 8, "requests in flight at most")
	rate := fl.Float64("rate", 20, "requests per second at most")
	debug := fl.Bool("debug", false, "log every FUSE request")
	keepOwner := fl.Bool("keep-owner", false, "show the volume's own uid/gid instead of the mounting user's")
	fl.BoolVar(&quiet, "quiet", false, "no progress output")
	_ = fl.Parse(os.Args[2:])
	if fl.NArg() != 2 {
		fmt.Fprintln(os.Stderr, "usage: ptfs mount [flags] VOLUME DIR")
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
	t0 := time.Now()
	commit, entries, err := a.List(ctx, *at)
	if err != nil {
		fail(fmt.Errorf("list %s: %w", vol, err))
	}
	tree := BuildTree(commit, entries)
	if !*keepOwner {
		// A volume's owners are the sandbox's (often root or 1000); on
		// another machine they mean nothing, and tools like git refuse a
		// repository someone else owns. Show everything as the mounting user.
		tree.SetOwner(uint32(os.Getuid()), uint32(os.Getgid()))
	}
	logf("listed %s@%s: %d files, %s, in %.2fs", vol, commit, tree.Files, human(tree.Bytes), time.Since(t0).Seconds())
	v, err := OpenVolume(ctx, a, tree, *cacheDir)
	if err != nil {
		fail(err)
	}
	if *useNFS {
		err = mountNFS(ctx, v, dir)
	} else {
		err = mountFUSE(v, dir, *debug)
	}
	if err != nil {
		fail(err)
	}
	logf("unmounted; %d fetches, %s fetched, %d cache hits", v.Fetches.Load(), human(v.FetchedB.Load()), v.CacheHits.Load())
}

// mountNFS serves v on loopback, mounts it with the OS's NFS client, and
// waits for a signal or an outside unmount.
func mountNFS(ctx context.Context, v *Volume, dir string) error {
	addr, err := serveNFS(ctx, v)
	if err != nil {
		return err
	}
	p := strconv.Itoa(addr.Port)
	var cmd *exec.Cmd
	if runtime.GOOS == "darwin" {
		cmd = exec.Command("mount_nfs", "-o", "vers=3,tcp,rdonly,locallocks,nobrowse,noresvport,actimeo=3600,port="+p+",mountport="+p, "127.0.0.1:/", dir)
	} else {
		cmd = exec.Command("mount", "-t", "nfs", "-o", "vers=3,tcp,ro,nolock,actimeo=3600,port="+p+",mountport="+p, "127.0.0.1:/", dir)
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("%s: %v: %s", cmd.Path, err, strings.TrimSpace(string(out)))
	}
	logf("mounted %s at commit %s on %s (NFS loopback on port %s, read-only)", v.api.volume, v.tree.Commit, dir, p)
	done := make(chan struct{})
	onSignal(func() {
		_ = exec.Command("umount", dir).Run()
		close(done)
	})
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
