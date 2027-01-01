package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

// perVMHarness runs the per-VM uid code against a temp data root with every
// privileged effect simulated: who owns what (chLchown / chUIDOwner), the ACLs
// (chACLRead / chACLWrite), the processes /proc shows (chUIDProcScan), which pids
// are alive, the SIGKILLs and the clock. Nothing here needs root.
type perVMHarness struct {
	t      *testing.T
	owners map[string][2]int
	acls   map[string]posixACL
	procs  map[int][]chUIDProc
	alive  map[int]bool
	killed []int
	now    time.Time
}

func newPerVMHarness(t *testing.T) *perVMHarness {
	t.Helper()
	h := &perVMHarness{t: t, owners: map[string][2]int{}, acls: map[string]posixACL{}, procs: map[int][]chUIDProc{}, alive: map[int]bool{}, now: time.Unix(1_800_000_000, 0)}
	prevData, prevState, prevUsed := dataRoot, chPerVMStateDir, chPerVMUsedMarker
	prevAlloc := chUIDs
	prevLchown, prevOwner, prevRead, prevWrite := chLchown, chUIDOwner, chACLRead, chACLWrite
	prevScan, prevKill, prevAlive, prevNow, prevGroups := chUIDProcScan, chUIDKill, chUIDPidAlive, chUIDNow, chPerVMGroups
	prevLoop := chUIDLoopEnabled
	t.Cleanup(func() {
		dataRoot, chPerVMStateDir, chPerVMUsedMarker = prevData, prevState, prevUsed
		chUIDs = prevAlloc
		chLchown, chUIDOwner, chACLRead, chACLWrite = prevLchown, prevOwner, prevRead, prevWrite
		chUIDProcScan, chUIDKill, chUIDPidAlive, chUIDNow, chPerVMGroups = prevScan, prevKill, prevAlive, prevNow, prevGroups
		chUIDLoopEnabled = prevLoop
	})
	chUIDLoopEnabled = false // reconcile is driven by the test itself
	dataRoot = t.TempDir()
	chPerVMStateDir = filepath.Join(t.TempDir(), "pt-ch-uid")
	chPerVMUsedMarker = filepath.Join(t.TempDir(), "ch-uid-per-vm.used")
	chUIDs = newCHUIDAllocator()
	chLchown = func(p string, u, g int) error { h.owners[p] = [2]int{u, g}; return nil }
	chUIDOwner = func(p string) (int, int, bool) {
		if _, err := os.Lstat(p); err != nil {
			return 0, 0, false
		}
		o := h.owners[p] // absent: root
		return o[0], o[1], true
	}
	chACLRead = func(p string) (posixACL, error) {
		fi, err := os.Lstat(p)
		if err != nil {
			return nil, err
		}
		if a, ok := h.acls[p]; ok {
			return a.clone(), nil
		}
		return aclFromMode(fi.Mode()), nil
	}
	chACLWrite = func(p string, a posixACL) error {
		if _, err := os.Lstat(p); err != nil {
			return err
		}
		h.acls[p] = a.normalize()
		return nil
	}
	chUIDProcScan = func() (map[int][]chUIDProc, bool) {
		out := map[int][]chUIDProc{}
		for u, ps := range h.procs {
			out[u] = append([]chUIDProc(nil), ps...)
		}
		return out, true
	}
	chUIDKill = func(pid int, _ func() bool) { h.killed = append(h.killed, pid) }
	chUIDPidAlive = func(pid int) bool { return h.alive[pid] }
	chUIDNow = func() time.Time { return h.now }
	chPerVMGroups = func() []int { return []int{993, 988} }
	t.Setenv(chUIDPerVMEnv, "1")
	t.Setenv(chUIDEnv, "")
	t.Setenv(chPrivDropEnv, "1")
	return h
}

func (h *perVMHarness) write(p, body string) string {
	h.t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		h.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		h.t.Fatal(err)
	}
	return p
}

// jail makes a cold-boot jail: rootfs, a stop-snap, a volume node dir.
func (h *perVMHarness) jail(sbx string) string {
	j := jailDirFor(sbx)
	h.write(filepath.Join(j, "rootfs.ext4"), "disk")
	h.write(filepath.Join(j, "stop-snap", "memory-ranges"), "ram")
	h.write(filepath.Join(j, "vol", "vdb"), "node")
	return j
}

// template makes a shared template capture.
func (h *perVMHarness) template(name string) string {
	d := filepath.Join(dataRoot, "snapshot-templates", name)
	for _, f := range []string{"config.json", "state.json", "memory-ranges", "rootfs-template.ext4", "meta.json"} {
		h.write(filepath.Join(d, f), f)
	}
	return d
}

// cloneJail is what restoreClone builds: a jail whose snap/ symlinks the
// template's state and memory, and the argv it launches with.
func (h *perVMHarness) cloneJail(sbx, src string) (string, []string) {
	j := jailDirFor(sbx)
	h.write(filepath.Join(j, "rootfs.ext4"), "clone disk")
	snap := filepath.Join(j, "snap")
	h.write(filepath.Join(snap, "config.json"), `{"disks":[{"path":"`+filepath.Join(j, "rootfs.ext4")+`"}]}`)
	for _, f := range []string{"state.json", "memory-ranges"} {
		if err := os.Symlink(filepath.Join(src, f), filepath.Join(snap, f)); err != nil {
			h.t.Fatal(err)
		}
	}
	return j, []string{"-v", "--api-socket", filepath.Join(j, "api.sock"), "--restore", "source_url=file://" + snap + ",memory_restore_mode=ondemand", "--seccomp", "true"}
}

func (h *perVMHarness) tree(root string) []string {
	var out []string
	_ = filepath.Walk(root, func(p string, _ os.FileInfo, err error) error {
		if err == nil {
			out = append(out, p)
		}
		return nil
	})
	return out
}

func (h *perVMHarness) owner(p string) [2]int { return h.owners[p] }

func bootArgs(sbx string) []string {
	j := jailDirFor(sbx)
	return []string{"--api-socket", filepath.Join(j, "api.sock"), "--disk", "path=" + filepath.Join(j, "rootfs.ext4") + ",readonly=off", "--seccomp", "true"}
}

// ── the identity and the launch argv ─────────────────────────────────────────

