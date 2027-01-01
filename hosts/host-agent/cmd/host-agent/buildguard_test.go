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
// verify-first fast path, the install, the wrong-spec rebuild and the
// stale-chain teardown — with the nftRecorder from l2iso_test.go.

// buildGuardDocJSON is the `nft -j list table inet platinum_filter` a host
// returns once the guard is installed for generation g: the peer set as nft
// 1.0.9 reports it, the base output and input chains plus their tagged rules,
// drops carrying a drop verdict so the enforce-mode check passes.
func buildGuardDocJSON(g l2iso.BuildGuard) string {
	tag := l2iso.BuildGuardTag(g)
	items := []string{`{"set":{"family":"inet","name":"` + l2iso.BuildGuardPeerSet + `","table":"platinum_filter","type":["integer","mark"],"handle":2,"size":65536,"flags":["timeout","dynamic"],"timeout":5}}`}
	for _, c := range []struct {
		name, hook string
		rules      []string
	}{
		{l2iso.BuildGuardChain, "output", l2iso.BuildGuardRules(g)},
		{l2iso.BuildGuardInChain, "input", l2iso.BuildGuardInRules(g)},
	} {
		items = append(items, `{"chain":{"name":"`+c.name+`","type":"filter","hook":"`+c.hook+`","prio":-10}}`)
		for _, r := range c.rules {
			verdict := `"accept":null`
			if strings.HasSuffix(r, " drop") {
				verdict = `"drop":null`
			}
			items = append(items, `{"rule":{"chain":"`+c.name+`","comment":"`+tag+`","expr":[{`+verdict+`}]}}`)
		}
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
	// Never start a unit on the machine running the tests.
	oldStart := startBuildSlice
	startBuildSlice = func() error { return errors.New("no systemd in tests") }
	t.Cleanup(func() { startBuildSlice = oldStart })
	oldSlice := startSlice
	startSlice = func(string) error { return errors.New("no systemd in tests") }
	t.Cleanup(func() { startSlice = oldSlice })
	// A clean status between tests.
	setBuildGuardStatus(buildGuardStatus{})
	buildGuardMu.Lock()
	buildGuardLogged = ""
	buildGuardMu.Unlock()
}

// On a host without pt-builds.slice the guard is a no-op: no cgroup to match on,
// and single-tenant by nature. It must install nothing — and must tear down the
// chains a previous (sliced) incarnation left, whose cgroup id no longer
// resolves: the marking output half first, then the input half, then the peer
// set they name (nft refuses to delete a set a rule still references).
func TestEnsureBuildGuardNoSliceIsNoopButTearsDownStaleChain(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withBuildSlice(t, false)
	// Stale chains are present.
	r.tables["inet platinum_filter"] = buildGuardDocJSON(l2iso.BuildGuard{Mode: l2iso.ModeEnforce, Slice: l2iso.BuildSlice})

	if err := ensureBuildGuard(); err != nil {
		t.Fatalf("no-slice host must not error: %v", err)
	}
	if len(r.scripts) != 0 {
		t.Fatalf("no-slice host installed a ruleset: %v", r.scripts)
	}
	want := []string{
		"delete chain inet platinum_filter " + l2iso.BuildGuardChain,
		"delete chain inet platinum_filter " + l2iso.BuildGuardInChain,
		"delete set inet platinum_filter " + l2iso.BuildGuardPeerSet,
	}
	if strings.Join(r.cmds, "\n") != strings.Join(want, "\n") {
		t.Fatalf("stale chains not torn down output-first on a no-slice host:\n got %v\nwant %v", r.cmds, want)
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
		"add set inet platinum_filter " + l2iso.BuildGuardPeerSet + " { typeof ct id . ct mark",
		"add chain inet platinum_filter " + l2iso.BuildGuardChain + " { type filter hook output priority -10",
		"add chain inet platinum_filter " + l2iso.BuildGuardInChain + " { type filter hook input priority -10",
		`socket cgroupv2 level 2 "pt.slice/pt-builds.slice"`,
		"fib daddr type local ct state new ct mark set",
		"add @" + l2iso.BuildGuardPeerSet + " { ct id . jhash socket cgroupv2 level 3 ",
		"@" + l2iso.BuildGuardPeerSet + " ct mark set ct mark | 0x20000000 delete @" + l2iso.BuildGuardPeerSet,
		"169.254.0.0/16",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("apply script missing %q:\n%s", want, s)
		}
	}
	if st := buildGuardSnapshot(); !st.Active || st.Tag != l2iso.BuildGuardTag(g) {
		t.Fatalf("status should be active with the generation's tag after install: %+v", st)
	}
}

// The roll from #2229's generation (both chains, tag c8e4a8f0, no peer set) is
// one transaction: no chain is deleted, so there is no moment without a guard;
// the script declares the set, rewrites both chains, and the readback verifies.
func TestEnsureBuildGuardUpgradesTheUnpairedGeneration(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withBuildSlice(t, true)
	g := l2iso.BuildGuard{Mode: l2iso.ModeEnforce, Slice: l2iso.BuildSlice}
	cur := buildGuardDocJSON(g)
	set := cur[strings.Index(cur, `{"set"`):strings.Index(cur, `{"chain"`)]
	r.tables["inet platinum_filter"] = strings.ReplaceAll(strings.Replace(cur, set, "", 1), l2iso.BuildGuardTag(g), "pt-bge c8e4a8f0")
	oldScript := runNftScript
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		r.tables["inet platinum_filter"] = cur
		return nil, nil
	}
	t.Cleanup(func() { runNftScript = oldScript })

	if err := ensureBuildGuard(); err != nil {
		t.Fatalf("upgrade failed: %v", err)
	}
	if len(r.cmds) != 0 {
		t.Fatalf("the upgrade must not delete anything first: %v", r.cmds)
	}
	if len(r.scripts) != 1 || !strings.Contains(r.scripts[0], "add set inet platinum_filter "+l2iso.BuildGuardPeerSet) {
		t.Fatalf("want one script that declares the peer set, got %v", r.scripts)
	}
	if st := buildGuardSnapshot(); !st.Active || st.Tag != l2iso.BuildGuardTag(g) {
		t.Fatalf("status should be active with the new tag: %+v", st)
	}
}

