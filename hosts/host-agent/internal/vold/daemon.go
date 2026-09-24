//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

// Config configures the daemon.
type Config struct {
	DataDir     string // /var/platinum/data/vol (overlays, state)
	L1Dir       string // /var/platinum/data/vol-blocks
	L1MaxBytes  int64
	Store       BlockStore
	Objects     ObjectStore
	CP          CPClient
	Guest       Guest // used by background commits
	L2          L2    // optional; used per mount when policy.l2 is set
	Index       IndexBuilder
	Journal     JournalReplayer
	Backend     string // "ublk"
	Parallelism int
	Helper      string
	Queues      int
	Depth       int
	MaxIO       int
	// Alert reports a condition an operator must see (a mount unflushed for
	// 15 minutes). Optional.
	Alert func(err error, tags map[string]string)
	// Lane tags a context so the store queues its requests fairly per lane
	// (volimg.WithLane). Optional.
	Lane func(ctx context.Context, lane string) context.Context
}

// lane tags ctx with a store lane.
func (d *Daemon) lane(ctx context.Context, lane string) context.Context {
	if d.cfg.Lane == nil {
		return ctx
	}
	return d.cfg.Lane(ctx, lane)
}

// Daemon owns every mount on the host.
type Daemon struct {
	cfg    Config
	l1     *L1
	bootID string

	mu     sync.Mutex
	mounts map[string]*Mount // mountId/gN

	raSem   chan struct{}
	l2      *l2Tier
	s3Queue chan fastAckPut

	ctx    context.Context
	cancel context.CancelFunc
}

type fastAckPut struct {
	org string
	sha string
	raw []byte
}

// New builds the daemon. Call Recover before serving new mounts.
func New(cfg Config) (*Daemon, error) {
	if cfg.Backend == "" {
		cfg.Backend = "ublk"
	}
	if cfg.Backend != "ublk" {
		return nil, fmt.Errorf("vold: backend %q is not built", cfg.Backend)
	}
	if cfg.Parallelism <= 0 {
		cfg.Parallelism = 64
	}
	if cfg.Queues <= 0 {
		cfg.Queues = 4
	}
	if cfg.Depth <= 0 {
		cfg.Depth = 64
	}
	if cfg.MaxIO <= 0 {
		cfg.MaxIO = 512 << 10
	}
	for _, d := range []string{cfg.DataDir, filepath.Join(cfg.DataDir, "mounts"), filepath.Join(cfg.DataDir, "maps"), filepath.Join(cfg.DataDir, "images"), filepath.Join(cfg.DataDir, "s3pending")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return nil, err
		}
	}
	// Blocks a fast-ack commit acknowledged before their S3 PUT are pinned
	// in L1 before the cache's first eviction can run.
	var pins [][2]string
	ents, _ := os.ReadDir(filepath.Join(cfg.DataDir, "s3pending"))
	for _, e := range ents {
		if org, sha, ok := strings.Cut(e.Name(), "."); ok && validSha(sha) == nil {
			pins = append(pins, [2]string{org, sha})
		}
	}
	l1, err := newL1(cfg.L1Dir, cfg.L1MaxBytes, pins)
	if err != nil {
		return nil, err
	}
	d := &Daemon{cfg: cfg, l1: l1, bootID: BootID(), mounts: map[string]*Mount{},
		raSem: make(chan struct{}, 128), s3Queue: make(chan fastAckPut, 4096)}
	d.ctx, d.cancel = context.WithCancel(context.Background())
	d.l2 = newL2Tier(d.ctx, cfg.L2)
	for i := 0; i < 16; i++ {
		go d.fastAckLoop()
	}
	go d.requeueFastAck()
	return d, nil
}

// BootID is the kernel boot id; state from an earlier boot is discarded.
func BootID() string {
	b, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
	return strings.TrimSpace(string(b))
}

// L1 exposes the block cache (disk-pressure reclaim, heartbeat size).
func (d *Daemon) L1() *L1 { return d.l1 }