// The setpriv argv a per-VM launch carries, spelled out literally: its own uid,
// gid = uid, kvm + platinum passed explicitly (no passwd entry, so no
// --init-groups), and the full capability drop.
func TestCHPerVMSetprivArgv(t *testing.T) {
	noPlatinumGroup(t)
	id := &chVMIdentity{UID: 1610612740, GID: 1610612740, Groups: []int{993, 988}}
	want := []string{"/usr/bin/setpriv", "--reuid=1610612740", "--regid=1610612740", "--groups=993,988", "--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--"}
	for _, env := range []string{"", "1"} {
		t.Setenv(chUIDPerVMEnv, env)
		if got := chPrivDropPrefixAs(id); !reflect.DeepEqual(got, want) {
			t.Fatalf("PT_CH_UID_PER_VM=%q:\n got %q\nwant %q", env, got, want)
		}
	}
	none := &chVMIdentity{UID: 1610612740, GID: 1610612740}
	if got := chPrivDropPrefixAs(none); !reflect.DeepEqual(got[1:4], []string{"--reuid=1610612740", "--regid=1610612740", "--clear-groups"}) {
		t.Fatalf("no kvm/platinum group on the host: want --clear-groups, got %q", got)
	}
	// Scope confirmation still finds CH behind the per-VM flags.
	full := cat([]string{"systemd-run", "--scope", "--"}, want, []string{"/x/cloud-hypervisor", "--api-socket", "a"})
	if got := scopeTarget(full); got != "/x/cloud-hypervisor" {
		t.Fatalf("scopeTarget behind per-VM flags = %q", got)
	}
}

// launchCHAs builds both the scope and the direct launch from the identity.
func TestLaunchCHAsRunsCHAsItsUID(t *testing.T) {
	snapshotLaunchState(t)
	_, capFree := fakeCH(t)
	t.Setenv(chUIDPerVMEnv, "1")
	id := &chVMIdentity{UID: 1610612741, GID: 1610612741, Groups: []int{993}}
	drop := chPrivDropPrefixAs(id)
	boot := []string{"--api-socket", "/tmp/x.sock", "--seccomp", "true"}
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true, BuildSlice: true})
	cmd := launchCHAs("sbx1", 2, 1024, boot, id)
	if want := scopeLaunchArgv(t, cmd, 2, 1024, cat(drop, []string{capFree}), boot); !reflect.DeepEqual(cmd.Args, want) {
		t.Fatalf("scope launch:\n got %q\nwant %q", cmd.Args, want)
	}
	setLaunchMode(launchMode{SystemdRun: true, Reason: "pt-vms.slice not loaded"})
	cmd = launchCHAs("sbx1", 2, 1024, boot, id)
	if want := cat(drop, []string{capFree}, boot); !reflect.DeepEqual(cmd.Args, want) {
		t.Fatalf("direct launch:\n got %q\nwant %q", cmd.Args, want)
	}
	// No capability-free copy: a launch holding a uid fails rather than run as root.
	chPrivDropSource = filepath.Join(t.TempDir(), "missing")
	chPrivDropBinary = filepath.Join(t.TempDir(), "x", "cloud-hypervisor")
	cmd = launchCHAs("sbx1", 2, 1024, boot, id)
	if cmd.Args[0] != setprivBinary || !reflect.DeepEqual(cmd.Args[:len(drop)], drop) {
		t.Fatalf("without the copy a per-VM launch must still go through setpriv, got %q", cmd.Args)
	}
}

// Off is byte-for-byte today: no allocation, no record dir, today's dir modes,
// and the configured-user helpers do what they did.
func TestCHPerVMOffChangesNothing(t *testing.T) {
	noPlatinumGroup(t)
	t.Setenv(chUIDPerVMEnv, "")
	t.Setenv(chUIDEnv, "")
	t.Setenv(chPrivDropEnv, "")
	if chPerVMEnabled() || chDropEnabled() {
		t.Fatal("flag unset must leave the drop off")
	}
	if got := chPrivDropPrefix(); got != nil {
		t.Fatalf("all flags off: prefix must be nil, got %q", got)
	}
	if chPerVMPrivateDirPerm() != 0o755 {
		t.Fatalf("new jail dirs must stay 0755 with the flag off, got %o", chPerVMPrivateDirPerm())
	}
	t.Setenv(chPrivDropEnv, "1")
	if got := chPrivDropPrefix(); !reflect.DeepEqual(got, wantPrivDrop) {
		t.Fatalf("privdrop only:\n got %q\nwant %q", got, wantPrivDrop)
	}
	pinCHUID(t)
	if got := chPrivDropPrefix(); !reflect.DeepEqual(got, wantUIDDrop) {
		t.Fatalf("shared user:\n got %q\nwant %q", got, wantUIDDrop)
	}
	for _, v := range []string{"0", "true", "yes", " "} {
		t.Setenv(chUIDPerVMEnv, v)
		if chPerVMEnabled() {
			t.Fatalf("%q must not enable per-VM uids (only \"1\")", v)
		}
	}
	// chUIDStartup on a host that never set it touches nothing.
	prevState, prevUsed := chPerVMStateDir, chPerVMUsedMarker
	chPerVMStateDir = filepath.Join(t.TempDir(), "absent")
	chPerVMUsedMarker = filepath.Join(t.TempDir(), "absent.used")
	t.Cleanup(func() { chPerVMStateDir, chPerVMUsedMarker = prevState, prevUsed })
	chUIDStartup()
	if _, err := os.Stat(chPerVMStateDir); !os.IsNotExist(err) {
		t.Fatalf("startup with the flag never set must not create %s (err=%v)", chPerVMStateDir, err)
	}
}

// ── allocation ───────────────────────────────────────────────────────────────

func TestCHPerVMAllocatesUniqueUIDsInRange(t *testing.T) {
	h := newPerVMHarness(t)
	seen := map[int]string{}
	for i := 0; i < 300; i++ {
		sbx := fmt.Sprintf("sbx_%04d", i)
		h.jail(sbx)
		id, err := chPerVMPrepareLaunch(sbx, bootArgs(sbx))
		if err != nil {
			t.Fatal(err)
		}
		if !chPerVMInRange(id.UID) || id.UID == chPerVMProbeUID {
			t.Fatalf("uid %d outside the VM part of the range", id.UID)
		}
		if id.GID != id.UID || !reflect.DeepEqual(id.Groups, []int{993, 988}) {
			t.Fatalf("identity %+v: gid must equal uid, groups kvm+platinum", id)
		}
		if prev, dup := seen[id.UID]; dup {
			t.Fatalf("uid %d given to %s and %s", id.UID, prev, sbx)
		}
		seen[id.UID] = sbx
		if _, err := os.Stat(filepath.Join(chPerVMStateDir, strconv.Itoa(id.UID)+".json")); err != nil {
			t.Fatalf("no record for uid %d: %v", id.UID, err)
		}
	}
	// The probe uid is never handed out, even when the cursor reaches it.
	chUIDs.mu.Lock()
	chUIDs.cursor = chPerVMSlots - 1
	chUIDs.mu.Unlock()
	h.jail("sbx_last")
	a, _ := chPerVMPrepareLaunch("sbx_last", bootArgs("sbx_last"))
	h.jail("sbx_wrap")
	b, _ := chPerVMPrepareLaunch("sbx_wrap", bootArgs("sbx_wrap"))
	if a.UID != chPerVMProbeUID-1 || b.UID == chPerVMProbeUID || !chPerVMInRange(b.UID) || seen[b.UID] != "" {
		t.Fatalf("cursor wrap: got %d then %d (probe %d)", a.UID, b.UID, chPerVMProbeUID)
	}
	// The record directory is private.
	if fi, err := os.Stat(chPerVMStateDir); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("state dir mode: %v %v", fi.Mode().Perm(), err)
	}
}

