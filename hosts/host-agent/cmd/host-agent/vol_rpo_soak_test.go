//go:build linux

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// TestVolRpoSoak runs one write workload against a real vold mount and
// records how old its unsaved writes get: the daemon is wired as the host's
// (ublk device, the store over the host's bucket, the indexer, the chunk
// writer, the journal replayer), with the control plane and the guest stood
// in for (a head CAS in memory, fsfreeze of the filesystem mounted on the
// host). The workload writes through that filesystem from a cgroup capped at
// the guest disk's rate.
//
// Root only, on a host whose own vold is stopped (its orphan reaper takes
// any ublk device it does not serve):
//
//	sudo -E PT_RPO_SOAK=1 PT_RPO_SOAK_DIR=/var/platinum/data/rposoak \
//	  PT_RPO_SOAK_PREP='...' PT_RPO_SOAK_CMD='fio ...' PT_RPO_SOAK_SECS=600 \
//	  ./host-agent.test -test.run '^TestVolRpoSoak$' -test.v -test.timeout 3h
//
// It writes PT_RPO_SOAK_OUT (default DIR/out): samples.csv (every 250 ms:
// the unsaved age, dirty bytes, the throttle and drain, the device's write
// rate), vold.log (every commit's phases) and summary.json.
func TestVolRpoSoak(t *testing.T) {
	if os.Getenv("PT_RPO_SOAK") != "1" {
		t.Skip("PT_RPO_SOAK is not set")
	}
	if os.Geteuid() != 0 {
		t.Skip("needs root (ublk, mount, cgroups)")
	}
	root := envOr("PT_RPO_SOAK_DIR", "/var/platinum/data/rposoak")
	out := envOr("PT_RPO_SOAK_OUT", filepath.Join(root, "out"))
	run := fmt.Sprintf("%d", time.Now().Unix())
	dataDir := filepath.Join(root, "vol-"+run)
	if err := os.MkdirAll(out, 0o755); err != nil {
		t.Fatal(err)
	}
	logf, err := os.Create(filepath.Join(out, "vold.log"))
	if err != nil {
		t.Fatal(err)
	}
	defer logf.Close()
	log.SetOutput(io.MultiWriter(logf, prefixFilter{os.Stderr}))
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	defer log.SetOutput(os.Stderr)

	size := int64(envInt("PT_RPO_SOAK_GIB", 200)) << 30
	cpDelay := time.Duration(envInt("PT_RPO_SOAK_CP_MS", 60)) * time.Millisecond
	cp := newSoakCP(cpDelay)
	guest := &soakGuest{}
	d, st := soakDaemon(t, dataDir, cp, guest)
	defer d.Shutdown()

	// An empty image as the volume's first commit: the "guest" formats it.
	img := vold.EmptyImage(size)
	desc, _ := img.Describe(map[int]bool{})
	raw := desc.Canonical()
	imgSha := volimg.Sum(raw)
	imgHex := fmt.Sprintf("%x", imgSha[:])
	if err := os.MkdirAll(filepath.Join(dataDir, "images"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "images", imgHex), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	volID := "vol_rposoak" + run
	cp.head.Store(&vold.CommitRef{CommitID: "vc_rposoak0", ImageSha: imgHex, SizeBytes: size})
	policy := soakPolicy()
	spec := vold.MountSpec{VolMount: vold.VolMount{
		MountID: "vm_rposoak" + run, VolumeID: volID, OrgID: "org_rposoak", MountPath: "/work",
		Generation: 1, Commit: *cp.head.Load(), Policy: policy, Exclusive: true,
	}, SandboxID: "sbx_rposoak", JailDir: filepath.Join(root, "jail-"+run)}
	ctx := context.Background()
	m, err := d.Open(ctx, spec)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	dev := m.Device()
	t.Logf("device %s (%d:%d), policy %+v", dev.NodePath, dev.Major, dev.Minor, policy)
	mnt := filepath.Join(root, "mnt-"+run)
	guest.mnt = mnt
	must(t, "mkfs", exec.Command("mkfs.ext4", "-q", "-F", "-E", "lazy_itable_init=1,lazy_journal_init=1", "-N", envOr("PT_RPO_SOAK_INODES", "16000000"), dev.NodePath))
	must(t, "mkdir", exec.Command("mkdir", "-p", mnt))
	must(t, "mount", exec.Command("mount", "-o", "noatime", dev.NodePath, mnt))
	defer exec.Command("umount", "-l", mnt).Run()

	cg := soakCgroup(t, run, dev, int64(envInt("PT_RPO_SOAK_GUEST_MBPS", 200))*1_000_000)
	env := append(os.Environ(), "MNT="+mnt, "DEV="+dev.NodePath)
	if prep := os.Getenv("PT_RPO_SOAK_PREP"); prep != "" {
		t0 := time.Now()
		c := exec.Command("bash", "-c", prep)
		c.Env, c.Stdout, c.Stderr = env, os.Stderr, os.Stderr
		must(t, "prep", c)
		t.Logf("prep took %s; settling", time.Since(t0).Round(time.Second))
		settle(t, m, guest, 30*time.Minute)
		t.Logf("settled after prep, %s total", time.Since(t0).Round(time.Second))
	}

	samples, err := os.Create(filepath.Join(out, "samples.csv"))
	if err != nil {
		t.Fatal(err)
	}
	defer samples.Close()
	fmt.Fprintln(samples, "t_s,unsaved_s,dirty_mib,throttle_mibs,drain_mibs,backpressure,pending_epochs,dev_write_mibs,rpo_cuts,commits")
	var stop atomic.Bool
	var wg sync.WaitGroup
	var maxAge time.Duration
	var ages []float64
	t0 := time.Now()
	statPath := fmt.Sprintf("/sys/dev/block/%d:%d/stat", dev.Major, dev.Minor)
	wg.Add(1)
	go func() {
		defer wg.Done()
		lastW, lastT := devWritten(statPath), time.Now()
		for !stop.Load() {
			time.Sleep(250 * time.Millisecond)
			s := m.Stats()
			now := time.Now()
			age := time.Duration(0)
			if !s.UnsavedSince.IsZero() {
				age = now.Sub(s.UnsavedSince)
			}
			w := devWritten(statPath)
			rate := float64(w-lastW) / now.Sub(lastT).Seconds() / (1 << 20)
			lastW, lastT = w, now
			maxAge = max(maxAge, age)
			ages = append(ages, age.Seconds())
			fmt.Fprintf(samples, "%.2f,%.2f,%.1f,%.1f,%.1f,%t,%d,%.1f,%d,%d\n", now.Sub(t0).Seconds(), age.Seconds(), float64(s.DirtyBytes)/(1<<20),
				float64(s.ThrottleBps)/(1<<20), float64(s.DrainBps)/(1<<20), s.Backpressure, s.PendingEpochs, rate, s.RpoCuts, cp.commits.Load())
		}
	}()
	secs := envInt("PT_RPO_SOAK_SECS", 600)
	var written int64
	if cmdline := os.Getenv("PT_RPO_SOAK_CMD"); cmdline != "" {
		w0 := devWritten(statPath)
		c := exec.Command("bash", "-c", cmdline)
		c.Env, c.Stdout, c.Stderr = env, os.Stderr, os.Stderr
		c.SysProcAttr = &syscall.SysProcAttr{UseCgroupFD: cg != nil, Setpgid: true}
		if cg != nil {
			c.SysProcAttr.CgroupFD = int(cg.Fd())
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- c.Wait() }()
		select {
		case err := <-done:
			t.Logf("workload ended after %s: %v", time.Since(t0).Round(time.Second), err)
		case <-time.After(time.Duration(secs) * time.Second):
			_ = syscall.Kill(-c.Process.Pid, syscall.SIGKILL)
			<-done
			t.Logf("workload stopped at %ds", secs)
		}
		written = devWritten(statPath) - w0
	}
	wl := time.Since(t0)
	settle(t, m, guest, 30*time.Minute)
	stop.Store(true)
	wg.Wait()
	p50, p99 := pct(ages, 0.5), pct(ages, 0.99)
	sum := map[string]any{
		"workload_s": wl.Seconds(), "total_s": time.Since(t0).Seconds(), "max_unsaved_s": maxAge.Seconds(),
		"p50_unsaved_s": p50, "p99_unsaved_s": p99, "written_mib": written >> 20,
		"guest_mibs": float64(written) / wl.Seconds() / (1 << 20), "commits": cp.commits.Load(),
		"over_60s_samples": countOver(ages, 60), "over_30s_samples": countOver(ages, 30), "samples": len(ages),
		"store_root": st,
	}
	b, _ := json.MarshalIndent(sum, "", "  ")
	_ = os.WriteFile(filepath.Join(out, "summary.json"), b, 0o644)
	t.Logf("summary: %s", b)
	_ = exec.Command("umount", mnt).Run()
	cctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	if err := m.Close(cctx, vold.CloseOpts{}); err != nil {
		t.Logf("close: %v", err)
	}
	if os.Getenv("PT_RPO_SOAK_KEEP") != "1" {
		_ = os.RemoveAll(dataDir)
	}
}

// settle syncs the filesystem and waits for the mount to hold nothing
// unsaved (the cadence commits it).
func settle(t *testing.T, m *vold.Mount, g *soakGuest, limit time.Duration) {
	_ = exec.Command("sync", "-f", g.mnt).Run()
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) {
		s := m.Stats()
		if s.UnsavedSince.IsZero() && s.PendingEpochs == 0 {
			return
		}
		time.Sleep(time.Second)
	}
	t.Fatalf("not settled in %s: %+v", limit, m.Stats())
}

