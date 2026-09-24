package main

// The volume daemon (vold) runs as a child process of host-agent, started from
// this same binary as `host-agent __vold`. It serves every volume mount's ublk
// device, so it must outlive agent restarts: a device whose server dies does
// not fail IO, it stalls it until the server is back. The unit's
// KillMode=process means a restart signals the agent alone, and the child
// keeps serving. A new agent reconnects to the running daemon over its unix
// socket; if the daemon's build differs, the agent asks it to hand off and
// starts the new build, which recovers every device (~100 ms of stalled IO,
// once per deploy).

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

const voldSubcommand = "__vold"

var (
	volHelperPath = "/usr/local/bin/pt-volfs"

	// volClient is nil until the daemon is up; every volume path checks it.
	volClientMu sync.RWMutex
	volClientV  *vold.Client

	volCapable    atomic.Bool  // heartbeat volV
	volL1Bytes    atomic.Int64 // heartbeat volL1Bytes, refreshed by the supervisor
	volDaemonPid  atomic.Int64 // the daemon the client talks to, watched for exit
	volLastL2Wire atomic.Pointer[regionalCacheHeartbeatConfig]
)

func volDataDir() string    { return filepath.Join(dataRoot, "vol") }
func volSocketPath() string { return filepath.Join(volDataDir(), "vold.sock") }

func volClient() *vold.Client {
	volClientMu.RLock()
	defer volClientMu.RUnlock()
	return volClientV
}

// errVolUnavailable is returned by volume paths on a host without a daemon.
var errVolUnavailable = &vold.CodedError{Code: "commit_failed", Msg: "volume daemon unavailable on this host", Retryable: true}

// voldConfig is what host-agent pushes to the daemon on connect and whenever
// it changes: the credential, the control plane, and the L2 topology.
type voldConfig struct {
	HostID string                        `json:"hostId"`
	Bearer string                        `json:"bearer"`
	CPURL  string                        `json:"cpUrl"`
	Region string                        `json:"region"`
	L2     *regionalCacheHeartbeatConfig `json:"l2,omitempty"`
}

// ---- daemon process ----