// A released uid is the LAST to come back: the cursor walks the whole range first.
func TestCHPerVMReleasedUIDIsNotReusedAtOnce(t *testing.T) {
	h := newPerVMHarness(t)
	h.jail("sbx_a")
	a, _ := chPerVMPrepareLaunch("sbx_a", bootArgs("sbx_a"))
	chUIDs.bindPID(a.UID, 100)
	h.now = h.now.Add(time.Hour)
	chUIDs.reconcile() // pid 100 is not alive, nothing runs as a.UID: released
	if _, err := os.Stat(filepath.Join(chPerVMStateDir, strconv.Itoa(a.UID)+".json")); !os.IsNotExist(err) {
		t.Fatalf("record of a released uid still present (err=%v)", err)
	}
	h.jail("sbx_b")
	b, _ := chPerVMPrepareLaunch("sbx_b", bootArgs("sbx_b"))
	if b.UID == a.UID {
		t.Fatalf("released uid %d handed out again straight away", a.UID)
	}
}

// ── what a launch is given ───────────────────────────────────────────────────

func TestCHPerVMJailIsPrivateAndOwnedByItsUID(t *testing.T) {
	h := newPerVMHarness(t)
	ja := h.jail("sbx_a")
	jb := h.jail("sbx_b")
	a, err := chPerVMPrepareLaunch("sbx_a", bootArgs("sbx_a"))
	if err != nil {
		t.Fatal(err)
	}
	b, err := chPerVMPrepareLaunch("sbx_b", bootArgs("sbx_b"))
	if err != nil {
		t.Fatal(err)
	}
	if a.UID == b.UID {
		t.Fatal("two live VMs share a uid")
	}
	for _, c := range []struct {
		jail string
		uid  int
	}{{ja, a.UID}, {jb, b.UID}} {
		fi, _ := os.Stat(c.jail)
		if fi.Mode().Perm() != 0o700 {
			t.Fatalf("%s mode %o, want 0700 (no other VM's uid may traverse it)", c.jail, fi.Mode().Perm())
		}
		for _, p := range h.tree(c.jail) {
			if got := h.owner(p); got != [2]int{c.uid, c.uid} {
				t.Fatalf("%s owned by %v, want its VM's uid %d:%d", p, got, c.uid, c.uid)
			}
		}
	}
	// A new jail made under the flag is private from its first instant.
	if chPerVMPrivateDirPerm() != 0o700 {
		t.Fatalf("new jail perm under the flag: %o", chPerVMPrivateDirPerm())
	}
}

// The scratch file lives outside the jail in a 0700 root dir: the VM's uid owns
// the file and gets only a traverse entry on the dir; release takes both back.
func TestCHPerVMScratchDiskGrantedAndReleased(t *testing.T) {
	h := newPerVMHarness(t)
	h.jail("sbx_s")
	sp := h.write(scratchPath("sbx_s"), "scratch")
	_ = os.Chmod(filepath.Dir(sp), 0o700)
	args := append(bootArgs("sbx_s"), "path="+sp+",readonly=off,image_type=raw,num_queues=1,queue_size=256,id=ptscratch,serial=pt-scratch")
	id, err := chPerVMPrepareLaunch("sbx_s", args)
	if err != nil {
		t.Fatal(err)
	}
	if h.owner(sp) != [2]int{id.UID, id.UID} {
		t.Fatalf("scratch owned by %v", h.owner(sp))
	}
	if p, ok := h.acls[filepath.Dir(sp)].userPerm(uint32(id.UID)); !ok || p != aclPermX {
		t.Fatalf("scratch dir ACL %v: want x for %d", h.acls[filepath.Dir(sp)], id.UID)
	}
	chUIDs.bindPID(id.UID, 77)
	h.now = h.now.Add(time.Hour)
	chUIDs.reconcile()
	if h.owner(sp) != [2]int{0, 0} {
		t.Fatalf("released scratch still owned by %v", h.owner(sp))
	}
	if _, ok := h.acls[filepath.Dir(sp)].userPerm(uint32(id.UID)); ok {
		t.Fatal("released uid kept its traverse entry on the scratch dir")
	}

	// A memory resume names the scratch disk only in the snapshot's config.json.
	h.jail("sbx_r")
	rp := h.write(scratchPath("sbx_r"), "scratch")
	snap := filepath.Join(jailDirFor("sbx_r"), "stop-snap")
	h.write(filepath.Join(snap, "config.json"), `{"disks":[{"path":"`+rp+`"}]}`)
	resume := []string{"-v", "--api-socket", filepath.Join(jailDirFor("sbx_r"), "api.sock"), "--restore", "source_url=file://" + snap + ",resume=true,memory_restore_mode=ondemand"}
	rid, err := chPerVMPrepareLaunch("sbx_r", resume)
	if err != nil {
		t.Fatal(err)
	}
	if h.owner(rp) != [2]int{rid.UID, rid.UID} {
		t.Fatalf("a resume's scratch disk (named in config.json) owned by %v, want %d", h.owner(rp), rid.UID)
	}
}

