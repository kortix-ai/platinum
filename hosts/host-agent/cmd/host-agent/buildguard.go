package main

// Template-build egress isolation (H4; Linux-only glue). The rule text and its
// JSON verification live in internal/l2iso/buildguard.go, which also says why
// the chain exists and where every entry of its drop set comes from. This file
// only shells out to nft and wires it into the agent's lifecycle.
//
// Unlike ensureL2Isolation / ensureGuestInput, this is NOT schedulability-gating.
// Before this chain existed a build already ran with full host-netns egress, so
// a host that fails to install it is no worse off than every host was yesterday;
// refusing to schedule on that failure would be a strict regression. So the
// install is best-effort: it logs, reports through the heartbeat, and never
// takes the host out of rotation.
//
// It is also a NO-OP on a host without pt-builds.slice (useBuildSlice()==false:
// dev boxes, un-provisioned hosts). There, builds do not run under the slice, so
// the `socket cgroupv2` match would never fire — and nft cannot load a rule that
// names a cgroup path that does not exist. Those hosts are single-tenant by
// nature (no co-resident guests to protect), which is the same bar
// lowPrioBuildCommand's slice wrapper is gated on.
//
// Configuration, from the agent's process environment (read every cycle, from
// os.Getenv, so host.env + a restart is the break-glass):
//
//	PT_BUILD_EGRESS=enforce|audit   unset = enforce. audit only counts
//	                                (c_build_egr) instead of dropping.

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// buildGuardStatus is the heartbeat's view.
type buildGuardStatus struct {
	Mode    string `json:"mode"`
	Active  bool   `json:"active"` // chain live (false on a no-slice host)
	Tag     string `json:"tag,omitempty"`
	Skipped string `json:"skipped,omitempty"` // why it is not active
	Error   string `json:"error,omitempty"`
}

var (
	buildGuardMu      sync.Mutex
	buildGuardCurrent buildGuardStatus
	buildGuardLogged  string
)

// buildCgroupRoot is the cgroup v2 mount the `socket cgroupv2` match resolves
// its slice under; overridden in tests.
var buildCgroupRoot = "/sys/fs/cgroup"

func buildGuardSnapshot() buildGuardStatus {
	buildGuardMu.Lock()
	defer buildGuardMu.Unlock()
	return buildGuardCurrent
}

// buildGuardConfig builds the chain's inputs from the environment.
func buildGuardConfig() (l2iso.BuildGuard, []string) {
	raw := os.Getenv("PT_BUILD_EGRESS")
	mode, ok := l2iso.ParseBuildGuardMode(raw)
	var skipped []string
	if !ok {
		skipped = append(skipped, "PT_BUILD_EGRESS="+raw)
	}
	return l2iso.BuildGuard{Mode: mode, Slice: l2iso.BuildSlice}, skipped
}

// ensureBuildGuard installs and verifies pt_build_out, pt_build_in and the peer
// set they share. Best-effort: it returns an error for a genuine nft failure so
// the caller can log it, but the caller does NOT gate scheduling on it.
func ensureBuildGuard() error {
	// No slice → no cgroup for the match, and no co-resident tenants to protect.
	// Record it and tear down any stale chains a previous (sliced) incarnation of
	// this host left behind, so a host that lost its slice does not keep a chain
	// whose cgroup id no longer resolves.
	if !useBuildSlice() {
		st := buildGuardStatus{Mode: "n/a", Active: false, Skipped: "pt-builds.slice not loaded"}
		if doc := listTable("inet", l2iso.FilterTable); doc != nil {
			// The marking half first: pt_build_in alone is inert, pt_build_out
			// alone would let host-local connections through.
			for _, c := range []string{l2iso.BuildGuardChain, l2iso.BuildGuardInChain} {
				if !doc.HasChain(c) {
					continue
				}
				if out, err := runNft("delete", "chain", "inet", l2iso.FilterTable, c); err != nil {
					st.Error = fmt.Sprintf("remove stale %s: %v: %s", c, err, bytes.TrimSpace(out))
				}
			}
			// The peer set last: nft refuses to delete a set a rule still names.
			if doc.HasSet(l2iso.BuildGuardPeerSet) && st.Error == "" {
				if out, err := runNft("delete", "set", "inet", l2iso.FilterTable, l2iso.BuildGuardPeerSet); err != nil {
					st.Error = fmt.Sprintf("remove stale %s: %v: %s", l2iso.BuildGuardPeerSet, err, bytes.TrimSpace(out))
				}
			}
		}
		setBuildGuardStatus(st)
		return nil
	}

	g, skipped := buildGuardConfig()
	tag := l2iso.BuildGuardTag(g)
	st := buildGuardStatus{Mode: string(g.Mode), Tag: tag}
	err := applyBuildGuard(g)
	if err != nil {
		st.Error = err.Error()
		if len(st.Error) > 240 {
			st.Error = st.Error[:240]
		}
	} else {
		st.Active = true
	}
	if len(skipped) > 0 {
		st.Skipped = fmt.Sprintf("%v", skipped)
	}
	setBuildGuardStatus(st)

	logKey := fmt.Sprintf("%s|%v|%v", tag, skipped, err != nil)
	buildGuardMu.Lock()
	changed := logKey != buildGuardLogged
	buildGuardLogged = logKey
	buildGuardMu.Unlock()
	if changed {
		if len(skipped) > 0 {
			log.Printf("[host-agent] WARN build egress: ignored unparseable setting(s) %v", skipped)
		}
		if err == nil {
			log.Printf("[host-agent] build egress: chains inet %s %s + %s live (mode=%s tag=%q)",
				l2iso.FilterTable, l2iso.BuildGuardChain, l2iso.BuildGuardInChain, g.Mode, tag)
		} else {
			log.Printf("[host-agent] WARN build egress: chains inet %s %s + %s NOT installed: %v",
				l2iso.FilterTable, l2iso.BuildGuardChain, l2iso.BuildGuardInChain, err)
		}
	}
	return err
}

