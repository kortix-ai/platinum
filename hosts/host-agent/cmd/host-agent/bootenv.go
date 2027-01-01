package main

// Boot env and egress trust: where they go depends on what the root disk is.
//
// A template clone is this boot's private copy, so the env and the public CA
// are written into it offline (debugfs, writeEnvIntoOverlay and
// prepareCAInOverlay) and pt-init exports them before the image starts.
//
// A volume root is the sandbox's durable state: every commit uploads it, a
// fork copies it, and the next start boots it on any host. Writing /etc/pt-env
// there persisted the create-time env (credentials, typically) into every
// commit and fork, and the CA files into images that outlive the authority.
// So for a volume root nothing is written to the disk. The env and the CA are
// staged here, and sent over the agent's vsock channel (op run_env) the moment
// the guest answers its readiness ping; the agent keeps them in a tmpfs,
// /run/pt, and gives them to every command it starts (invm-agent runenv.go).
//
// What this costs: a process the image starts at boot, before the agent has
// the env, does not see it. Commands, managed processes and terminals do.

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// runEnvRequest is the guest's run_env op.
type runEnvRequest struct {
	Op        string   `json:"op"`
	Env       []string `json:"env,omitempty"`
	RunEnvSet bool     `json:"run_env_set,omitempty"`
	CACert    string   `json:"ca_cert,omitempty"`
	ClearCA   bool     `json:"clear_ca,omitempty"`
}

type runEnvReply struct {
	OK       bool     `json:"ok"`
	Error    string   `json:"error,omitempty"`
	Rejected []string `json:"rejected,omitempty"`
}

// errRunEnvUnsupported: the guest's agent predates run_env.
var errRunEnvUnsupported = errors.New("guest agent has no run_env")

// sendRunEnv is a var for the tests.
var sendRunEnv = func(sandboxID string, r runEnvRequest, timeout time.Duration) (runEnvReply, error) {
	r.Op = "run_env"
	gate := guestGateFor(sandboxID)
	gate.enter()
	defer gate.leave()
	var out runEnvReply
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 5*time.Second)
	if err != nil {
		return out, err
	}
	defer conn.Close()
	if err := writeJSON(conn, r); err != nil {
		return out, err
	}
	if err := readJSON(conn, &out, timeout); err != nil {
		return out, err
	}
	return out, nil
}

// runEnv sends r and turns the reply into an error. Refused keys are logged
// by name (never a value).
func runEnv(sandboxID string, r runEnvRequest) error {
	reply, err := sendRunEnv(sandboxID, r, 10*time.Second)
	if err != nil {
		return fmt.Errorf("run_env: %w", err)
	}
	reportRejectedEnvKeys(sandboxID, "guest", reply.Rejected)
	if !reply.OK {
		if strings.Contains(reply.Error, "unknown op") {
			return errRunEnvUnsupported
		}
		return fmt.Errorf("run_env: %s", reply.Error)
	}
	return nil
}

// stagedRunEnv is what a volume-root boot delivers once the guest answers.
type stagedRunEnv struct {
	req runEnvRequest
	ca  *sandboxCA // nil: no CA in this boot's policy
}

var (
	runEnvMu     sync.Mutex
	runEnvStaged = map[string]*stagedRunEnv{}
	// volRootBoot records whether the sandbox's current boot is from a volume
	// root, for the live CA install and env write that follow it.
	volRootBoot = map[string]bool{}
)

func dropStagedRunEnv(sandboxID string) {
	runEnvMu.Lock()
	delete(runEnvStaged, sandboxID)
	runEnvMu.Unlock()
}

func forgetVolRootBoot(sandboxID string) {
	runEnvMu.Lock()
	delete(volRootBoot, sandboxID)
	delete(runEnvStaged, sandboxID)
	runEnvMu.Unlock()
}