// THE SHARED SOURCE. Two clones of one template restore at once: neither is
// ever given ownership of it, each holds its own ACL entries, and one's release
// leaves the other's read access exactly as it was (the mask included).
func TestCHPerVMSharedSnapshotSourceIsNeverChowned(t *testing.T) {
	h := newPerVMHarness(t)
	src := h.template("tpl")
	_, argsA := h.cloneJail("sbx_a", src)
	_, argsB := h.cloneJail("sbx_b", src)
	a, err := chPerVMPrepareLaunch("sbx_a", argsA)
	if err != nil {
		t.Fatal(err)
	}
	b, err := chPerVMPrepareLaunch("sbx_b", argsB)
	if err != nil {
		t.Fatal(err)
	}
	files := []string{filepath.Join(src, "state.json"), filepath.Join(src, "memory-ranges")}
	for _, p := range h.tree(src) {
		if o := h.owner(p); o != [2]int{0, 0} {
			t.Fatalf("source %s was chowned to %v; a shared source must never belong to one VM", p, o)
		}
	}
	dirACL := h.acls[src]
	if dirACL.base(aclGroupObj) != 0 || dirACL.base(aclOther) != 0 || dirACL.base(aclUserObj) != 7 {
		t.Fatalf("source dir not locked to its owner: %v", dirACL)
	}
	for _, id := range []*chVMIdentity{a, b} {
		if dirACL.effectiveUserPerm(uint32(id.UID)) != aclPermX {
			t.Fatalf("uid %d: dir perm %d, want x", id.UID, dirACL.effectiveUserPerm(uint32(id.UID)))
		}
		for _, f := range files {
			if h.acls[f].effectiveUserPerm(uint32(id.UID)) != aclPermR {
				t.Fatalf("uid %d cannot read %s: %v", id.UID, f, h.acls[f])
			}
		}
	}
	if _, ok := h.acls[filepath.Join(src, "rootfs-template.ext4")]; ok {
		t.Fatal("only state.json and memory-ranges are read through the jail; the rootfs needs no entry")
	}

	// A's CH exits; B keeps running.
	chUIDs.bindPID(a.UID, 100)
	chUIDs.bindPID(b.UID, 200)
	h.procs[b.UID] = []chUIDProc{{PID: 200, CH: true, Sandbox: "sbx_b"}}
	h.now = h.now.Add(time.Hour)
	chUIDs.reconcile()
	for _, p := range append([]string{src}, files...) {
		if _, ok := h.acls[p].userPerm(uint32(a.UID)); ok {
			t.Fatalf("released uid %d still in %s's ACL", a.UID, p)
		}
	}
	if h.acls[src].effectiveUserPerm(uint32(b.UID)) != aclPermX {
		t.Fatalf("A's release took B's traverse away: %v", h.acls[src])
	}
	for _, f := range files {
		if h.acls[f].effectiveUserPerm(uint32(b.UID)) != aclPermR {
			t.Fatalf("A's release took B's read of %s away: %v", f, h.acls[f])
		}
	}
	if _, err := os.Stat(filepath.Join(chPerVMStateDir, strconv.Itoa(b.UID)+".json")); err != nil {
		t.Fatal("B is alive: its record must stay")
	}
	// And a third clone launching after that gets in without touching B.
	_, argsC := h.cloneJail("sbx_c", src)
	c, err := chPerVMPrepareLaunch("sbx_c", argsC)
	if err != nil {
		t.Fatal(err)
	}
	if h.acls[filepath.Join(src, "memory-ranges")].effectiveUserPerm(uint32(b.UID)) != aclPermR ||
		h.acls[filepath.Join(src, "memory-ranges")].effectiveUserPerm(uint32(c.UID)) != aclPermR {
		t.Fatalf("C's grant disturbed B: %v", h.acls[filepath.Join(src, "memory-ranges")])
	}
}

// A source a released per-VM uid still owns (a template its capturing CH wrote)
// goes back to root before a clone gets its entries; a live writer's does not.
func TestCHPerVMSourceOwnedByDeadWriterGoesToRoot(t *testing.T) {
	h := newPerVMHarness(t)
	src := h.template("tpl")
	dead := chPerVMUIDBase + 4000
	for _, p := range h.tree(src) {
		h.owners[p] = [2]int{dead, dead}
	}
	_, args := h.cloneJail("sbx_a", src)
	if _, err := chPerVMPrepareLaunch("sbx_a", args); err != nil {
		t.Fatal(err)
	}
	for _, p := range h.tree(src) {
		if o := h.owner(p); o != [2]int{0, 0} {
			t.Fatalf("%s still owned by released uid: %v", p, o)
		}
	}
}

// A restore from the jail's own stop-snap reads nothing outside the jail.
func TestCHRestoreSourcesOnlyOutsideTheJail(t *testing.T) {
	h := newPerVMHarness(t)
	j := h.jail("sbx_a")
	h.write(filepath.Join(j, "stop-snap", "state.json"), "s")
	h.write(filepath.Join(j, "stop-snap", "config.json"), "{}")
	if got := chRestoreSources(j, []string{"--restore", "source_url=file://" + filepath.Join(j, "stop-snap") + ",resume=true"}); len(got) != 0 {
		t.Fatalf("stop-snap restore: no outside source expected, got %+v", got)
	}
	src := h.template("tpl")
	cj, args := h.cloneJail("sbx_b", src)
	got := chRestoreSources(cj, args)
	realSrc, _ := filepath.EvalSymlinks(src)
	want := []chRestoreSource{{dir: realSrc, files: []string{filepath.Join(realSrc, "state.json"), filepath.Join(realSrc, "memory-ranges")}}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("clone sources:\n got %+v\nwant %+v", got, want)
	}
	if got := chRestoreSources(cj, bootArgs("sbx_b")); got != nil {
		t.Fatalf("a cold boot restores nothing: %+v", got)
	}
}

// ── release ──────────────────────────────────────────────────────────────────

// Release on exit: every path the uid was given is root's again, but only
// entries still owned by that uid (a newer launch of the same sandbox under
// another uid keeps its own).
func TestCHPerVMReleaseOnExitHandsJailBack(t *testing.T) {
	h := newPerVMHarness(t)
	j := h.jail("sbx_a")
	old, _ := chPerVMPrepareLaunch("sbx_a", bootArgs("sbx_a"))
	chUIDs.bindPID(old.UID, 100)
	h.alive[100], h.procs[old.UID] = true, []chUIDProc{{PID: 100, CH: true, Sandbox: "sbx_a"}}
	// A running CH writes its stop snapshot: the agent hands it the dir.
	snap := filepath.Join(j, "stop-snap")
	pinRunningCHForPerVM(t, filepath.Join(j, "api.sock"), 100, old.UID)
	chownForRunningCH(filepath.Join(j, "api.sock"), snap)
	h.write(filepath.Join(snap, "state.json"), "new")
	h.owners[filepath.Join(snap, "state.json")] = [2]int{old.UID, old.UID} // CH created it
	chUIDs.reconcile()
	if _, err := os.Stat(filepath.Join(chPerVMStateDir, strconv.Itoa(old.UID)+".json")); err != nil {
		t.Fatal("a live CH's uid was released")
	}
	// It stops; the teardown hands the jail back at once (before any cold boot
	// could run e2fsprogs over it as capability-less uid 0).
	delete(h.procs, old.UID)
	h.alive[100] = false
	track(t, "sbx_a", &vmEntry{jailDir: j})
	if err := endVM("sbx_a", true, "test", nil); err != nil {
		t.Fatal(err)
	}
	for _, p := range h.tree(j) {
		if o := h.owner(p); o != [2]int{0, 0} {
			t.Fatalf("after teardown %s still owned by %v", p, o)
		}
	}
	// start: a new launch, a new uid, while the old record is not reconciled yet.
	nw, _ := chPerVMPrepareLaunch("sbx_a", bootArgs("sbx_a"))
	if nw.UID == old.UID {
		t.Fatal("the dead CH's uid was reused before it was released")
	}
	h.now = h.now.Add(time.Hour)
	chUIDs.bindPID(nw.UID, 300)
	h.alive[300], h.procs[nw.UID] = true, []chUIDProc{{PID: 300, CH: true, Sandbox: "sbx_a"}}
	chUIDs.reconcile()
	for _, p := range h.tree(j) {
		if o := h.owner(p); o != [2]int{nw.UID, nw.UID} {
			t.Fatalf("old uid's release touched the new launch's %s: %v", p, o)
		}
	}
	if _, err := os.Stat(filepath.Join(chPerVMStateDir, strconv.Itoa(old.UID)+".json")); !os.IsNotExist(err) {
		t.Fatal("dead uid not released")
	}
}