func soakPolicy() vold.Policy {
	// What the control plane sends a format 2 single-writer work mount
	// (apps/api policyPayload.test.ts, shipped defaults, #4165's soft index).
	p := vold.Policy{BackgroundMs: 10000, MinIntervalMs: 5000, ZstdBody: true, InlineMeta: true, FlushDebounceMs: 1000,
		Format: vold.FormatChunked, SyncBudgetMs: 2000, MaxDeferMs: 30000, AsyncIndex: os.Getenv("PT_RPO_SOAK_ASYNC_INDEX") != "0",
		ReportSave: true, RpoTargetS: 60, RpoAlertS: 60, BackpressureS: 900, BackpressureBytes: 4 << 30}
	return p
}

func soakDaemon(t *testing.T, dataDir string, cp *soakCP, g vold.Guest) (*vold.Daemon, string) {
	cfg := vold.Config{
		DataDir:      dataDir,
		GuestDiskBps: int64(envInt("PT_RPO_SOAK_GUEST_MBPS", 200)) * 1_000_000,
		L1Dir:        filepath.Join(dataDir, "vol-blocks"),
		CP:           cp, Guest: g, Backend: "ublk",
		Parallelism: parseEnvInt("PT_VOL_PARALLELISM", 64),
		Helper:      envOr("PT_RPO_SOAK_HELPER", volHelperPath),
		Alert: func(err error, tags map[string]string) {
			log.Printf("[soak] ALERT %s: %v %v", tags["where"], err, tags)
		},
		Warn: func(err error, tags map[string]string) { log.Printf("[soak] WARN %s: %v", tags["where"], err) },
		Lane: volimg.WithLane, Format: volimg.WithFormat, Seed: volimg.WithSeed, Progress: volimg.WithProgress,
		Hold: func(ctx context.Context, r vold.HoldReq) (context.Context, func() int64, error) {
			return volimg.WithCommitHold(ctx, r.Since, r.Need, r.Blocks)
		},
		JournalMemory: func(ctx context.Context, n int64) error {
			if n < 0 {
				volimg.ReleaseHeld(ctx, -n)
				return nil
			}
			if err := volimg.ChargeHeld(ctx, n); err != nil {
				volimg.ReleaseHeld(ctx, n)
				return err
			}
			return nil
		},
		UblkReap: vold.ReapOff,
	}
	s3cfg := s3.FromEnv()
	if !s3cfg.Enabled() {
		t.Skip("no PT_S3_* in the environment")
	}
	c, err := s3.New(s3cfg)
	if err != nil {
		t.Fatal(err)
	}
	root := "vol"
	if p := c.KeyPrefix(); p != "" {
		root = p + "/vol"
	}
	st := volimg.NewS3Store(volimg.S3Config{Client: c.Mc(), Bucket: c.Bucket(), Root: root, Parallelism: cfg.Parallelism, BlockCache: -1,
		MetaDiskDir: filepath.Join(dataDir, "meta-cache"), MetaDiskBytes: 1 << 30})
	_ = st.SetRecipeCache(filepath.Join(dataDir, "recipes"), 1<<30)
	volimg.SetBatchMemory(256 << 20)
	volimg.SetSpillDir(filepath.Join(dataDir, "index-spill"))
	cfg.Store, cfg.Objects, cfg.Index = st, volObjects{st}, volIndexer{st}
	cfg.Chunks = volChunker{st: st}
	cfg.Journal = volJournal{}
	d, err := vold.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.Recover(context.Background()); err != nil {
		t.Logf("recover: %v", err)
	}
	return d, c.Bucket() + "/" + root
}