// SetS3Share caps the store's requests in flight at a fraction of its
// budget (at least one). The daemon and the host-agent's snapshot uploads
// share one bucket request budget, and the snapshot uploads have deadlines.
func (d *Daemon) SetS3Share(fraction float64) {
	st, ok := d.cfg.Store.(interface {
		SetShare(n int)
		Parallelism() int
	})
	if !ok {
		return
	}
	if fraction <= 0 || fraction > 1 {
		fraction = 1
	}
	st.SetShare(max(1, int(float64(st.Parallelism())*fraction)))
}

// Get returns the newest open generation of a mount.
func (d *Daemon) Get(mountID string) (*Mount, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	var best *Mount
	for _, m := range d.mounts {
		if m.st.MountID == mountID && (best == nil || m.st.Generation > best.st.Generation) {
			best = m
		}
	}
	return best, best != nil
}

// GetGen returns one generation of a mount.
func (d *Daemon) GetGen(mountID string, gen int) (*Mount, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	m, ok := d.mounts[mountKey(mountID, gen)]
	return m, ok
}

// ForSandbox lists a sandbox's mounts, device-backed ones only.
func (d *Daemon) ForSandbox(sandboxID string) []*Mount {
	d.mu.Lock()
	defer d.mu.Unlock()
	var out []*Mount
	for _, m := range d.mounts {
		if m.st.SandboxID == sandboxID && !m.closed.Load() {
			out = append(out, m)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].st.MountPath < out[j].st.MountPath })
	return out
}

// All lists every mount the daemon holds, including closed unflushed ones.
func (d *Daemon) All() []*Mount {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]*Mount, 0, len(d.mounts))
	for _, m := range d.mounts {
		out = append(out, m)
	}
	return out
}

// mountDirIdent is mountDir backwards: the mount id and generation a
// .../mounts/<id>/g<gen> directory belongs to.
func mountDirIdent(dir string) (string, int, bool) {
	id := filepath.Base(filepath.Dir(dir))
	var gen int
	if _, err := fmt.Sscanf(filepath.Base(dir), "g%d", &gen); err != nil || gen <= 0 || validID(id) != nil {
		return "", 0, false
	}
	return id, gen, true
}

func (d *Daemon) mountDir(id string, gen int) string {
	return filepath.Join(d.cfg.DataDir, "mounts", id, fmt.Sprintf("g%d", gen))
}

// Open creates (or reattaches to) a mount's device. The device is lazy: it
// is ready as soon as the image map is loaded, at any volume size.
func (d *Daemon) Open(ctx context.Context, spec MountSpec) (*Mount, error) {
	if spec.MountID == "" || spec.Generation <= 0 || spec.JailDir == "" {
		return nil, fmt.Errorf("vold open: mountId, generation and jailDir are required")
	}
	if err := validID(spec.MountID); err != nil {
		return nil, err
	}
	key := mountKey(spec.MountID, spec.Generation)
	d.mu.Lock()
	if m := d.mounts[key]; m != nil && !m.closed.Load() {
		d.mu.Unlock()
		if err := m.ensureNode(); err != nil {
			return nil, err
		}
		return m, nil
	}
	if m := d.mounts[key]; m != nil && m.closed.Load() {
		if spec.Restore && !m.restorable() {
			d.mu.Unlock()
			return nil, ErrNotRestorable
		}
		// A closed-but-unflushed generation is reopened with its overlays.
		m.reopened.Store(true)
		delete(d.mounts, key)
		d.mu.Unlock()
		m.stopLoop()
	} else {
		d.mu.Unlock()
	}
	dir := d.mountDir(spec.MountID, spec.Generation)
	var m *Mount
	var err error
	_, serr := os.Stat(filepath.Join(dir, "state.json"))
	if serr != nil && spec.Reopen {
		if spec.Fallback == nil || spec.Fallback.Reopen || spec.Fallback.MountID != spec.MountID || spec.Fallback.Generation <= spec.Generation {
			return nil, ErrGenerationGone
		}
		log.Printf("[vold] %s: the unflushed generation is gone; opening generation %d at %s", key, spec.Fallback.Generation, spec.Fallback.Commit.CommitID)
		next := spec
		next.VolMount = *spec.Fallback
		return d.Open(ctx, next)
	}
	if serr == nil {
		m, err = d.load(dir)
		if err == nil && spec.Restore && !m.restorable() {
			m.closeFiles()
			// Put the mount back as it was: it keeps retrying its commit.
			if rm, rerr := d.recoverOne(dir); rerr != nil || rm == nil {
				log.Printf("[vold] %s: reload after a refused restore: %v", key, rerr)
			}
			return nil, ErrNotRestorable
		}
		if err == nil {
			m.stMu.Lock()
			rerr := m.reopenLocked(spec)
			m.stMu.Unlock()
			if rerr != nil {
				m.closeFiles()
				if rm, lerr := d.recoverOne(dir); lerr != nil || rm == nil {
					log.Printf("[vold] %s: reload after a failed reopen: %v", key, lerr)
				}
				return nil, fmt.Errorf("vold: reopen %s: %w", key, rerr)
			}
		}
	} else {
		m, err = d.create(ctx, dir, spec)
	}
	if err != nil {
		return nil, err
	}
	if err := m.startDevice(false); err != nil {
		m.closeFiles()
		return nil, err
	}
	d.mu.Lock()
	d.mounts[key] = m
	d.mu.Unlock()
	m.startLoop()
	return m, nil
}

