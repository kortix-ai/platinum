package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// H4 glue tests. The rule text and its JSON verification are unit-tested in
// internal/l2iso; this file tests the agent wiring — the slice gate, the
// verify-first fast path, the install, and the stale-chain teardown — with the
// nftRecorder from l2iso_test.go.

// buildGuardDocJSON is the `nft -j list table inet platinum_filter` a host
// returns once pt_build_out is installed for generation g: the base output chain
// plus the tagged rules, one carrying a drop so the enforce-mode check passes.
func buildGuardDocJSON(g l2iso.BuildGuard) string {
	tag := l2iso.BuildGuardTag(l2iso.BuildGuardRules(g))
	var items []string
	items = append(items, `{"chain":{"name":"`+l2iso.BuildGuardChain+`","type":"filter","hook":"output","prio":-10}}`)
	for _, r := range l2iso.BuildGuardRules(g) {
		verdict := `"accept":null`
		if strings.HasSuffix(r, " drop") {
			verdict = `"drop":null`
		}
		items = append(items, `{"rule":{"chain":"`+l2iso.BuildGuardChain+`","comment":"`+tag+`","expr":[{`+verdict+`}]}}`)
	}
	return `{"nftables":[` + strings.Join(items, ",") + `]}`
}

func withBuildSlice(t *testing.T, on bool) {
	t.Helper()
	old := useBuildSliceV.Load()
	useBuildSliceV.Store(on)
	t.Cleanup(func() { useBuildSliceV.Store(old) })
	oldRoot := buildCgroupRoot
	buildCgroupRoot = t.TempDir()
	t.Cleanup(func() { buildCgroupRoot = oldRoot })
	// A clean status between tests.
	setBuildGuardStatus(buildGuardStatus{})
	buildGuardMu.Lock()
	buildGuardLogged = ""
	buildGuardMu.Unlock()
}

// On a host without pt-builds.slice the guard is a no-op: no cgroup to match on,
// and single-tenant by nature. It must install nothing — and must tear down a
// chain a previous (sliced) incarnation left, whose cgroup id no longer resolves.
func TestEnsureBuildGuardNoSliceIsNoopButTearsDownStaleChain(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withBuildSlice(t, false)
	// A stale chain is present.
	r.tables["inet platinum_filter"] = `{"nftables":[{"chain":{"name":"` + l2iso.BuildGuardChain + `","type":"filter","hook":"output","prio":-10}}]}`

	if err := ensureBuildGuard(); err != nil {
		t.Fatalf("no-slice host must not error: %v", err)
	}
	if len(r.scripts) != 0 {
		t.Fatalf("no-slice host installed a ruleset: %v", r.scripts)
	}
	var deleted bool
	for _, c := range r.cmds {
		if strings.Contains(c, "delete chain inet platinum_filter "+l2iso.BuildGuardChain) {
			deleted = true
		}
	}
	if !deleted {
		t.Fatalf("stale chain was not torn down on a no-slice host: %v", r.cmds)
	}
	st := buildGuardSnapshot()
	if st.Active || st.Skipped == "" {
		t.Fatalf("status should be inactive+skipped, got %+v", st)
	}
}

// No slice, no chain: nothing to do, nothing touched.
func TestEnsureBuildGuardNoSliceNoChainDoesNothing(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withBuildSlice(t, false)
	r.tables["inet platinum_filter"] = `{"nftables":[]}`
	if err := ensureBuildGuard(); err != nil {
		t.Fatal(err)
	}
	if len(r.scripts) != 0 || len(r.cmds) != 0 {
		t.Fatalf("touched nft with no slice and no chain: cmds=%v scripts=%v", r.cmds, r.scripts)
	}
}

// Verify-first: when the chain already matches the generation, ensureBuildGuard
// is reads only — no flush, no re-add. This runs every 30s forever, so it must
// not churn the ruleset.
func TestEnsureBuildGuardVerifyFirstIsReadOnly(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withBuildSlice(t, true)
	g := l2iso.BuildGuard{Mode: l2iso.ModeEnforce, Slice: l2iso.BuildSlice}
	r.tables["inet platinum_filter"] = buildGuardDocJSON(g)

	if err := ensureBuildGuard(); err != nil {
		t.Fatalf("verify-first should pass on a correct chain: %v", err)
	}
	if len(r.scripts) != 0 {
		t.Fatalf("re-applied a correct chain (would churn every 30s): %v", r.scripts)
	}
	if st := buildGuardSnapshot(); !st.Active || st.Mode != "enforce" {
		t.Fatalf("status wrong: %+v", st)
	}
}

// Install path: an absent chain is created with one nft script, then proven by
// read-back. The script carries the cgroup-scoped ruleset for the build slice.
func TestEnsureBuildGuardInstallsWhenMissing(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withBuildSlice(t, true)
	g := l2iso.BuildGuard{Mode: l2iso.ModeEnforce, Slice: l2iso.BuildSlice}
	// Empty until the script runs; then the readback sees the installed chain.
	r.tables["inet platinum_filter"] = `{"nftables":[]}`
	oldScript := runNftScript
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		r.tables["inet platinum_filter"] = buildGuardDocJSON(g)
		return nil, nil
	}
	t.Cleanup(func() { runNftScript = oldScript })

	if err := ensureBuildGuard(); err != nil {
		t.Fatalf("install failed: %v", err)
	}
	if len(r.scripts) != 1 {
		t.Fatalf("want exactly one apply script, got %d", len(r.scripts))
	}
	s := r.scripts[0]
	for _, want := range []string{
		"add chain inet platinum_filter " + l2iso.BuildGuardChain + " { type filter hook output priority -10",
		`socket cgroupv2 level 1 "pt-builds.slice"`,
		"fib daddr type local",
		"169.254.0.0/16",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("apply script missing %q:\n%s", want, s)
		}
	}
	if st := buildGuardSnapshot(); !st.Active {
		t.Fatalf("status should be active after install: %+v", st)
	}
}

// After a reboot the build cgroup does not exist until the first build's crun
// mkdirs it, and nft refuses a `socket cgroupv2` rule naming a missing path
// ("cgroupv2 path fails"). Prod node-4, 2026-10-23: the chain stayed absent
// after its reboot, so the first build would have run with host-netns egress.
// The agent now creates the (empty) cgroup itself before installing the chain.
func TestEnsureBuildGuardCreatesCgroupBeforeInstall(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withBuildSlice(t, true)
	g := l2iso.BuildGuard{Mode: l2iso.ModeEnforce, Slice: l2iso.BuildSlice}
	cg := filepath.Join(buildCgroupRoot, l2iso.BuildSlice)
	r.tables["inet platinum_filter"] = `{"nftables":[]}`
	oldScript := runNftScript
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		if fi, err := os.Stat(cg); err != nil || !fi.IsDir() {
			return []byte("Error: cgroupv2 path fails: No such file or directory"), errors.New("exit status 1")
		}
		r.tables["inet platinum_filter"] = buildGuardDocJSON(g)
		return nil, nil
	}
	t.Cleanup(func() { runNftScript = oldScript })

	if err := ensureBuildGuard(); err != nil {
		t.Fatalf("guard not installed on a host whose build cgroup does not exist yet: %v", err)
	}
	if st := buildGuardSnapshot(); !st.Active {
		t.Fatalf("status should be active after install: %+v", st)
	}
}