// soakCP is the control plane's commit path in memory: a head CAS per
// volume after delay (a round trip and the head's write).
type soakCP struct {
	delay   time.Duration
	mu      sync.Mutex
	head    atomic.Pointer[vold.CommitRef]
	meta    map[string][]byte
	commits atomic.Int64
}

func newSoakCP(delay time.Duration) *soakCP { return &soakCP{delay: delay, meta: map[string][]byte{}} }

func (c *soakCP) wait(ctx context.Context) error {
	select {
	case <-time.After(c.delay):
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *soakCP) BeginIntent(ctx context.Context, r vold.IntentReq) (vold.Intent, error) {
	return vold.Intent{IntentID: "vi_" + r.CommitID, LeaseExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339)}, c.wait(ctx)
}

func (c *soakCP) SubmitCommit(ctx context.Context, r vold.CommitReq) (vold.CommitResp, error) {
	if err := c.wait(ctx); err != nil {
		return vold.CommitResp{}, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	h := c.head.Load()
	if h.CommitID == r.CommitID {
		return vold.CommitResp{Outcome: "fast", HeadCommitID: r.CommitID}, nil
	}
	if h.CommitID != r.BaseCommitID {
		return vold.CommitResp{}, fmt.Errorf("soak cp: base %s is not head %s", r.BaseCommitID, h.CommitID)
	}
	for _, o := range r.Meta {
		c.meta[o.Kind+"/"+o.Sha] = o.Body
	}
	c.head.Store(&vold.CommitRef{CommitID: r.CommitID, ImageSha: r.ImageSha, IndexSha: r.IndexSha, SizeBytes: r.SizeBytes})
	c.commits.Add(1)
	return vold.CommitResp{Outcome: "fast", HeadCommitID: r.CommitID}, nil
}

func (c *soakCP) AwaitHead(ctx context.Context, mountID, afterJob string, wait time.Duration) (vold.HeadResp, error) {
	return vold.HeadResp{Head: *c.head.Load()}, nil
}

func (c *soakCP) ReportMount(ctx context.Context, mountID string, r vold.MountReport) error {
	return nil
}

func (c *soakCP) MetaFlushed(ctx context.Context, volumeID, commitID string) error { return nil }

func (c *soakCP) GetMeta(ctx context.Context, kind, org, volumeID, sha string) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if b, ok := c.meta[kind+"/"+sha]; ok {
		return b, nil
	}
	return nil, vold.ErrMetaNotFound
}