func validID(id string) error {
	if id == "" || len(id) > 64 || strings.ContainsAny(id, "/\\. \x00") {
		return fmt.Errorf("vold: bad id %q", id)
	}
	return nil
}

// create builds fresh state for a mount from its commit.
func (d *Daemon) create(ctx context.Context, dir string, spec MountSpec) (*Mount, error) {
	img, desc, err := d.loadImage(ctx, spec.OrgID, spec.VolumeID, spec.Commit)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	m := d.newMount(dir)
	m.st = mountState{
		MountID: spec.MountID, VolumeID: spec.VolumeID, OrgID: spec.OrgID, SandboxID: spec.SandboxID,
		JailDir: spec.JailDir, MountPath: spec.MountPath, Generation: spec.Generation, ReadOnly: spec.ReadOnly,
		SubPath: spec.SubPath, S3Prefix: spec.S3Prefix, Policy: spec.Policy, MountedCommit: spec.Commit,
		BaseCommitID: spec.Commit.CommitID, BaseRef: spec.Commit, NextEpoch: 1, DevID: -1, BootID: d.bootID,
	}
	if m.st.BaseCommitID == "" {
		m.st.BaseCommitID = spec.BaseCommitID
	}
	ls := &layerSet{base: img}
	if !spec.ReadOnly {
		e, err := openEpoch(dir, 1, img.SizeBytes)
		if err != nil {
			return nil, err
		}
		ls.active = e
		m.st.Epochs = []epochRec{{E: 1, State: epActive}}
		m.st.NextEpoch = 2
	}
	_ = desc
	m.ls.Store(ls)
	if err := writeFileDurable(filepath.Join(dir, "base.bin"), img.marshal()); err != nil {
		m.closeFiles()
		return nil, err
	}
	if err := m.saveState(); err != nil {
		m.closeFiles()
		return nil, err
	}
	return m, nil
}

func (d *Daemon) newMount(dir string) *Mount {
	m := &Mount{d: d, dir: dir, flushCh: make(chan struct{}, 1), commitCh: make(chan *commitWaiter, 16)}
	m.ra.last = -2
	return m
}