// The roll from #2243's generation (the top-level "pt-builds.slice" match,
// paired at level 2) is the same single transaction: the peer set keeps its
// spec, both chains are rewritten for systemd's slice, nothing is deleted.
func TestEnsureBuildGuardUpgradesTheTopLevelGeneration(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withBuildSlice(t, true)
	g := l2iso.BuildGuard{Mode: l2iso.ModeEnforce, Slice: l2iso.BuildSlice}
	r.tables["inet platinum_filter"] = buildGuardDocJSON(l2iso.BuildGuard{Mode: l2iso.ModeEnforce, Slice: "pt-builds.slice"})
	oldScript := runNftScript
	runNftScript = func(script string) ([]byte, error) {
		r.scripts = append(r.scripts, script)
		r.tables["inet platinum_filter"] = buildGuardDocJSON(g)
		return nil, nil
	}
	t.Cleanup(func() { runNftScript = oldScript })

	if err := ensureBuildGuard(); err != nil {
		t.Fatalf("upgrade failed: %v", err)
	}
	if len(r.cmds) != 0 || len(r.scripts) != 1 {
		t.Fatalf("want one apply script and no deletes, got cmds=%v scripts=%d", r.cmds, len(r.scripts))
	}
	if !strings.Contains(r.scripts[0], `socket cgroupv2 level 2 "pt.slice/pt-builds.slice"`) || strings.Contains(r.scripts[0], `level 1 "pt-builds.slice"`) {
		t.Fatalf("the apply must match systemd's slice only:\n%s", r.scripts[0])
	}
	if st := buildGuardSnapshot(); !st.Active || st.Tag != l2iso.BuildGuardTag(g) {
		t.Fatalf("status should be active with the new tag: %+v", st)
	}
}

// A chain that exists with the wrong spec cannot be fixed by `add chain`: it is
// deleted and recreated. Only the wrong one: the healthy half is rewritten by
// the same apply script, never deleted on its own.
func TestEnsureBuildGuardRebuildsAWrongSpecChain(t *testing.T) {
	g := l2iso.BuildGuard{Mode: l2iso.ModeEnforce, Slice: l2iso.BuildSlice}
	for _, c := range []struct{ chain, from, to string }{
		{l2iso.BuildGuardChain, `"hook":"output"`, `"hook":"forward"`},
		{l2iso.BuildGuardInChain, `"hook":"input"`, `"hook":"prerouting"`},
	} {
		t.Run(c.chain, func(t *testing.T) {
			r := newRecorder()
			r.install(t)
			withBuildSlice(t, true)
			r.tables["inet platinum_filter"] = strings.Replace(buildGuardDocJSON(g), c.from, c.to, 1)
			oldScript := runNftScript
			runNftScript = func(script string) ([]byte, error) {
				r.scripts = append(r.scripts, script)
				r.tables["inet platinum_filter"] = buildGuardDocJSON(g)
				return nil, nil
			}
			t.Cleanup(func() { runNftScript = oldScript })

			if err := ensureBuildGuard(); err != nil {
				t.Fatalf("rebuild failed: %v", err)
			}
			if want := "delete chain inet platinum_filter " + c.chain; len(r.cmds) != 1 || r.cmds[0] != want {
				t.Fatalf("want only %q before the apply, got %v", want, r.cmds)
			}
			if len(r.scripts) != 1 {
				t.Fatalf("want exactly one apply script, got %d", len(r.scripts))
			}
		})
	}
}

// After a reboot nothing has started pt-builds.slice (the unit has no
// [Install]) until the first build's systemd-run, so its cgroup does not exist,
// and nft refuses a `socket cgroupv2` rule naming a missing path ("cgroupv2 path
// fails"). Prod node-4, 2026-10-23: the chain stayed absent after its reboot, so
// the first build would have run with host-netns egress. The agent starts the
// slice first, so systemd makes the cgroup with its limits; only if that does
// not produce it does the agent make the directory itself.
func TestEnsureBuildGuardStartsTheSliceBeforeInstall(t *testing.T) {
	r := newRecorder()
	r.install(t)
	withBuildSlice(t, true)
	g := l2iso.BuildGuard{Mode: l2iso.ModeEnforce, Slice: l2iso.BuildSlice}
	cg := filepath.Join(buildCgroupRoot, l2iso.BuildSlice)
	starts := 0
	startBuildSlice = func() error { starts++; return os.MkdirAll(cg, 0o755) } // as systemd would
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
		t.Fatalf("guard not installed after the slice was started: %v", err)
	}
	if starts != 1 {
		t.Fatalf("started the slice %d times, want once", starts)
	}
	// The slice exists now: a later re-apply (a foreign tag, a flush) must not
	// start it again.
	r.tables["inet platinum_filter"] = `{"nftables":[]}`
	if err := ensureBuildGuard(); err != nil {
		t.Fatal(err)
	}
	if starts != 1 {
		t.Fatalf("started an existing slice again (%d starts)", starts)
	}
}

// Without systemd's help the agent still makes the directory, as before.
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