func (c *soakCP) CommitIndexed(ctx context.Context, commitID string, r vold.IndexReport) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if h := c.head.Load(); h.CommitID == commitID {
		n := *h
		n.IndexSha = r.IndexSha
		c.head.Store(&n)
	}
	return nil
}

func (c *soakCP) LookupCommit(ctx context.Context, volumeID, mountID, commitID string, verify bool) (*vold.CommitRef, error) {
	if h := c.head.Load(); h.CommitID == commitID {
		return h, nil
	}
	return nil, nil
}

// soakGuest freezes the host's mount of the device, as the guest agent
// freezes its own (and thaws it after hold, as the guest does).
type soakGuest struct {
	mnt   string
	mu    sync.Mutex
	timer *time.Timer
}

func (g *soakGuest) Caps(ctx context.Context, sandboxID string) ([]string, error) {
	return []string{vold.GuestCap}, nil
}

func (g *soakGuest) Freeze(ctx context.Context, sandboxID, serial string, hold time.Duration) error {
	if out, err := exec.CommandContext(ctx, "fsfreeze", "-f", g.mnt).CombinedOutput(); err != nil {
		return fmt.Errorf("fsfreeze: %v: %s", err, out)
	}
	g.mu.Lock()
	if g.timer != nil {
		g.timer.Stop()
	}
	g.timer = time.AfterFunc(max(hold, time.Second), func() { _ = exec.Command("fsfreeze", "-u", g.mnt).Run() })
	g.mu.Unlock()
	return nil
}