// runVoldChild is the daemon's main. It never returns.
func runVoldChild() {
	log.SetPrefix("")
	signal.Ignore(syscall.SIGHUP, syscall.SIGPIPE)
	if err := os.MkdirAll(volDataDir(), 0o700); err != nil {
		log.Fatalf("[vold] %v", err)
	}
	lock, err := os.OpenFile(filepath.Join(volDataDir(), "vold.lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		log.Fatalf("[vold] lock: %v", err)
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		log.Fatalf("[vold] another daemon holds %s: %v", lock.Name(), err)
	}
	hostID = loadHostID()
	if k := loadHostKey(); k != "" {
		adminToken = k
	}
	if err := exec.Command("modprobe", "ublk_drv").Run(); err != nil && !ublk.Available() {
		log.Printf("[vold] modprobe ublk_drv: %v", err)
	}
	cfg := vold.Config{
		DataDir:     volDataDir(),
		L1Dir:       filepath.Join(dataRoot, "vol-blocks"),
		L1MaxBytes:  volL1Max(),
		CP:          volCP{},
		Guest:       volGuest{},
		Backend:     envOr("PT_VOL_BACKEND", "ublk"),
		Parallelism: parseEnvInt("PT_VOL_PARALLELISM", 64),
		Helper:      volHelperPath,
		Alert: func(err error, tags map[string]string) {
			log.Printf("[vold] ALERT %v %v", err, tags)
		},
	}
	if s3cfg := s3.FromEnv(); s3cfg.Enabled() {
		c, err := s3.New(s3cfg)
		if err != nil {
			log.Printf("[vold] s3: %v", err)
		} else {
			root := "vol"
			if p := c.KeyPrefix(); p != "" {
				root = p + "/vol"
			}
			// The daemon's L1 is the block cache; the store keeps only its
			// small metadata cache.
			st := volimg.NewS3Store(volimg.S3Config{Client: c.Mc(), Bucket: c.Bucket(), Root: root, Parallelism: cfg.Parallelism, BlockCache: -1})
			cfg.Store, cfg.Objects, cfg.Index = st, volObjects{st}, volIndexer{st}
		}
	}
	cfg.Journal = volJournal{}
	l2, err := regionalcache.NewHostManagerFromEnv(os.Getenv)
	if err != nil {
		log.Printf("[vold] regional cache disabled: %v", err)
	} else {
		l2.SetVerifier(vold.L2Verify)
		cfg.L2 = l2
		if hc, err := regionalcache.DynamicHTTPConfig(os.Getenv); err == nil {
			hc.Class = regionalcache.VolCacheClass
			regionalCacheHTTPConfig = hc
		}
	}
	d, err := vold.New(cfg)
	if err != nil {
		log.Fatalf("[vold] %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t0 := time.Now()
	ms, err := d.Recover(ctx)
	if err != nil {
		log.Printf("[vold] recover: %v", err)
	}
	log.Printf("[vold] v%s pid=%d recovered %d mounts in %s (l1 max %d bytes)", agentVersion, os.Getpid(), len(ms), time.Since(t0).Round(time.Millisecond), cfg.L1MaxBytes)
	srv := vold.NewServer(d, vold.ServerHooks{
		Version: agentVersion,
		Configure: func(raw json.RawMessage) error {
			var c voldConfig
			if err := json.Unmarshal(raw, &c); err != nil {
				return err
			}
			if c.HostID != "" {
				hostID = c.HostID
			}
			if c.Bearer != "" {
				adminToken = c.Bearer
			}
			if c.CPURL != "" {
				cpURL = c.CPURL
			}
			if c.L2 != nil && l2 != nil {
				if err := applyRegionalCacheHeartbeat(l2, regionalCacheHTTPConfig, hostID, c.Region, *c.L2); err != nil {
					log.Printf("[vold] l2 topology: %v", err)
				}
			}
			return nil
		},
		Handoff: func() {
			log.Printf("[vold] handing off to a new build; devices stay quiesced until it recovers them")
			d.Shutdown()
			cancel()
			os.Exit(0)
		},
	})
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		s := <-sig
		log.Printf("[vold] %v: exiting; devices stay quiesced until the next daemon recovers them", s)
		d.Shutdown()
		os.Exit(0)
	}()
	if err := srv.Serve(ctx, volSocketPath()); err != nil {
		log.Fatalf("[vold] serve: %v", err)
	}
	os.Exit(0)
}

// volL1Max is PT_VOL_L1_MAX_BYTES, default 20% of the data filesystem.
func volL1Max() int64 {
	if v := os.Getenv("PT_VOL_L1_MAX_BYTES"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
			return n
		}
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(dataRoot, &st); err != nil {
		return 20 << 30
	}
	return int64(st.Blocks) * int64(st.Bsize) / 5
}

// ---- supervisor (in host-agent) ----

// startVolSupervisor connects to (or starts) the daemon, then keeps it alive.
// It returns once the first connection attempt settled, so recovered mounts
// are served before command polling resumes.
func startVolSupervisor(ctx context.Context) {
	if !volHostSupported() {
		log.Printf("[host-agent] volumes: disabled on this host (ublk unavailable)")
		return
	}
	if err := volEnsureDaemon(ctx); err != nil {
		log.Printf("[host-agent] volumes: daemon not ready: %v", err)
	}
	volRefreshCapability()
	go func() {
		defer guard("volSupervisor")
		// Every volume device stalls while no daemon serves it, so a dead
		// daemon is noticed from its pid within a tick, not from three failed
		// health checks six seconds later. The health check still catches a
		// daemon that is alive but wedged.
		t := time.NewTicker(250 * time.Millisecond)
		defer t.Stop()
		fails, tick, checks := 0, 0, 0
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
			if pid := volDaemonPid.Load(); pid > 0 && volClient() != nil && syscall.Kill(int(pid), 0) == syscall.ESRCH {
				log.Printf("[host-agent] volumes: daemon pid=%d exited; restarting it", pid)
				volSetClient(nil)
				volDaemonPid.Store(0)
			}
			if checks++; checks%8 != 0 && volClient() != nil {
				continue
			}
			c := volClient()
			if c == nil {
				if err := volEnsureDaemon(ctx); err != nil {
					log.Printf("[host-agent] volumes: daemon not ready: %v", err)
				}
				volRefreshCapability()
				continue
			}
			sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			st, err := c.Stats(sctx)
			cancel()
			if err != nil {
				fails++
				if fails >= 3 {
					log.Printf("[host-agent] volumes: daemon unresponsive (%v); restarting it", err)
					volSetClient(nil)
					fails = 0
				}
				continue
			}
			fails = 0
			volL1Bytes.Store(st.L1Bytes)
			if tick++; tick%30 == 0 {
				_ = volPushConfig(ctx) // the host credential can be re-minted
			}
		}
	}()
}

func volSetClient(c *vold.Client) {
	volClientMu.Lock()
	volClientV = c
	volClientMu.Unlock()
	volCapable.Store(c != nil && volCapabilityOK())
}

// volEnsureDaemon adopts a running daemon of this build, replaces one of
// another build, or starts one.
func volEnsureDaemon(ctx context.Context) error {
	c := vold.NewClient(volSocketPath())
	vctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	ver, pid, err := c.Version(vctx)
	cancel()
	if err == nil && ver == agentVersion && !voldBinaryReplaced(pid) {
		log.Printf("[host-agent] volumes: adopted running daemon pid=%d", pid)
		volDaemonPid.Store(int64(pid))
		volSetClient(c)
		return volPushConfig(ctx)
	}
	if err == nil {
		log.Printf("[host-agent] volumes: daemon pid=%d runs build %s from an older binary, this agent is %s; handing off", pid, ver, agentVersion)
		hctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		_ = c.Handoff(hctx)
		cancel()
		waitPidGone(pid, 30*time.Second)
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(exe, voldSubcommand)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	cmd.Env = os.Environ()
	// Its own session: nothing aimed at the agent's process group reaches it.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start daemon: %w", err)
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		vctx, cancel := context.WithTimeout(ctx, time.Second)
		v, _, err := c.Version(vctx)
		cancel()
		if err == nil && v == agentVersion {
			log.Printf("[host-agent] volumes: daemon pid=%d up", cmd.Process.Pid)
			volDaemonPid.Store(int64(cmd.Process.Pid))
			volSetClient(c)
			return volPushConfig(ctx)
		}
		select {
		case werr := <-exited:
			return fmt.Errorf("daemon exited: %v", werr)
		case <-time.After(50 * time.Millisecond):
		}
	}
	return errors.New("daemon did not answer within 60s")
}

// voldBinaryReplaced reports whether a daemon runs a binary that has since
// been replaced on disk (a deploy that kept the version string, as dev builds
// do).
func voldBinaryReplaced(pid int) bool {
	exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid))
	if err != nil {
		return false
	}
	if strings.HasSuffix(exe, " (deleted)") {
		return true
	}
	self, err := os.Executable()
	return err == nil && exe != self
}