// volRootBootFile, in the jail, records that the current boot is from a
// volume root. It outlives a host-agent restart, after which the in-memory
// record is gone and the volume daemon may not answer: falling back to the
// template path then would write the env or the CA onto the volume.
const volRootBootFile = "boot-root-volume"

// bootsFromVolume reports whether trust and env for sandboxID must go over
// vsock rather than onto its root disk.
func bootsFromVolume(sandboxID string) bool {
	runEnvMu.Lock()
	v, known := volRootBoot[sandboxID]
	runEnvMu.Unlock()
	if known {
		return v
	}
	// A boot from before this agent restarted.
	return volRootBootMarked(sandboxID) || volHasRootMount(sandboxID)
}

func volRootBootMarked(sandboxID string) bool {
	_, err := os.Stat(filepath.Join(jailDirFor(sandboxID), volRootBootFile))
	return err == nil
}

// recordVolRootBoot keeps the boot's root kind in memory and in the jail.
func recordVolRootBoot(sandboxID, jailDir string, rootVol bool) error {
	runEnvMu.Lock()
	volRootBoot[sandboxID] = rootVol
	delete(runEnvStaged, sandboxID)
	runEnvMu.Unlock()
	marker := filepath.Join(jailDir, volRootBootFile)
	if !rootVol {
		if err := os.Remove(marker); err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("clear root-volume marker: %w", err)
		}
		return nil
	}
	if err := os.WriteFile(marker, nil, 0o600); err != nil {
		return fmt.Errorf("record root-volume boot: %w", err)
	}
	return nil
}

// validBootEnv splits env into KEY=VALUE pairs with a POSIX key, sorted, and
// the keys refused (sorted). The line format and the shell cannot carry a key
// like "MY-KEY", so it never reaches the guest, but it is named, not dropped
// in silence.
func validBootEnv(env map[string]string) (kv []string, rejected []string) {
	for k, v := range env {
		if !envKeyRE.MatchString(k) {
			rejected = append(rejected, k)
			continue
		}
		kv = append(kv, k+"="+v)
	}
	sort.Strings(kv)
	sort.Strings(rejected)
	return kv, rejected
}

// reportRejectedEnvKeys logs refused key names, quoted and capped: a key is a
// caller's text, never a value.
func reportRejectedEnvKeys(sandboxID, where string, rejected []string) {
	if len(rejected) == 0 {
		return
	}
	names := make([]string, 0, len(rejected))
	for i, k := range rejected {
		if i == 8 {
			names = append(names, fmt.Sprintf("… %d more", len(rejected)-8))
			break
		}
		if len(k) > 64 {
			k = k[:64] + "…"
		}
		names = append(names, fmt.Sprintf("%q", k))
	}
	log.Printf("[host-agent] WARN %s: %d env key(s) refused by %s, not POSIX names: %s",
		sandboxID, len(rejected), where, strings.Join(names, ", "))
}