func (g *soakGuest) Thaw(ctx context.Context, sandboxID, serial string) error {
	g.mu.Lock()
	if g.timer != nil {
		g.timer.Stop()
	}
	g.mu.Unlock()
	out, err := exec.CommandContext(ctx, "fsfreeze", "-u", g.mnt).CombinedOutput()
	if err != nil && !strings.Contains(string(out), "Invalid argument") {
		return fmt.Errorf("thaw: %v: %s", err, out)
	}
	return nil
}

func (g *soakGuest) Mount(ctx context.Context, sandboxID string, r vold.GuestMountReq) (string, error) {
	return "", nil
}

func (g *soakGuest) Unmount(ctx context.Context, sandboxID, serial, mountPath string) ([]vold.Holder, error) {
	return nil, nil
}

func (g *soakGuest) Busy(ctx context.Context, sandboxID, serial string) ([]vold.Holder, error) {
	return nil, nil
}

// soakCgroup is a cgroup whose writes to dev are capped at bps (the guest
// disk's limit); nil when bps is 0 or cgroups refuse.
func soakCgroup(t *testing.T, run string, dev vold.Device, bps int64) *os.File {
	if bps <= 0 {
		return nil
	}
	dir := "/sys/fs/cgroup/rposoak-" + run
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Logf("cgroup: %v", err)
		return nil
	}
	t.Cleanup(func() { _ = os.Remove(dir) })
	line := fmt.Sprintf("%d:%d wbps=%d riops=max wiops=max rbps=max", dev.Major, dev.Minor, bps)
	if err := os.WriteFile(filepath.Join(dir, "io.max"), []byte(line), 0o644); err != nil {
		t.Logf("io.max: %v (uncapped)", err)
	}
	f, err := os.Open(dir)
	if err != nil {
		t.Logf("cgroup fd: %v", err)
		return nil
	}
	t.Cleanup(func() { f.Close() })
	return f
}

func devWritten(path string) int64 {
	b, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	f := strings.Fields(string(b))
	if len(f) < 7 {
		return 0
	}
	n, _ := strconv.ParseInt(f[6], 10, 64)
	return n * 512
}

func pct(v []float64, p float64) float64 {
	if len(v) == 0 {
		return 0
	}
	s := append([]float64(nil), v...)
	sortFloats(s)
	return s[min(len(s)-1, int(p*float64(len(s))))]
}

func sortFloats(s []float64) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}

func countOver(v []float64, x float64) int {
	n := 0
	for _, a := range v {
		if a > x {
			n++
		}
	}
	return n
}

func must(t *testing.T, what string, c *exec.Cmd) {
	t.Helper()
	if c.Stdout == nil {
		out, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v: %s", what, err, out)
		}
		return
	}
	if err := c.Run(); err != nil {
		t.Fatalf("%s: %v", what, err)
	}
}

// prefixFilter passes only the commit lines to stderr; the file gets all.
type prefixFilter struct{ w io.Writer }

func (p prefixFilter) Write(b []byte) (int, error) {
	sc := bufio.NewScanner(strings.NewReader(string(b)))
	for sc.Scan() {
		l := sc.Text()
		if strings.Contains(l, "wave=") || strings.Contains(l, "ALERT") || strings.Contains(l, "WARN") || strings.Contains(l, "commit:") {
			fmt.Fprintln(p.w, l)
		}
	}
	return len(b), nil
}