// load rebuilds a mount from its state directory.
func (d *Daemon) load(dir string) (*Mount, error) {
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		return nil, err
	}
	m := d.newMount(dir)
	if err := json.Unmarshal(b, &m.st); err != nil {
		return nil, fmt.Errorf("%s: %w", dir, err)
	}
	var desc *ImageDesc
	if raw, err := os.ReadFile(filepath.Join(d.cfg.DataDir, "images", m.st.BaseRef.ImageSha)); err == nil {
		desc, _ = ParseImageDesc(raw)
	}
	bb, err := os.ReadFile(filepath.Join(dir, "base.bin"))
	if err != nil {
		return nil, err
	}
	base, err := unmarshalImageMap(bb, desc)
	if err != nil {
		return nil, err
	}
	ls := &layerSet{base: base}
	recs := make([]epochRec, 0, len(m.st.Epochs))
	var frozen []*epoch
	for _, r := range m.st.Epochs {
		e, err := openEpoch(dir, r.E, base.SizeBytes)
		if err != nil {
			return nil, fmt.Errorf("%s epoch %d: %w", dir, r.E, err)
		}
		e.commitID = r.CommitID
		e.crash = r.Crash
		switch r.State {
		case epActive:
			if ls.active != nil { // two actives: the older one is frozen
				ls.active.commitID = NewID("vc")
				frozen = append(frozen, ls.active)
				for i := range recs {
					if recs[i].E == ls.active.id {
						recs[i].State, recs[i].CommitID = epFrozen, ls.active.commitID
					}
				}
			}
			ls.active = e
		default:
			r.State = epFrozen
			if e.commitID == "" {
				e.commitID = NewID("vc")
				r.CommitID = e.commitID
			}
			frozen = append(frozen, e)
		}
		recs = append(recs, r)
	}
	// frozen newest first
	sort.Slice(frozen, func(i, j int) bool { return frozen[i].id > frozen[j].id })
	ls.frozen = frozen
	if !m.st.ReadOnly && ls.active == nil {
		e, err := openEpoch(dir, m.st.NextEpoch, base.SizeBytes)
		if err != nil {
			return nil, err
		}
		ls.active = e
		recs = append(recs, epochRec{E: m.st.NextEpoch, State: epActive})
		m.st.NextEpoch++
	}
	m.st.Epochs = recs
	m.ls.Store(ls)
	return m, m.saveState()
}

// loadImage reads image.json and its map segments, through the local caches.
func (d *Daemon) loadImage(ctx context.Context, org, volumeID string, ref CommitRef) (*ImageMap, *ImageDesc, error) {
	if ref.ImageSha == "" || ref.SizeBytes <= 0 {
		return nil, nil, fmt.Errorf("vold: commit %q has no image", ref.CommitID)
	}
	if err := validSha(ref.ImageSha); err != nil {
		return nil, nil, err
	}
	cachePath := filepath.Join(d.cfg.DataDir, "images", ref.ImageSha)
	raw, err := os.ReadFile(cachePath)
	if err != nil || sum(raw).String() != ref.ImageSha {
		if d.cfg.Objects == nil {
			return nil, nil, ErrStoreDisabled
		}
		raw, err = d.cfg.Objects.GetRefFile(ctx, org, volumeID, ref, "image.json")
		if err != nil {
			return nil, nil, fmt.Errorf("image.json of %s: %w", ref.CommitID, err)
		}
		if got := sum(raw).String(); got != ref.ImageSha {
			return nil, nil, fmt.Errorf("image.json of %s hashes to %s, want %s", ref.CommitID, got, ref.ImageSha)
		}
		_ = writeFileDurable(cachePath, raw)
	}
	desc, err := ParseImageDesc(raw)
	if err != nil {
		return nil, nil, err
	}
	if desc.SizeBytes != ref.SizeBytes {
		return nil, nil, fmt.Errorf("image %s is %d bytes, commit says %d", ref.ImageSha, desc.SizeBytes, ref.SizeBytes)
	}
	nb := desc.SizeBytes / BlockSize
	m := &ImageMap{SizeBytes: desc.SizeBytes, FS: desc.FS, Blocks: make([]Sha, nb)}
	m.adoptSegments(desc)
	var wg sync.WaitGroup
	errs := make(chan error, len(desc.Segments))
	sem := make(chan struct{}, 16)
	for i, s := range desc.Segments {
		if s == nil {
			continue
		}
		wg.Add(1)
		go func(i int, sha string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			// Outside the caller's recover: a segment that trips a decoder
			// bug fails this open, never the daemon.
			if err := safely(func() error {
				body, err := d.getSegment(ctx, org, sha)
				if err != nil {
					return err
				}
				shas, err := DecodeSegment(body)
				if err != nil {
					return fmt.Errorf("segment %s: %w", sha, err)
				}
				lo := int64(i) * SegmentBlocks
				if lo+int64(len(shas)) > nb {
					return fmt.Errorf("segment %s overruns the image", sha)
				}
				copy(m.Blocks[lo:], shas)
				return nil
			}); err != nil {
				errs <- err
			}
		}(i, *s)
	}
	wg.Wait()
	close(errs)
	if err := <-errs; err != nil {
		return nil, nil, err
	}
	return m, desc, nil
}