// A process still running as the uid after its CH is gone (an escaped guest's
// leftover) is SIGKILLed, and the uid is released only once nothing runs as it.
func TestCHPerVMLeftoverProcessIsKilledBeforeRelease(t *testing.T) {
	h := newPerVMHarness(t)
	h.jail("sbx_a")
	id, _ := chPerVMPrepareLaunch("sbx_a", bootArgs("sbx_a"))
	chUIDs.bindPID(id.UID, 100)
	h.now = h.now.Add(time.Hour)
	h.procs[id.UID] = []chUIDProc{{PID: 555}, {PID: 556, Unread: true}}
	if chUIDs.reconcile(); len(h.killed) != 0 {
		t.Fatalf("killed %v, and one of them may be its CH", h.killed)
	}
	h.procs[id.UID] = []chUIDProc{{PID: 555}, {PID: 556}}
	chUIDs.reconcile()
	if !reflect.DeepEqual(h.killed, []int{555, 556}) {
		t.Fatalf("killed %v, want the leftovers 555 556", h.killed)
	}
	if _, err := os.Stat(filepath.Join(chPerVMStateDir, strconv.Itoa(id.UID)+".json")); err != nil {
		t.Fatal("released while processes still ran as the uid")
	}
	delete(h.procs, id.UID)
	chUIDs.reconcile()
	if _, err := os.Stat(filepath.Join(chPerVMStateDir, strconv.Itoa(id.UID)+".json")); !os.IsNotExist(err) {
		t.Fatal("not released once nothing ran as the uid")
	}
}