// startBuildSlice asks systemd to start pt-builds.slice, which creates its
// cgroup with the slice's CPU and IO limits. The unit has no [Install]: after a
// reboot nothing starts it until the first build's systemd-run. Idempotent on
// an active slice. A seam for tests.
var startBuildSlice = func() error { return startSlice("pt-builds.slice") }

var startSlice = func(slice string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if out, err := exec.CommandContext(ctx, "systemctl", "start", slice).CombinedOutput(); err != nil {
		return fmt.Errorf("systemctl start %s: %w: %s", slice, err, bytes.TrimSpace(out))
	}
	return nil
}

// ensureBuildSliceCgroup makes the cgroup the guard matches exist before nft
// loads a rule naming it. systemd's own slice first, so the cgroup carries the
// slice's limits from the start; a bare mkdir only if systemd did not make it
// (systemd adopts an existing directory when it does start the slice). The
// guard's 30 s re-verify also covers a slice that is ever stopped and started
// again: the rule would then name a dead cgroup id, which nft lists as a number
// rather than the path, so verification fails and the chains are rewritten.
func ensureBuildSliceCgroup(slice string) error {
	dir := filepath.Join(buildCgroupRoot, slice)
	if fi, err := os.Stat(dir); err == nil && fi.IsDir() {
		return nil
	}
	if err := startBuildSlice(); err != nil {
		log.Printf("[host-agent] build egress: %v; creating %s directly", err, dir)
	}
	if fi, err := os.Stat(dir); err == nil && fi.IsDir() {
		return nil
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create build cgroup %s: %w", slice, err)
	}
	return nil
}

func setBuildGuardStatus(st buildGuardStatus) {
	buildGuardMu.Lock()
	buildGuardCurrent = st
	buildGuardMu.Unlock()
}

func applyBuildGuard(g l2iso.BuildGuard) error {
	doc := listTable("inet", l2iso.FilterTable)
	if l2iso.VerifyBuildGuard(doc, g) == nil {
		return nil
	}
	for _, c := range l2iso.BuildGuardChainsNeedingRebuild(doc) {
		log.Printf("[host-agent] build egress: chain inet %s %s has the wrong spec, recreating", l2iso.FilterTable, c)
		if out, err := runNft("delete", "chain", "inet", l2iso.FilterTable, c); err != nil {
			return fmt.Errorf("delete stale %s chain: %w: %s", c, err, bytes.TrimSpace(out))
		}
	}
	// nft cannot load a `socket cgroupv2` match on a missing path, and the chain
	// then stays absent, so the first build runs with host-netns egress (prod
	// node-4, 2026-10-23, when the match was a cgroup only crun made).
	if err := ensureBuildSliceCgroup(g.Slice); err != nil {
		return err
	}
	if out, err := runNftScript(l2iso.BuildGuardRuleset(g)); err != nil {
		return fmt.Errorf("apply build egress chain: %w: %s", err, bytes.TrimSpace(out))
	}
	if err := l2iso.VerifyBuildGuard(listTable("inet", l2iso.FilterTable), g); err != nil {
		return fmt.Errorf("build egress chain not present after apply: %w", err)
	}
	return nil
}