func validSha(s string) error {
	if len(s) != 64 || strings.Trim(s, "0123456789abcdef") != "" {
		return fmt.Errorf("vold: bad sha %q", s)
	}
	return nil
}

func (d *Daemon) getSegment(ctx context.Context, org, sha string) ([]byte, error) {
	if err := validSha(sha); err != nil {
		return nil, err
	}
	p := filepath.Join(d.cfg.DataDir, "maps", sha)
	if b, err := os.ReadFile(p); err == nil && sum(b).String() == sha {
		return b, nil
	}
	if d.cfg.Objects == nil {
		return nil, ErrStoreDisabled
	}
	b, err := d.cfg.Objects.GetMap(ctx, org, sha)
	if err != nil {
		return nil, err
	}
	_ = writeFileDurable(p, b)
	return b, nil
}

// ---- block fetch ----

// readBlock reads p at off within block sha: L1, then L2 (demand reads when
// the mount's policy allows it), then S3.
func (d *Daemon) readBlock(ctx context.Context, org string, sha Sha, p []byte, off int64, useL2 bool) (bool, error) {
	h := sha.String()
	return d.l1.ReadAt(ctx, org, h, p, off, func(c context.Context) ([]byte, error) {
		return d.fetch(c, org, h, useL2)
	})
}

// prefetch warms one block from S3 in the background, bounded.
func (d *Daemon) prefetch(org string, sha Sha) {
	h := sha.String()
	if d.l1.Has(org, h) {
		return
	}
	select {
	case d.raSem <- struct{}{}:
	default:
		return
	}
	go func() {
		defer func() { <-d.raSem }()
		_ = safely(func() error {
			_, err := d.l1.Ensure(d.ctx, org, h, func(c context.Context) ([]byte, error) { return d.fetch(c, org, h, false) })
			return err
		})
	}()
}

// fastAckLoop finishes the S3 PUTs of blocks a fast-ack commit acknowledged
// once they sat on L1 and the L2. Each pending block has a marker file, so a
// daemon restart (or handoff) picks the PUT up again.
func (d *Daemon) fastAckLoop() {
	for {
		select {
		case <-d.ctx.Done():
			return
		case p := <-d.s3Queue:
			for attempt := 0; ; attempt++ {
				ctx, cancel := context.WithTimeout(d.ctx, time.Minute)
				_, _, err := d.cfg.Store.Put(ctx, p.org, p.raw)
				cancel()
				if err == nil {
					_ = os.Remove(d.pendingPath(p.org, p.sha))
					d.l1.Unpin(p.org, p.sha)
					break
				}
				if d.ctx.Err() != nil {
					break
				}
				log.Printf("[vold] fast-ack S3 put %s/%s: %v (retrying)", p.org, p.sha, err)
				time.Sleep(min(time.Duration(attempt+1)*time.Second, 30*time.Second))
			}
		}
	}
}

func (d *Daemon) pendingPath(org, sha string) string {
	return filepath.Join(d.cfg.DataDir, "s3pending", org+"."+sha)
}

// queueFastAck records and queues a fast-acked block's S3 PUT. It reports
// false when the queue is full (the caller PUTs synchronously instead).
//
// Until the PUT lands, L1 and the L2 hold the only copies, so the block is
// pinned in L1 (eviction and disk-pressure reclaim skip it) and both the L1
// file and the marker are made durable before the commit is acknowledged.
func (d *Daemon) queueFastAck(org, sha string, raw []byte) bool {
	d.l1.Pin(org, sha)
	if err := d.l1.InsertDurable(org, sha, raw); err != nil {
		d.l1.Unpin(org, sha)
		return false
	}
	if err := writeFileSynced(d.pendingPath(org, sha), nil); err != nil {
		d.l1.Unpin(org, sha)
		return false
	}
	select {
	case d.s3Queue <- fastAckPut{org: org, sha: sha, raw: raw}:
		return true
	default:
		_ = os.Remove(d.pendingPath(org, sha))
		d.l1.Unpin(org, sha)
		return false
	}
}