func waitPidGone(pid int, d time.Duration) {
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(pid, 0); err != nil {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// volPushConfig sends the credential and the latest L2 topology.
func volPushConfig(ctx context.Context) error {
	c := volClient()
	if c == nil {
		return errVolUnavailable
	}
	cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return c.Configure(cctx, voldConfig{HostID: hostID, Bearer: bearerToken(), CPURL: cpURL, Region: region, L2: volLastL2Wire.Load()})
}

// volNoteL2Topology forwards a heartbeat's L2 topology to the daemon when it
// changed.
func volNoteL2Topology(wire regionalCacheHeartbeatConfig) {
	prev := volLastL2Wire.Load()
	if prev != nil {
		a, _ := json.Marshal(prev)
		b, _ := json.Marshal(wire)
		if string(a) == string(b) {
			return
		}
	}
	volLastL2Wire.Store(&wire)
	go func() {
		if err := volPushConfig(context.Background()); err != nil && !errors.Is(err, errVolUnavailable) {
			log.Printf("[host-agent] volumes: push L2 topology: %v", err)
		}
	}()
}

// ---- capability ----

var (
	volCHOnce sync.Once
	volCHOK   bool
)

func volHostSupported() bool {
	if ublk.Available() {
		return true
	}
	_ = exec.Command("modprobe", "ublk_drv").Run()
	return ublk.Available()
}

// volCapabilityOK is the volV=1 predicate: ublk loads, pt-volfs runs, S3 is
// configured, and CH takes serial= and readonly= on a disk.
func volCapabilityOK() bool {
	if !ublk.Available() || s3Client == nil {
		return false
	}
	if out, err := exec.Command(volHelperPath, "--version").CombinedOutput(); err != nil || len(out) == 0 {
		return false
	}
	volCHOnce.Do(func() {
		out, _ := exec.Command(chBinary, "--help").CombinedOutput()
		s := string(out)
		volCHOK = strings.Contains(s, "serial=") && strings.Contains(s, "readonly=")
		if !volCHOK {
			log.Printf("[host-agent] volumes: %s does not advertise serial=/readonly= disks", chBinary)
		}
	})
	return volCHOK
}

func volRefreshCapability() {
	volCapable.Store(volClient() != nil && volCapabilityOK())
}

// volBeatFields adds the volume capability to a heartbeat body. Every beat
// needs them, the minimal ones too (secret republish, snapshot orphan sweep):
// the CP reads an absent volV as 0 and an absent fingerprint as none, and a
// beat without them took the host out of volume placement and gateway duty
// until the next full beat.
func volBeatFields(body map[string]any) {
	body["volV"] = volAdvertisedV()
	if fp := volConfigFingerprint(); fp != "" {
		body["volConfigFingerprint"] = fp
	} else {
		body["volConfigFingerprint"] = nil
	}
	body["volL1Bytes"] = volL1Bytes.Load()
}

// volAdvertisedV is the heartbeat's volV.
func volAdvertisedV() int {
	if volCapable.Load() {
		return 1
	}
	return 0
}

// volConfigFingerprint is sha256(endpoint|region|bucket|P/vol/), or "" when S3
// is not configured.
func volConfigFingerprint() string {
	cfg := s3.FromEnv()
	if !cfg.Enabled() {
		return ""
	}
	p := strings.Trim(cfg.Prefix, "/")
	if p != "" {
		p += "/"
	}
	// Normalized so hosts that spell the same endpoint differently agree.
	ep := strings.ToLower(strings.TrimSuffix(strings.TrimPrefix(strings.TrimPrefix(cfg.Endpoint, "https://"), "http://"), "/"))
	sum := sha256.Sum256([]byte(ep + "|" + cfg.Region + "|" + cfg.Bucket + "|" + p + "vol/"))
	return hex.EncodeToString(sum[:])
}