// prepareBootEnv is startVMAt's env and trust step, before CH starts.
func prepareBootEnv(sandboxID, overlayPath, jailDir string, rootVol bool, egress *egresspolicy.Wire) error {
	// PEEK (non-draining): the boot retry re-clones a fresh overlay each attempt,
	// so every attempt must re-write /etc/pt-env. Cleared once after the boot loop.
	bootEnv := map[string]string{}
	for k, v := range peekPendingEnv(sandboxID) {
		bootEnv[k] = v
	}
	var ca *sandboxCA
	if egress != nil {
		pol, err := egresspolicy.Parse(*egress)
		if err != nil {
			return fmt.Errorf("invalid create-time egress policy: %w", err)
		}
		if pol.NeedsCA() {
			if ca, err = loadOrCreateSandboxCA(sandboxID, jailDir); err != nil {
				return fmt.Errorf("prepare create-time egress CA: %w", err)
			}
		}
	}
	kv, rejected := validBootEnv(bootEnv)
	reportRejectedEnvKeys(sandboxID, "the host", rejected)

	if err := recordVolRootBoot(sandboxID, jailDir, rootVol); err != nil {
		return err
	}

	if rootVol {
		// The tmpfs is empty on every boot, whatever an earlier boot proved.
		if ca != nil {
			forgetGuestCAReady(sandboxID)
		}
		if len(kv) == 0 && ca == nil {
			return nil
		}
		st := &stagedRunEnv{req: runEnvRequest{Env: kv, RunEnvSet: true}, ca: ca}
		if ca != nil {
			st.req.CACert = string(ca.pemCert)
		}
		runEnvMu.Lock()
		runEnvStaged[sandboxID] = st
		runEnvMu.Unlock()
		return nil
	}

	// A template clone: inject user env and, for a transform policy, the PUBLIC
	// per-sandbox CA trust into the freshly-cloned overlay BEFORE CH boots. This
	// ordering is load-bearing: Node reads NODE_EXTRA_CA_CERTS only at process
	// startup, and a pre-boot vsock call cannot succeed because CH does not
	// exist yet. Everything here is offline debugfs work (normally a few
	// milliseconds); the CA private key and real credentials never enter the
	// image.
	// A disk whose guest was killed mid-mount (every disk-only stop) still has a
	// journal to replay; debugfs would write under it (rootfs_journal_replay.go).
	if ca != nil || len(bootEnv) > 0 {
		if err := replayJournalBeforeOfflineWrite(sandboxID, overlayPath); err != nil {
			return err
		}
	}
	if ca != nil {
		caEnv, err := prepareCAInOverlay(overlayPath, jailDir, ca)
		if err != nil {
			return fmt.Errorf("prepare create-time guest trust: %w", err)
		}
		for k, v := range caEnv {
			bootEnv[k] = v // platform trust settings override caller values
		}
	}
	if len(bootEnv) > 0 {
		if err := writeEnvIntoOverlay(overlayPath, bootEnv, jailDir); err != nil {
			return fmt.Errorf("inject boot environment: %w", err)
		}
	}
	return nil
}

// deliverStagedRunEnv sends a volume-root boot's staged env and CA. Called by
// waitForGuestReady after a good ping, so a sandbox is never reported ready
// without them; an error keeps it polling. A guest agent that has no run_env
// (an old template agent on a volume root) cannot take them: the boot goes on
// without, loudly, because writing them to the disk is what this replaced.
func deliverStagedRunEnv(sandboxID string) error {
	runEnvMu.Lock()
	st := runEnvStaged[sandboxID]
	runEnvMu.Unlock()
	if st == nil {
		return nil
	}
	err := runEnv(sandboxID, st.req)
	if errors.Is(err, errRunEnvUnsupported) {
		log.Printf("[host-agent] WARN %s: volume root booted WITHOUT its env (%d keys) or egress CA: the guest agent predates run_env",
			sandboxID, len(st.req.Env))
		err = nil
		st.ca = nil
	} else if err != nil {
		return err
	}
	runEnvMu.Lock()
	if runEnvStaged[sandboxID] == st {
		delete(runEnvStaged, sandboxID)
	}
	runEnvMu.Unlock()
	if st.ca != nil {
		if rerr := recordGuestCAReady(sandboxID, st.ca); rerr != nil {
			log.Printf("[host-agent] WARN %s: record run_env CA: %v", sandboxID, rerr)
		} else {
			markGuestCAReady(sandboxID, st.ca)
		}
	}
	log.Printf("[host-agent] %s: run env delivered over vsock (%d keys, ca=%v)", sandboxID, len(st.req.Env), st.ca != nil)
	return nil
}

// forgetGuestCAReady drops the proof that the CA reached the guest.
func forgetGuestCAReady(sandboxID string) {
	caMu.Lock()
	delete(guestCAPrepared, sandboxID)
	caMu.Unlock()
	_ = os.Remove(filepath.Join(dataRoot, "vms", sandboxID, caGuestReadyFile))
}