// requeueFastAck resumes the S3 PUTs a previous daemon left pending, from L1
// or else the L2.
func (d *Daemon) requeueFastAck() {
	ents, _ := os.ReadDir(filepath.Join(d.cfg.DataDir, "s3pending"))
	for _, e := range ents {
		org, sha, ok := strings.Cut(e.Name(), ".")
		if !ok || validSha(sha) != nil {
			continue
		}
		buf := make([]byte, BlockSize)
		_, err := d.l1.ReadAt(d.ctx, org, sha, buf, 0, func(c context.Context) ([]byte, error) {
			return d.l2.get(c, org, sha)
		})
		if err != nil {
			// A head commit references this block and no durable copy of
			// it exists. The marker stays (a later restart tries again), and
			// an operator must know now.
			d.alert("vold.fast_ack_block_lost", fmt.Errorf("a fast-acked volume block is on neither L1 nor L2 and never reached S3: %w", err),
				map[string]string{"org": org, "sha": sha})
			continue
		}
		select {
		case d.s3Queue <- fastAckPut{org: org, sha: sha, raw: buf}:
		case <-d.ctx.Done():
			return
		}
	}
}

// ---- devices ----

// startDevice creates or recovers the ublk device and its block node.
func (m *Mount) startDevice(recover bool) error {
	size := m.ls.Load().base.SizeBytes
	var dev *ublk.Device
	var err error
	m.stMu.Lock()
	devID := m.st.DevID
	m.stMu.Unlock()
	if devID >= 0 {
		info, ierr := ublk.GetInfo(devID)
		switch {
		case ierr == nil && info.State != ublk.StateDead && int64(info.Flags)&ublk.FUserRecovery != 0 && recover:
			dev, err = ublk.Recover(devID, m.handle, 10*time.Second)
			if err != nil {
				log.Printf("[vold] %s recover dev %d: %v; re-creating", m.key(), devID, err)
				_ = ublk.Delete(devID)
				dev = nil
			}
		case ierr == nil:
			// A live device this process does not serve, or a dead one:
			// nothing else may own it, so replace it.
			_ = ublk.Delete(devID)
		}
	}
	if dev == nil {
		dev, err = ublk.Create(ublk.Config{DevID: -1, Queues: m.d.cfg.Queues, Depth: m.d.cfg.Depth, MaxIO: m.d.cfg.MaxIO,
			Size: size, ReadOnly: m.st.ReadOnly, Recovery: true}, m.handle)
		if err != nil {
			return err
		}
	}
	maj, min, err := dev.MajorMinor()
	if err != nil {
		_ = dev.Stop()
		return err
	}
	m.dev = dev
	chID, serial, node := DeviceNames(m.st.MountID, m.st.Generation, m.st.JailDir)
	m.device = Device{NodePath: node, Serial: serial, CHID: chID, DevID: dev.ID, Major: maj, Minor: min, ReadOnly: m.st.ReadOnly}
	m.stMu.Lock()
	m.st.DevID = dev.ID
	m.st.BootID = m.d.bootID
	err = m.saveStateLocked()
	m.stMu.Unlock()
	if err != nil {
		return err
	}
	return m.ensureNode()
}

// ensureNode (re)creates the block node CH opens, at the stable path.
func (m *Mount) ensureNode() error {
	dv := m.device
	if dv.NodePath == "" {
		return nil
	}
	want := unix.Mkdev(dv.Major, dv.Minor)
	var st unix.Stat_t
	if err := unix.Stat(dv.NodePath, &st); err == nil {
		if st.Mode&unix.S_IFMT == unix.S_IFBLK && uint64(st.Rdev) == want {
			return nil
		}
		_ = os.Remove(dv.NodePath)
	}
	if err := os.MkdirAll(filepath.Dir(dv.NodePath), 0o700); err != nil {
		return err
	}
	if err := unix.Mknod(dv.NodePath, unix.S_IFBLK|0o600, int(want)); err != nil && !errors.Is(err, syscall.EEXIST) {
		return fmt.Errorf("mknod %s: %w", dv.NodePath, err)
	}
	return nil
}