// The number of such a process can be another's by the time it is killed.
func TestCHPerVMKillsOnlyWhatStillRunsAsTheUID(t *testing.T) {
	cmd := exec.Command("sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _, _ = cmd.Process.Wait() })
	pid, uid := cmd.Process.Pid, os.Getuid()
	p := openedVMProc(t, pid)
	chUIDKill(pid, func() bool { return chUIDRunsAs(pid, uid+1) })
	if ended, err := p.waitEnd(100 * time.Millisecond); ended || err != nil {
		t.Fatalf("ended=%v, %v: it runs as another uid", ended, err)
	}
	chUIDKill(pid, func() bool { return chUIDRunsAs(pid, uid) })
	endsWithin(t, p, 10*time.Second)
	chUIDKill(pid, func() bool { t.Error("asked who a process is that has ended"); return true })
}

// A launch in flight (no pid yet, or the launcher not yet CH) is not released;
// a failed launch is, on the next pass.
func TestCHPerVMLaunchInFlightIsKept(t *testing.T) {
	h := newPerVMHarness(t)
	h.jail("sbx_a")
	id, _ := chPerVMPrepareLaunch("sbx_a", bootArgs("sbx_a"))
	chUIDs.reconcile()
	rec := filepath.Join(chPerVMStateDir, strconv.Itoa(id.UID)+".json")
	if _, err := os.Stat(rec); err != nil {
		t.Fatal("a launch being prepared lost its uid")
	}
	chUIDs.bindPID(id.UID, 100)
	h.alive[100] = true // systemd-run, still uid 0
	h.now = h.now.Add(30 * time.Second)
	chUIDs.reconcile()
	if _, err := os.Stat(rec); err != nil {
		t.Fatal("a launcher that has not become CH yet lost its uid")
	}
	chUIDs.launchFailed(id.UID)
	chUIDs.reconcile()
	if _, err := os.Stat(rec); !os.IsNotExist(err) {
		t.Fatal("a failed launch's uid was not released")
	}
}

// ── agent restart ────────────────────────────────────────────────────────────

// Records survive a restart; a CH the records do not name is re-derived from
// /proc (an in-range cloud-hypervisor serving a jail) and never handed out.
func TestCHPerVMReconstructedAfterAgentRestart(t *testing.T) {
	h := newPerVMHarness(t)
	h.jail("sbx_a")
	h.jail("sbx_b")
	a, _ := chPerVMPrepareLaunch("sbx_a", bootArgs("sbx_a"))
	chUIDs.bindPID(a.UID, 100)
	b, _ := chPerVMPrepareLaunch("sbx_b", bootArgs("sbx_b"))
	chUIDs.bindPID(b.UID, 200)
	h.procs[a.UID] = []chUIDProc{{PID: 100, CH: true, Sandbox: "sbx_a"}}
	h.procs[b.UID] = []chUIDProc{{PID: 200, CH: true, Sandbox: "sbx_b"}}
	// Lose b's record (as if bindPID never persisted it), then restart.
	if err := os.Remove(filepath.Join(chPerVMStateDir, strconv.Itoa(b.UID)+".json")); err != nil {
		t.Fatal(err)
	}
	chUIDs = newCHUIDAllocator()
	h.now = h.now.Add(time.Hour)
	held := map[int]bool{}
	for i := 0; i < 50; i++ {
		sbx := fmt.Sprintf("sbx_n%02d", i)
		h.jail(sbx)
		id, err := chPerVMPrepareLaunch(sbx, bootArgs(sbx))
		if err != nil {
			t.Fatal(err)
		}
		held[id.UID] = true
	}
	if held[a.UID] || held[b.UID] {
		t.Fatalf("a restarted agent handed out a live CH's uid (a=%d b=%d)", a.UID, b.UID)
	}
	chUIDs.reconcile()
	for _, uid := range []int{a.UID, b.UID} {
		bs, err := os.ReadFile(filepath.Join(chPerVMStateDir, strconv.Itoa(uid)+".json"))
		if err != nil || !strings.Contains(string(bs), `"sandbox":"sbx_`) {
			t.Fatalf("uid %d not held after restart: %s %v", uid, bs, err)
		}
	}
	if len(h.killed) != 0 {
		t.Fatalf("a restart killed live CHs: %v", h.killed)
	}
	// A process in the range that is not a hypervisor and that no record names
	// is killed, then its uid released.
	rogue := chPerVMUIDBase + 9000
	h.procs[rogue] = []chUIDProc{{PID: 777}}
	chUIDs.reconcile()
	if !reflect.DeepEqual(h.killed, []int{777}) {
		t.Fatalf("rogue in-range process: killed %v", h.killed)
	}
	delete(h.procs, rogue)
	chUIDs.reconcile()
	if _, err := os.Stat(filepath.Join(chPerVMStateDir, strconv.Itoa(rogue)+".json")); !os.IsNotExist(err) {
		t.Fatal("rogue uid not released once dead")
	}
}

// The first start of a boot hands back every in-range owner and ACL entry the
// last boot left, except a uid live now; a later restart does not scrub again.
func TestCHPerVMBootScrub(t *testing.T) {
	h := newPerVMHarness(t)
	ja := h.jail("sbx_dead")
	jb := h.jail("sbx_live")
	src := h.template("tpl")
	dead, live := chPerVMUIDBase+10, chPerVMUIDBase+11
	for _, p := range h.tree(ja) {
		h.owners[p] = [2]int{dead, dead}
	}
	for _, p := range h.tree(jb) {
		h.owners[p] = [2]int{live, live}
	}
	h.owners[filepath.Join(jb, "rootfs.ext4")] = [2]int{1000, dead} // a foreign owner keeps its uid
	mr := filepath.Join(src, "memory-ranges")
	h.acls[mr] = aclFromMode(0o644).withUser(uint32(dead), aclPermR).withUser(uint32(live), aclPermR)
	h.procs[live] = []chUIDProc{{PID: 9, CH: true, Sandbox: "sbx_live"}}

	chUIDStartup()
	for _, p := range h.tree(ja) {
		if o := h.owner(p); o != [2]int{0, 0} {
			t.Fatalf("boot scrub left %s with %v", p, o)
		}
	}
	if o := h.owner(filepath.Join(jb, "stop-snap")); o != [2]int{live, live} {
		t.Fatalf("boot scrub took a live uid's jail: %v", o)
	}
	if o := h.owner(filepath.Join(jb, "rootfs.ext4")); o != [2]int{1000, 0} {
		t.Fatalf("foreign owner + dead group: want 1000:0, got %v", o)
	}
	if _, ok := h.acls[mr].userPerm(uint32(dead)); ok {
		t.Fatal("boot scrub kept a dead uid's ACL entry")
	}
	if h.acls[mr].effectiveUserPerm(uint32(live)) != aclPermR {
		t.Fatal("boot scrub removed a live uid's ACL entry")
	}
	if _, err := os.Stat(filepath.Join(chPerVMStateDir, "boot-scrubbed")); err != nil {
		t.Fatal("no boot marker")
	}
	// The live CH was adopted, so it can never be handed out.
	if _, err := os.Stat(filepath.Join(chPerVMStateDir, strconv.Itoa(live)+".json")); err != nil {
		t.Fatal("a live in-range CH found at boot was not recorded")
	}
	// An agent restart in the same boot does not scrub again.
	h.owners[filepath.Join(ja, "rootfs.ext4")] = [2]int{dead, dead}
	chUIDs = newCHUIDAllocator()
	chUIDStartup()
	if o := h.owner(filepath.Join(ja, "rootfs.ext4")); o != [2]int{dead, dead} {
		t.Fatalf("a restart re-ran the boot scrub: %v", o)
	}
	// A boot after the flag was turned off still scrubs (the marker says it was on).
	if _, err := os.Stat(chPerVMUsedMarker); err != nil {
		t.Fatal("the flag-was-on marker was not written")
	}
	_ = os.Remove(filepath.Join(chPerVMStateDir, "boot-scrubbed"))
	t.Setenv(chUIDPerVMEnv, "")
	chUIDs = newCHUIDAllocator()
	chUIDStartup()
	if o := h.owner(filepath.Join(ja, "rootfs.ext4")); o != [2]int{0, 0} {
		t.Fatalf("a boot with the flag off did not scrub what the flag left: %v", o)
	}
}

// A template's per-org images (restore_mmap.go) lose a dead uid's ACL entry at boot like its memory-ranges.
func TestCHPerVMBootScrubCoversPerOrgImages(t *testing.T) {
	h := newPerVMHarness(t)
	src := h.template("tpl")
	img := filepath.Join(src, orgImagePrefix+"org_A")
	if err := os.WriteFile(img, []byte("image"), 0o600); err != nil {
		t.Fatal(err)
	}
	dead, live := chPerVMUIDBase+20, chPerVMUIDBase+21
	h.acls[img] = aclFromMode(0o600).withUser(uint32(dead), aclPermR).withUser(uint32(live), aclPermR)
	h.procs[live] = []chUIDProc{{PID: 19, CH: true, Sandbox: "sbx_live"}}
	h.jail("sbx_live")
	chUIDStartup()
	if _, ok := h.acls[img].userPerm(uint32(dead)); ok {
		t.Fatal("boot scrub kept a dead uid's ACL entry on a per-org image")
	}
	if h.acls[img].effectiveUserPerm(uint32(live)) != aclPermR {
		t.Fatal("boot scrub removed a live uid's ACL entry from a per-org image")
	}
}

// A jail arriving from another host (or leaving for one) carries uid numbers
// that may be a live VM's here: in-range owners no live VM holds go to root.
func TestCHUIDNormalizeTree(t *testing.T) {
	h := newPerVMHarness(t)
	j := h.jail("sbx_in")
	h.jail("sbx_live")
	live, _ := chPerVMPrepareLaunch("sbx_live", bootArgs("sbx_live"))
	foreign := chPerVMUIDBase + 31337
	h.owners[filepath.Join(j, "rootfs.ext4")] = [2]int{foreign, foreign}
	h.owners[filepath.Join(j, "stop-snap")] = [2]int{live.UID, live.UID}
	h.owners[filepath.Join(j, "vol")] = [2]int{997, 987} // the shared platinum-vmm user: untouched
	chUIDNormalizeTree(j)
	if h.owner(filepath.Join(j, "rootfs.ext4")) != [2]int{0, 0} {
		t.Fatal("a foreign in-range owner survived the arrival")
	}
	if h.owner(filepath.Join(j, "stop-snap")) != [2]int{live.UID, live.UID} {
		t.Fatal("normalize must leave a uid a live VM holds alone")
	}
	if h.owner(filepath.Join(j, "vol")) != [2]int{997, 987} {
		t.Fatal("normalize touched an out-of-range owner")
	}
	// Flag never used here: every in-range owner is foreign.
	t.Setenv(chUIDPerVMEnv, "")
	_ = os.Remove(chPerVMUsedMarker)
	h.owners[filepath.Join(j, "stop-snap")] = [2]int{foreign, foreign}
	chUIDNormalizeTree(j)
	if h.owner(filepath.Join(j, "stop-snap")) != [2]int{0, 0} {
		t.Fatal("flag off: an arriving in-range owner must go to root")
	}
}

// ── rollback and the mixed fleet ─────────────────────────────────────────────

// The flag goes off with per-VM VMs running: new launches use the shared user,
// running ones keep their uid, the agent hands their snapshot dirs to that uid
// (from /proc), and they are still released when they exit.
func TestCHPerVMRollbackKeepsRunningVMsWorking(t *testing.T) {
	h := newPerVMHarness(t)
	j := h.jail("sbx_a")
	id, _ := chPerVMPrepareLaunch("sbx_a", bootArgs("sbx_a"))
	chUIDs.bindPID(id.UID, 100)
	h.procs[id.UID] = []chUIDProc{{PID: 100, CH: true, Sandbox: "sbx_a"}}

	t.Setenv(chUIDPerVMEnv, "")
	pinCHUID(t) // PT_CH_UID=platinum-vmm (421), as on prod
	if got := chPrivDropPrefix(); !reflect.DeepEqual(got, wantUIDDrop) {
		t.Fatalf("after rollback a new launch must use the shared user:\n got %q\nwant %q", got, wantUIDDrop)
	}
	// The stop of the still-running per-VM VM.
	calls := pinRunningCH(t, filepath.Join(j, "api.sock"), 100, id.UID, id.UID)
	chownForRunningCH(filepath.Join(j, "api.sock"), filepath.Join(j, "stop-snap"))
	if want := [][3]any{{filepath.Join(j, "stop-snap"), id.UID, id.UID}}; !reflect.DeepEqual(*calls, want) {
		t.Fatalf("stop-snap of a running per-VM CH after rollback: %v, want %v", *calls, want)
	}
	// An out-of-jail dest (template capture) is recorded under that uid.
	tpl := filepath.Join(dataRoot, "snapshot-templates", "cap")
	_ = os.MkdirAll(tpl, 0o755)
	chownForRunningCH(filepath.Join(j, "api.sock"), tpl)
	b, _ := os.ReadFile(filepath.Join(chPerVMStateDir, strconv.Itoa(id.UID)+".json"))
	if !strings.Contains(string(b), tpl) {
		t.Fatalf("out-of-jail grant not recorded: %s", b)
	}
	// It exits; the reconcile still runs with the flag off and releases it.
	chLchown = func(p string, u, g int) error { h.owners[p] = [2]int{u, g}; return nil }
	delete(h.procs, id.UID)
	h.now = h.now.Add(time.Hour)
	h.owners[tpl] = [2]int{id.UID, id.UID}
	chUIDs.reconcile()
	if h.owners[tpl] != [2]int{0, 0} {
		t.Fatalf("template dest not handed back on release: %v", h.owners[tpl])
	}
	if _, err := os.Stat(filepath.Join(chPerVMStateDir, strconv.Itoa(id.UID)+".json")); !os.IsNotExist(err) {
		t.Fatal("not released after rollback")
	}
}

// With the flag on, nothing is handed to a "configured user" before a launch:
// the launch's own uid does not exist yet.
func TestCHPerVMNoConfiguredUserBeforeLaunch(t *testing.T) {
	newPerVMHarness(t)
	pinCHUID(t)
	t.Setenv(chUIDPerVMEnv, "1")
	calls := pinRunningCH(t, "/j/api.sock", 0, 0, 0)
	chownForRunningCH("/j/api.sock", "/j/vsock.sock_18049")
	chownForCH("/j/x")
	chownTreeForCH(t.TempDir())
	if len(*calls) != 0 {
		t.Fatalf("per-VM on, no CH running: want no lchown, got %v", *calls)
	}
	if _, _, ok := chOwnerForRunningCH("/j/api.sock"); ok {
		t.Fatal("per-VM on, no CH running: no owner")
	}
}

// A launch with GPUs gets a uid of its own too, and that uid gets the VFIO nodes of
// the devices it was assigned: recorded, and gone with the uid.
func TestCHPerVMLaunchWithGPUs(t *testing.T) {
	h := newPerVMHarness(t)
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	g.device(gpuB, "0x030200", "2", "vfio-pci", "flr")
	startGPUs()
	waitGPU(t, "both free", func() bool { return gpuStateOf(gpuA) == "free" && gpuStateOf(gpuB) == "free" })
	h.jail("sbx_gpu")
	_, got, err := claimGPUs("sbx_gpu", 1)
	if err != nil {
		t.Fatal(err)
	}
	id, err := chPerVMPrepareLaunch("sbx_gpu", append(bootArgs("sbx_gpu"), gpuDeviceArgs(got)...))
	if err != nil {
		t.Fatal(err)
	}
	if !g.canOpen("vfio", id.UID) || !g.canOpen("1", id.UID) || g.canOpen("2", id.UID) {
		t.Fatalf("uid %d: want the container and group 1 only", id.UID)
	}
	h.now = h.now.Add(chUIDLaunchGrace)
	chUIDs.reconcile() // nothing runs as it: released
	if g.canOpen("vfio", id.UID) || g.canOpen("1", id.UID) {
		t.Fatal("a released uid still opens VFIO nodes")
	}
}

func pinRunningCHForPerVM(t *testing.T, apiSock string, pid, uid int) {
	t.Helper()
	prevPid, prevID := runningCHPid, chProcIdentity
	runningCHPid = func(s string) int {
		if s == apiSock {
			return pid
		}
		return 0
	}
	chProcIdentity = func(p int) (int, int, bool) {
		if p == pid {
			return uid, uid, true
		}
		return 0, 0, false
	}
	t.Cleanup(func() { runningCHPid, chProcIdentity = prevPid, prevID })
}

// ── /proc ────────────────────────────────────────────────────────────────────

func TestParseProcStatusUIDs(t *testing.T) {
	st := "Name:\tcloud-hyperviso\nState:\tS (sleeping)\nUid:\t1610612740\t1610612740\t1610612740\t1610612740\nGid:\t1\t1\t1\t1\n"
	uids, state, ok := parseProcStatusUIDs(st)
	if !ok || state != 'S' || !reflect.DeepEqual(uids, []int{1610612740, 1610612740, 1610612740, 1610612740}) {
		t.Fatalf("got %v %c %v", uids, state, ok)
	}
	if _, _, ok := parseProcStatusUIDs("Name:\tx\nUid:\t0\t0\t0\n"); ok {
		t.Fatal("a short Uid line must not parse")
	}
}

func TestCHUIDProcScanAt(t *testing.T) {
	h := newPerVMHarness(t)
	_ = h
	proc := t.TempDir()
	mk := func(pid int, comm, state string, uids [4]int, cmdline ...string) {
		d := filepath.Join(proc, strconv.Itoa(pid))
		_ = os.MkdirAll(d, 0o755)
		_ = os.WriteFile(filepath.Join(d, "comm"), []byte(comm+"\n"), 0o644)
		_ = os.WriteFile(filepath.Join(d, "status"), []byte(fmt.Sprintf("Name:\t%s\nState:\t%s\nUid:\t%d\t%d\t%d\t%d\n", comm, state, uids[0], uids[1], uids[2], uids[3])), 0o644)
		_ = os.WriteFile(filepath.Join(d, "cmdline"), []byte(strings.Join(cmdline, "\x00")+"\x00"), 0o644)
	}
	n := chPerVMUIDBase + 5
	sock := filepath.Join(dataRoot, "vms", "sbx_a", "api.sock")
	mk(10, "cloud-hyperviso", "S (sleeping)", [4]int{n, n, n, n}, "/var/lib/platinum/ch-privdrop/cloud-hypervisor", "--api-socket", sock)
	mk(11, "sh", "R (running)", [4]int{n, n, n, n}, "sh")
	mk(12, "bash", "S (sleeping)", [4]int{0, 0, 0, 0}, "bash")
	mk(13, "cloud-hyperviso", "Z (zombie)", [4]int{n + 1, n + 1, n + 1, n + 1}, "")
	mk(14, "evil", "S (sleeping)", [4]int{1000, n + 2, 1000, 1000}, "evil")
	mk(15, "cloud-hyperviso", "D (disk sleep)", [4]int{n + 3, n + 3, n + 3, n + 3}, "")
	got, ok := chUIDProcScanAt(proc, func(pid string) ([]byte, error) {
		if pid == "15" {
			return nil, errProcWedged
		}
		return os.ReadFile(filepath.Join(proc, pid, "cmdline"))
	})
	if !ok {
		t.Fatal("scan failed")
	}
	for _, ps := range got {
		sort.Slice(ps, func(i, j int) bool { return ps[i].PID < ps[j].PID })
	}
	want := map[int][]chUIDProc{
		n:     {{PID: 10, CH: true, Sandbox: "sbx_a"}, {PID: 11}},
		n + 2: {{PID: 14}},
		n + 3: {{PID: 15, Unread: true}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("scan:\n got %+v\nwant %+v", got, want)
	}
}

// ── readiness ────────────────────────────────────────────────────────────────

func TestCHPerVMRangeFree(t *testing.T) {
	dir := t.TempDir()
	prev := [4]string{chPerVMPasswd, chPerVMGroup, chPerVMSubuid, chPerVMSubgid}
	chPerVMPasswd, chPerVMGroup = filepath.Join(dir, "passwd"), filepath.Join(dir, "group")
	chPerVMSubuid, chPerVMSubgid = filepath.Join(dir, "subuid"), filepath.Join(dir, "subgid")
	t.Cleanup(func() { chPerVMPasswd, chPerVMGroup, chPerVMSubuid, chPerVMSubgid = prev[0], prev[1], prev[2], prev[3] })
	w := func(p, s string) { _ = os.WriteFile(p, []byte(s), 0o644) }
	w(chPerVMPasswd, "root:x:0:0:root:/root:/bin/bash\nplatinum-vmm:x:997:987::/nonexistent:/usr/sbin/nologin\n")
	w(chPerVMGroup, "kvm:x:993:\nplatinum:x:988:platinum-vmm\n")
	w(chPerVMSubuid, "ubuntu:100000:65536\nroot:2147483647:4194304\npt-builder:1073741824:268435456\n"+chPerVMSubidLine+"\n")
	w(chPerVMSubgid, "ubuntu:100000:65536\n"+chPerVMSubidLine+"\n")
	if err := chPerVMRangeFree(); err != nil {
		t.Fatalf("the fleet's real files must pass: %v", err)
	}
	for _, c := range []struct{ file, body, want string }{
		{chPerVMPasswd, "x:x:1610612800:1:::\n", "passwd"},
		{chPerVMPasswd, "x:x:5:1610612800:::\n", "passwd"},
		{chPerVMGroup, "g:x:1610678271:\n", "group"},
		{chPerVMSubuid, "other:1610600000:20000\n", "overlaps"},
		{chPerVMSubgid, "other:1610678000:5000\n", "overlaps"},
	} {
		orig, _ := os.ReadFile(c.file)
		w(c.file, string(orig)+c.body)
		if err := chPerVMRangeFree(); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("%s + %q: want a %q refusal, got %v", c.file, c.body, c.want, err)
		}
		w(c.file, string(orig))
	}
}

func TestCHCanTraverse(t *testing.T) {
	base := t.TempDir()
	for p := base; p != "/" && p != os.TempDir(); p = filepath.Dir(p) {
		_ = os.Chmod(p, 0o755) // t.TempDir's parent is 0700
	}
	open := filepath.Join(base, "open", "vms")
	_ = os.MkdirAll(open, 0o755)
	shut := filepath.Join(base, "shut", "vms")
	_ = os.MkdirAll(shut, 0o755)
	// Chmod, not MkdirAll's mode: a 077 umask would shut every one of them.
	for _, p := range []string{filepath.Join(base, "open"), open, shut} {
		_ = os.Chmod(p, 0o755)
	}
	_ = os.Chmod(filepath.Join(base, "shut"), 0o750)
	id := &chVMIdentity{UID: chPerVMProbeUID, GID: chPerVMProbeUID, Groups: []int{4242424}}
	if blocked, ok := chCanTraverse(open, id); !ok {
		t.Fatalf("0755 chain blocked at %s", blocked)
	}
	if blocked, ok := chCanTraverse(shut, id); ok || blocked != filepath.Join(base, "shut") {
		t.Fatalf("0750 dir of another group: want blocked at %s, got %q %v", filepath.Join(base, "shut"), blocked, ok)
	}
	// Group membership opens it (the platinum group on /var/platinum).
	id.Groups = []int{os.Getegid()}
	if blocked, ok := chCanTraverse(shut, id); !ok {
		t.Fatalf("group member blocked at %s", blocked)
	}
}

// ── the startCH wiring ──────────────────────────────────────────────────────

// Every production launch reaches launchCH through startCH, which is where a
// per-VM uid is allocated; nothing else may build a launch.
func TestOnlyStartCHBuildsLaunches(t *testing.T) {
	ents, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	call := regexp.MustCompile(`\blaunchCH(As)?\(`)
	got := map[string]int{}
	for _, e := range ents {
		n := e.Name()
		if !strings.HasSuffix(n, ".go") || strings.HasSuffix(n, "_test.go") {
			continue
		}
		for _, line := range strings.Split(readSrc(t, n), "\n") {
			code, _, _ := strings.Cut(line, "//")
			if strings.HasPrefix(strings.TrimSpace(code), "func ") {
				continue
			}
			for _, m := range call.FindAllString(code, -1) {
				got[n+" "+m]++
			}
		}
	}
	// startCH builds every launch; launchCH is only the thin wrapper tests use.
	want := map[string]int{"chlaunch.go launchCHAs(": 1, "cgroup.go launchCHAs(": 1}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("launch builders called from %v, want only %v", got, want)
	}
	if src := readSrc(t, "chlaunch.go"); !strings.Contains(src, "chPerVMPrepareLaunch(sandboxID, args)") || !strings.Contains(src, "chUIDs.bindPID(id.UID, cmd.Process.Pid)") || !strings.Contains(src, "chUIDs.launchFailed(id.UID)") {
		t.Fatal("startCH must allocate, bind and fail the per-VM uid")
	}
}