func (m *Mount) closeFiles() {
	ls := m.ls.Load()
	if ls == nil {
		return
	}
	if ls.active != nil {
		ls.active.close()
	}
	for _, e := range ls.frozen {
		e.close()
	}
}

// Recover rebuilds every mount after a restart of the daemon. Devices whose
// server died are quiesced by the kernel and re-attached with user recovery,
// so the guest sees only latency. State from an earlier boot is discarded:
// a host reset loses uncommitted data by contract.
func (d *Daemon) Recover(ctx context.Context) ([]*Mount, error) {
	ids, _ := os.ReadDir(filepath.Join(d.cfg.DataDir, "mounts"))
	var out []*Mount
	for _, id := range ids {
		gens, _ := os.ReadDir(filepath.Join(d.cfg.DataDir, "mounts", id.Name()))
		for _, g := range gens {
			dir := filepath.Join(d.cfg.DataDir, "mounts", id.Name(), g.Name())
			if strings.Contains(g.Name(), ".retired.") {
				_ = os.RemoveAll(dir)
				continue
			}
			m, err := d.recoverOne(dir)
			if err != nil {
				log.Printf("[vold] recover %s: %v", dir, err)
				continue
			}
			if m != nil {
				out = append(out, m)
			}
		}
		if rest, _ := os.ReadDir(filepath.Join(d.cfg.DataDir, "mounts", id.Name())); len(rest) == 0 {
			_ = os.Remove(filepath.Join(d.cfg.DataDir, "mounts", id.Name()))
		}
	}
	return out, nil
}

func (d *Daemon) recoverOne(dir string) (*Mount, error) {
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		_ = os.RemoveAll(dir)
		return nil, nil
	}
	var st mountState
	if err := json.Unmarshal(b, &st); err != nil {
		// state.json is replaced by rename without an fsync, so a host
		// reset can leave it empty or torn; a daemon crash cannot (the page
		// cache survives it). Such a mount is from before the reset: its
		// uncommitted data is gone, and the control plane must hear so, or
		// the row stays "mounted" for good. (A closed mount's durable state
		// is fsynced by makeDurable and is never torn.)
		id, gen, ok := mountDirIdent(dir)
		log.Printf("[vold] %s: unreadable state (%v); treating it as lost with the reset", dir, err)
		_ = os.RemoveAll(dir)
		if ok {
			go d.reportLost(id, gen)
		}
		return nil, nil
	}
	rebooted := st.BootID != d.bootID
	if rebooted && !(st.Closed && st.Synced) {
		// The VM died with the host; the volume is its last commit, and the
		// control plane settles the mount with the sandbox.
		log.Printf("[vold] %s/g%d: state from an earlier boot; uncommitted data is gone", st.MountID, st.Generation)
		_ = os.RemoveAll(dir)
		go d.reportLost(st.MountID, st.Generation)
		return nil, nil
	}
	m, err := d.load(dir)
	if err != nil {
		return nil, err
	}
	if rebooted {
		// A closed mount whose overlays were made durable when it closed:
		// its VM was already down, its epochs need only the object store,
		// and a reboot (a kernel update during an S3 incident) must not
		// throw away a stop's final commit.
		log.Printf("[vold] %s/g%d: kept across a host restart; its commit keeps retrying", st.MountID, st.Generation)
		m.stMu.Lock()
		m.st.BootID, m.st.DevID = d.bootID, -1
		_ = m.saveStateLocked()
		m.stMu.Unlock()
	}
	if !m.st.Closed {
		if err := m.startDevice(true); err != nil {
			m.closeFiles()
			return nil, err
		}
	} else {
		m.closed.Store(true)
	}
	d.mu.Lock()
	d.mounts[m.key()] = m
	d.mu.Unlock()
	m.startLoop()
	return m, nil
}

// Shutdown stops serving without touching devices: they quiesce, and the next
// daemon recovers them. Used for an upgrade handoff.
func (d *Daemon) Shutdown() {
	for _, m := range d.All() {
		m.freezeMu.Lock() // never leave mid-freeze
	}
	d.cancel()
}
