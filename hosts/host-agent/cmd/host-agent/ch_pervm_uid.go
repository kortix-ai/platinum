package main

// Opt-in: every Cloud Hypervisor runs as its OWN unprivileged uid.
// PT_CH_UID_PER_VM=1 in /etc/platinum/host.env, read at every launch, layered on
// PT_CH_PRIVDROP / PT_CH_UID (ch_privdrop.go, ch_uid.go). Unset is byte-for-byte
// today: the shared PT_CH_UID user, uid 0 under privdrop, or plain root.
//
// PT_CH_UID took CH off uid 0, but every VM on the host shares that one uid, and
// it owns every jail. A guest that escapes its VMM can open any other sandbox's
// rootfs, stop-snap memory image or volume node by path. With this flag each
// launch gets a uid nobody else holds, every jail is 0700 and owned by its own
// VM's uid, and plain DAC keeps one escaped VMM out of every other jail.
//
// THE IDENTITY. uid N from [chPerVMUIDBase, +chPerVMUIDCount): 1610612736
// (0x60000000) up, 65536 ids. It overlaps no system uid, the ubuntu user's
// subordinate ids (100000:65536), pt-builder's (1073741824:268435456) or the
// build user namespaces' (2147483647:4194304); the installer reserves it as
// root:1610612736:65536 in /etc/subuid and /etc/subgid (ensure-ch-uid-range.sh)
// and readiness refuses a host where anything else claims part of it. The
// primary gid is N as well: a group no file but this VM's own carries. The ids
// have no /etc/passwd entry, so `setpriv --init-groups` cannot work; the
// supplementary groups are passed explicitly: kvm (/dev/kvm is root:kvm 0660)
// and platinum (to traverse /var/platinum, platinum:platinum 0750). The last id
// of the range is the readiness probe's and never a VM's.
//
// ALLOCATION. startCH allocates the uid once per launch (a scope relaunch reuses
// it), before anything is chowned, and binds it to CH's pid once started. A
// record per uid, /run/pt-ch-uid/<uid>.json, names the sandbox, the pid and every
// path the uid was given; /run survives an agent restart, so a restarted agent
// knows which uid each running CH holds, and it re-derives any it does not know
// from /proc (a cloud-hypervisor with an in-range uid serving a jail). Two live
// VMs never share a uid: a uid is reused only after its record is released, and
// a record is released only when no process at all runs with that uid (an
// escaped guest's leftover process is SIGKILLed first) and everything it owned
// has been handed back to root. Allocation walks a cursor round the range, so a
// released uid is the last to be handed out again.
//
// WHAT A UID IS GIVEN, recorded before it is applied:
//   - its jail, dataRoot/vms/<id>: chmod 0700, the whole tree lchowned to N:N
//     before every launch (so a jail that arrived from another host or from S3
//     with foreign uid numbers is corrected before CH opens it);
//   - its out-of-jail disk inputs: the scratch file (owned by N) and a per-uid
//     traverse entry on the 0700 scratch dir;
//   - a restore's SOURCE (a template or a snapshot several VMs may restore from
//     at once): never chowned to a VM. It is locked to its owner (dir mode 0700,
//     through the ACL) and N gets its own POSIX ACL entries: x on the dir, r on
//     state.json and memory-ranges, the two files CH opens there through the
//     jail's snap/ symlinks. One VM's grant or revoke touches only its own
//     entry, so it can never take access away from another. CH opens
//     memory-ranges ONCE (MemoryManager::restore_by_uffd / fill_saved_regions in
//     the kortix-ai/cloud-hypervisor fork, ae713bde) and the uffd-handler thread
//     keeps that File for as long as it serves faults, so nothing that happens
//     to the path after the open can break a running restore either way;
//   - the VFIO nodes of the GPUs it was assigned: an ACL entry each (grantGPUs);
//   - a snapshot DESTINATION a running CH writes into (stop-snap, template
//     capture): owned by that CH's own uid, read from /proc (chOwnerForRunningCH);
//     an out-of-jail one is recorded as N's.
// On release every recorded tree and path goes back to root:root (only entries
// still owned by N: a newer launch of the same sandbox under another uid is left
// alone) and every ACL entry for N is removed. A uid is never handed out while
// anything on disk still belongs to it.
//
// AFTER A REBOOT /run is empty but the disk may still hold files owned by uids
// whose VMs died with the host. The first agent start of each boot, on a host
// where the flag is or ever was on, hands every in-range owner and ACL entry in
// the jail, snapshot, template and scratch trees back to root before the first
// allocation.
//
// ROLLBACK. Unset the flag and the next launch runs as the shared PT_CH_UID user
// (or uid 0) again. VMs launched with their own uid keep it: stop, snapshot and
// resume find the running CH's identity in /proc (chOwnerForRunningCH), and their
// records are still released when they exit. Every mode change here is one that
// every other identity also works under: a 0700 jail is owned by whoever its CH
// runs as (root, platinum-vmm, or N), and a locked source is either owned by the
// shared user (chownTreeForCH) or readable through the ACL.

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const chUIDPerVMEnv = "PT_CH_UID_PER_VM"

const (
	chPerVMUIDBase  = 1610612736 // 0x60000000
	chPerVMUIDCount = 65536
	// chPerVMProbeUID runs only the readiness self-test's `cloud-hypervisor
	// --version`; no VM is ever given it.
	chPerVMProbeUID = chPerVMUIDBase + chPerVMUIDCount - 1
	chPerVMSlots    = chPerVMUIDCount - 1
	// chPerVMSubidLine is the reservation the installer writes to /etc/subuid
	// and /etc/subgid (infra/scripts/ensure-ch-uid-range.sh).
	chPerVMSubidLine = "root:1610612736:65536"
)

func chPerVMEnabled() bool { return strings.TrimSpace(os.Getenv(chUIDPerVMEnv)) == "1" }

func chPerVMInRange(id int) bool { return id >= chPerVMUIDBase && id < chPerVMUIDBase+chPerVMUIDCount }

var (
	// chPerVMStateDir holds one record per allocated uid. tmpfs: it survives an
	// agent restart, not a reboot (the boot scrub covers that).
	chPerVMStateDir = "/run/pt-ch-uid"
	// chPerVMUsedMarker says the flag was on at least once on this host, so a
	// boot after it was turned off still scrubs what the last boot left.
	chPerVMUsedMarker = "/var/lib/platinum/ch-uid-per-vm.used"
	// chUIDLaunchGrace: a record whose CH has not been seen yet (the launcher is
	// still systemd-run or setpriv) is kept this long before it counts as dead.
	chUIDLaunchGrace    = 2 * time.Minute
	chUIDReconcileEvery = 10 * time.Second
	chUIDNow            = time.Now
	// chUIDKill is SIGKILL; a var so tests see who would be killed.
	chUIDKill = func(pid int) { _ = syscall.Kill(pid, syscall.SIGKILL) }
	// chUIDPidAlive: the pid exists and is not a zombie.
	chUIDPidAlive = func(pid int) bool {
		st, _, ok := procStatusOf(strconv.Itoa(pid))
		return ok && st != 'Z' && st != 'X' && st != 'x'
	}
)

// chVMIdentity is who one launch runs CH as.
type chVMIdentity struct {
	UID, GID int
	Groups   []int
}

// chPerVMGroups is the numeric gids of kvm and platinum that exist on this
// host, in that order; a var so tests pin them.
var chPerVMGroups = func() []int {
	var out []int
	for _, name := range []string{"kvm", "platinum"} {
		if g, err := user.LookupGroup(name); err == nil {
			if n, err := strconv.Atoi(g.Gid); err == nil {
				out = append(out, n)
			}
		}
	}
	return out
}

func chPerVMIdentityFor(uid int) *chVMIdentity {
	return &chVMIdentity{UID: uid, GID: uid, Groups: chPerVMGroups()}
}

// setprivArgs are the identity flags of the setpriv in front of CH.
func (id *chVMIdentity) setprivArgs() []string {
	out := []string{fmt.Sprintf("--reuid=%d", id.UID), fmt.Sprintf("--regid=%d", id.GID)}
	if len(id.Groups) == 0 {
		return append(out, "--clear-groups")
	}
	gs := make([]string, len(id.Groups))
	for i, g := range id.Groups {
		gs[i] = strconv.Itoa(g)
	}
	return append(out, "--groups="+strings.Join(gs, ","))
}

// chUIDRecord is what one allocated uid holds.
type chUIDRecord struct {
	UID     int       `json:"uid"`
	Sandbox string    `json:"sandbox,omitempty"`
	PID     int       `json:"pid,omitempty"`
	Since   time.Time `json:"since"`
	Trees   []string  `json:"trees,omitempty"` // dirs: every entry owned by uid → root on release
	Paths   []string  `json:"paths,omitempty"` // single paths, same
	ACLs    []string  `json:"acls,omitempty"`  // paths carrying a named ACL entry for uid
}

func (r *chUIDRecord) add(list *[]string, p string) bool {
	for _, q := range *list {
		if q == p {
			return false
		}
	}
	*list = append(*list, p)
	return true
}

type chUIDAllocator struct {
	mu       sync.Mutex
	inited   bool
	initErr  error
	recs     map[int]*chUIDRecord
	cursor   int
	kick     chan struct{}
	loopOnce sync.Once
}

var chUIDs = newCHUIDAllocator()

func newCHUIDAllocator() *chUIDAllocator {
	return &chUIDAllocator{kick: make(chan struct{}, 1)}
}

func chPerVMWasUsed() bool {
	_, err := os.Stat(chPerVMUsedMarker)
	return err == nil
}

func (a *chUIDAllocator) recPath(uid int) string {
	return filepath.Join(chPerVMStateDir, strconv.Itoa(uid)+".json")
}

func (a *chUIDAllocator) persistLocked(r *chUIDRecord) error {
	b, err := json.Marshal(r)
	if err != nil {
		return err
	}
	tmp := a.recPath(r.UID) + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, a.recPath(r.UID))
}

// ensureInitLocked loads the records, adopts in-range CHs nobody recorded, and
// on the first start of a boot scrubs what the last boot left on disk. Runs
// once per agent process; the error sticks (readiness reports it).
func (a *chUIDAllocator) ensureInitLocked() error {
	if a.inited {
		return a.initErr
	}
	a.inited = true
	a.recs = map[int]*chUIDRecord{}
	if err := os.MkdirAll(chPerVMStateDir, 0o700); err != nil {
		a.initErr = fmt.Errorf("per-VM CH uid state dir: %w", err)
		return a.initErr
	}
	_ = os.Chmod(chPerVMStateDir, 0o700)
	ents, err := os.ReadDir(chPerVMStateDir)
	if err != nil {
		a.initErr = fmt.Errorf("per-VM CH uid state dir: %w", err)
		return a.initErr
	}
	for _, e := range ents {
		name := e.Name()
		if !strings.HasSuffix(name, ".json") {
			continue
		}
		b, err := os.ReadFile(filepath.Join(chPerVMStateDir, name))
		if err != nil {
			continue
		}
		var r chUIDRecord
		if json.Unmarshal(b, &r) != nil || !chPerVMInRange(r.UID) || name != strconv.Itoa(r.UID)+".json" {
			log.Printf("[ch-uid] ignoring malformed record %s", name)
			continue
		}
		a.recs[r.UID] = &r
	}
	if b, err := os.ReadFile(filepath.Join(chPerVMStateDir, "cursor")); err == nil {
		if n, err := strconv.Atoi(strings.TrimSpace(string(b))); err == nil && n >= 0 && n < chPerVMSlots {
			a.cursor = n
		}
	}
	scan, scanned := chUIDProcScan()
	if scanned {
		a.adoptUnrecordedLocked(scan)
	}
	marker := filepath.Join(chPerVMStateDir, "boot-scrubbed")
	if _, err := os.Stat(marker); err != nil {
		if !scanned {
			a.initErr = errors.New("per-VM CH uid: cannot read /proc to tell which uids are live; not scrubbing")
			return a.initErr
		}
		live := map[int]bool{}
		for uid := range a.recs {
			live[uid] = true
		}
		for uid := range scan {
			live[uid] = true
		}
		n := chUIDBootScrub(live)
		log.Printf("[ch-uid] boot scrub: %d path(s) handed back to root from per-VM uids this boot does not run", n)
		if err := os.WriteFile(marker, nil, 0o600); err != nil {
			a.initErr = fmt.Errorf("per-VM CH uid boot marker: %w", err)
			return a.initErr
		}
	}
	if chPerVMEnabled() {
		if err := os.WriteFile(chPerVMUsedMarker, nil, 0o600); err != nil {
			log.Printf("[ch-uid] WARNING could not write %s (a boot with the flag off would not scrub): %v", chPerVMUsedMarker, err)
		}
		chPerVMHardenDataDirs()
	}
	log.Printf("[ch-uid] per-VM CH uids: %d record(s) loaded, cursor %d", len(a.recs), a.cursor)
	return nil
}

// adoptUnrecordedLocked records every in-range uid /proc shows that no record
// names, so allocation can never hand it out again: a cloud-hypervisor serving a
// jail becomes that sandbox's record; anything else is recorded with no sandbox
// and dies on the next reconcile (a VMM escape's leftover, or a record lost).
func (a *chUIDAllocator) adoptUnrecordedLocked(scan map[int][]chUIDProc) {
	now := chUIDNow()
	for uid, procs := range scan {
		if uid == chPerVMProbeUID || a.recs[uid] != nil {
			continue
		}
		r := &chUIDRecord{UID: uid, Since: now.Add(-chUIDLaunchGrace)}
		for _, p := range procs {
			if p.CH && p.Sandbox != "" {
				r.Sandbox, r.PID = p.Sandbox, p.PID
				r.Trees = []string{jailDirFor(p.Sandbox)}
				break
			}
		}
		if err := a.persistLocked(r); err != nil {
			log.Printf("[ch-uid] could not record adopted uid %d: %v", uid, err)
		}
		a.recs[uid] = r
		log.Printf("[ch-uid] adopted uid %d from /proc (sandbox=%q pid=%d, %d process(es))", uid, r.Sandbox, r.PID, len(procs))
	}
}

// allocate gives a launch of sandboxID a uid no live record holds.
func (a *chUIDAllocator) allocate(sandboxID string) (*chVMIdentity, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if err := a.ensureInitLocked(); err != nil {
		return nil, err
	}
	for i := 0; i < chPerVMSlots; i++ {
		slot := (a.cursor + i) % chPerVMSlots
		uid := chPerVMUIDBase + slot
		if a.recs[uid] != nil {
			continue
		}
		r := &chUIDRecord{UID: uid, Sandbox: sandboxID, Since: chUIDNow(), Trees: []string{jailDirFor(sandboxID)}}
		if err := a.persistLocked(r); err != nil {
			return nil, fmt.Errorf("record per-VM CH uid %d: %w", uid, err)
		}
		a.recs[uid] = r
		a.cursor = (slot + 1) % chPerVMSlots
		_ = os.WriteFile(filepath.Join(chPerVMStateDir, "cursor"), []byte(strconv.Itoa(a.cursor)), 0o600)
		return chPerVMIdentityFor(uid), nil
	}
	return nil, fmt.Errorf("no free per-VM CH uid: all %d are held", chPerVMSlots)
}

// bindPID ties uid to the CH process that now runs as it.
func (a *chUIDAllocator) bindPID(uid, pid int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if r := a.recs[uid]; r != nil {
		r.PID = pid
		_ = a.persistLocked(r)
	}
}

// launchFailed marks uid's launch as over: the next reconcile kills anything
// still running as it and hands its paths back.
func (a *chUIDAllocator) launchFailed(uid int) {
	a.mu.Lock()
	if r := a.recs[uid]; r != nil {
		r.PID, r.Since = 0, time.Time{}
		_ = a.persistLocked(r)
	}
	a.mu.Unlock()
	a.kickReconcile()
}

func (a *chUIDAllocator) kickReconcile() {
	select {
	case a.kick <- struct{}{}:
	default:
	}
}

// chUIDKick asks for a reconcile soon: a CH just exited.
func chUIDKick() { chUIDs.kickReconcile() }

// chUIDJailReleased runs once a sandbox's CH is known dead (teardown, the exit
// watcher): its jail is root's again AT ONCE, not on the next reconcile. A
// stop→start cold boot runs e2fsprogs over the kept rootfs as uid 0 with no
// capabilities (guestfs_jail.go), which cannot write a file a per-VM uid still
// owns. The uid itself stays held until reconcile sees nothing running as it.
// A launch of the same sandbox in flight (a record with no pid yet, or a live
// one) is left alone, and only entries the dead uid owns are touched.
func chUIDJailReleased(sandboxID string) {
	a := chUIDs
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.inited || a.initErr != nil {
		return // this agent never ran a per-VM uid
	}
	jail := jailDirFor(sandboxID)
	now := chUIDNow()
	for _, r := range a.recs {
		if r.Sandbox != sandboxID {
			continue
		}
		if r.PID == 0 && now.Sub(r.Since) < chUIDLaunchGrace {
			continue
		}
		if r.PID > 0 && chUIDPidAlive(r.PID) {
			continue
		}
		uid := r.UID
		if n := chUIDScrubTree(jail, func(id int) bool { return id == uid }); n > 0 {
			log.Printf("[ch-uid] %s: CH (uid %d) is gone; %d jail path(s) are root's again", sandboxID, uid, n)
		}
	}
}

// chUIDLoopEnabled lets tests run chUIDStartup without leaving a reconcile
// goroutine behind them.
var chUIDLoopEnabled = true

// startLoop runs reconcile every chUIDReconcileEvery and on every kick.
func (a *chUIDAllocator) startLoop() {
	if !chUIDLoopEnabled {
		return
	}
	a.loopOnce.Do(func() {
		go func() {
			t := time.NewTicker(chUIDReconcileEvery)
			defer t.Stop()
			for {
				a.reconcile()
				select {
				case <-a.kick:
				case <-t.C:
				}
			}
		}()
	})
}

// reconcile releases every record whose CH is gone. A record whose uid still
// runs a process that is not its CH has those processes SIGKILLed and is
// released on a later pass, once nothing runs as the uid.
func (a *chUIDAllocator) reconcile() {
	scan, ok := chUIDProcScan()
	if !ok {
		return // an unreadable /proc proves nothing dead
	}
	var kill []int
	a.mu.Lock()
	if a.ensureInitLocked() != nil {
		a.mu.Unlock()
		return
	}
	a.adoptUnrecordedLocked(scan)
	now := chUIDNow()
	uids := make([]int, 0, len(a.recs))
	for uid := range a.recs {
		uids = append(uids, uid)
	}
	sort.Ints(uids)
	for _, uid := range uids {
		r := a.recs[uid]
		procs := scan[uid]
		if a.aliveLocked(r, procs, now) {
			continue
		}
		if len(procs) > 0 {
			for _, p := range procs {
				kill = append(kill, p.PID)
			}
			log.Printf("[ch-uid] uid %d (sandbox %q): its CH is gone but %d process(es) still run as it; SIGKILL, released next pass",
				uid, r.Sandbox, len(procs))
			continue
		}
		a.releaseLocked(r)
	}
	a.mu.Unlock()
	for _, p := range kill {
		chUIDKill(p)
	}
}

func (a *chUIDAllocator) aliveLocked(r *chUIDRecord, procs []chUIDProc, now time.Time) bool {
	if r.PID > 0 {
		for _, p := range procs {
			if p.PID == r.PID {
				return true
			}
		}
	}
	young := now.Sub(r.Since) < chUIDLaunchGrace
	if young && (r.PID == 0 || chUIDPidAlive(r.PID)) {
		return true // still launching: the launcher has not become CH yet
	}
	// Agent restarted between the launch and bindPID: the CH serving this
	// record's own jail is its CH.
	for _, p := range procs {
		if p.CH && r.Sandbox != "" && p.Sandbox == r.Sandbox {
			r.PID = p.PID
			_ = a.persistLocked(r)
			return true
		}
	}
	return false
}

// releaseLocked hands everything r's uid was given back to root and frees it.
func (a *chUIDAllocator) releaseLocked(r *chUIDRecord) {
	n := 0
	for _, t := range r.Trees {
		n += chUIDScrubTree(t, func(id int) bool { return id == r.UID })
	}
	for _, p := range r.Paths {
		n += chUIDScrubPath(p, func(id int) bool { return id == r.UID })
	}
	for _, p := range r.ACLs {
		if chUIDRevokeACL(p, func(id int) bool { return id == r.UID }) {
			n++
		}
	}
	if err := os.Remove(a.recPath(r.UID)); err != nil && !os.IsNotExist(err) {
		log.Printf("[ch-uid] uid %d released but its record stays: %v", r.UID, err)
		return // keep it held: a record that cannot go must not be reused
	}
	delete(a.recs, r.UID)
	log.Printf("[ch-uid] released uid %d (sandbox %q): %d path(s) handed back to root", r.UID, r.Sandbox, n)
}

// recordLocked adds p to one of r's lists and persists it, BEFORE the caller
// applies it: a crash in between leaves a recorded grant, never an unrecorded one.
func (a *chUIDAllocator) recordLocked(r *chUIDRecord, list *[]string, p string) error {
	if !r.add(list, p) {
		return nil
	}
	return a.persistLocked(r)
}

// ── what a launch is given ────────────────────────────────────────────────────

// chPerVMPrepareLaunch allocates sandboxID's uid and hands it everything the
// launch opens: the jail, the out-of-jail disks, the restore sources. Any error
// means nothing ran: the uid is marked failed and released.
func chPerVMPrepareLaunch(sandboxID string, chArgs []string) (*chVMIdentity, error) {
	id, err := chUIDs.allocate(sandboxID)
	if err != nil {
		return nil, err
	}
	if err := chUIDs.grantLaunch(sandboxID, id, chArgs); err != nil {
		chUIDs.launchFailed(id.UID)
		return nil, err
	}
	return id, nil
}

func (a *chUIDAllocator) grantLaunch(sandboxID string, id *chVMIdentity, chArgs []string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	r := a.recs[id.UID]
	if r == nil {
		return fmt.Errorf("per-VM CH uid %d has no record", id.UID)
	}
	jail := jailDirFor(sandboxID)
	if err := a.recordLocked(r, &r.Trees, jail); err != nil {
		return err
	}
	if fi, err := os.Lstat(jail); err == nil && fi.IsDir() {
		if err := os.Chmod(jail, 0o700); err != nil {
			return fmt.Errorf("jail %s: %w", jail, err)
		}
		_ = filepath.WalkDir(jail, func(p string, _ fs.DirEntry, err error) error {
			if err == nil {
				_ = chLchown(p, id.UID, id.GID)
			}
			return nil
		})
	}
	// Disks outside the jail that this VM writes: the scratch file.
	if sp := scratchPath(sandboxID); chArgsNamePath(chArgs, sp) {
		if err := a.recordLocked(r, &r.Paths, sp); err != nil {
			return err
		}
		if err := chLchown(sp, id.UID, id.GID); err != nil {
			return fmt.Errorf("scratch disk %s: %w", sp, err)
		}
		// scratch/ is 0700 root: a traverse entry for this uid only.
		dir := filepath.Dir(sp)
		if err := a.recordLocked(r, &r.ACLs, dir); err != nil {
			return err
		}
		if err := chACLGrant(dir, id.UID, aclPermX, false); err != nil {
			return fmt.Errorf("scratch dir %s: %w", dir, err)
		}
	}
	// What a --restore reads outside the jail: a shared source.
	for _, src := range chRestoreSources(jail, chArgs) {
		if err := a.grantSourceLocked(r, src.dir, src.files); err != nil {
			return fmt.Errorf("restore source %s: %w", src.dir, err)
		}
	}
	return grantGPUs(sandboxID, chArgs, id.UID, func(node string) error { return a.recordLocked(r, &r.ACLs, node) })
}

// grantSourceLocked gives r's uid read access to a restore source through its
// own ACL entries, never through ownership. The dir is locked to its owner
// (group and other bits cleared through the ACL, so the mask of every other
// VM's entry is kept), anything a released per-VM uid still owns there goes back
// to root, then x on the dir and r on each file CH opens.
func (a *chUIDAllocator) grantSourceLocked(r *chUIDRecord, dir string, files []string) error {
	for _, p := range append([]string{dir}, files...) {
		if err := a.recordLocked(r, &r.ACLs, p); err != nil {
			return err
		}
	}
	chUIDScrubTree(dir, func(id int) bool { return chPerVMInRange(id) && a.recs[id] == nil })
	if err := chACLGrant(dir, r.UID, aclPermX, true); err != nil {
		return err
	}
	for _, f := range files {
		if err := chACLGrant(f, r.UID, aclPermR, false); err != nil {
			return err
		}
	}
	return nil
}

// grantRunning hands path to the running CH whose fsuid is uid (a per-VM uid),
// recording it when it lies outside that CH's jail (a template capture's dest).
func (a *chUIDAllocator) grantRunning(uid int, apiSock, path string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.ensureInitLocked() != nil {
		return
	}
	r := a.recs[uid]
	if r == nil {
		// A live CH this agent has no record of: record it now so its release
		// covers this path too.
		sbx := sandboxOfAPISock(apiSock)
		r = &chUIDRecord{UID: uid, Sandbox: sbx, Since: chUIDNow().Add(-chUIDLaunchGrace)}
		if sbx != "" {
			r.Trees = []string{jailDirFor(sbx)}
		}
		if err := a.persistLocked(r); err != nil {
			log.Printf("[ch-uid] could not record running uid %d: %v", uid, err)
		}
		a.recs[uid] = r
	}
	jail := filepath.Dir(apiSock)
	if !pathWithin(path, jail) {
		if err := a.recordLocked(r, &r.Trees, path); err != nil {
			log.Printf("[ch-uid] not handing %s to uid %d: could not record it: %v", path, uid, err)
			return
		}
	}
	_ = chLchown(path, uid, uid)
}

// chACLRead / chACLWrite are aclRead / aclWrite (ch_acl_linux.go); vars so the
// tests can hold ACLs in memory where the test filesystem has none.
var (
	chACLRead  = aclRead
	chACLWrite = aclWrite
)

// chUIDOwner is the owner and group of p, not following a symlink; a var so
// tests can describe ownership that only root could create.
var chUIDOwner = func(p string) (uid, gid int, ok bool) {
	fi, err := os.Lstat(p)
	if err != nil {
		return 0, 0, false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, 0, false
	}
	return int(st.Uid), int(st.Gid), true
}

// chACLGrant adds a named entry for uid to path's ACL. lockDir also clears the
// dir's group and other bits (the owner keeps its own).
func chACLGrant(path string, uid int, perm uint16, lockDir bool) error {
	acl, err := chACLRead(path)
	if err != nil {
		return err
	}
	if lockDir {
		acl = acl.withBase(aclGroupObj, 0).withBase(aclOther, 0)
	}
	return chACLWrite(path, acl.withUser(uint32(uid), perm))
}

// chUIDRevokeACL removes every named entry on path whose uid matches.
func chUIDRevokeACL(path string, match func(int) bool) bool {
	acl, err := chACLRead(path)
	if err != nil {
		return false
	}
	changed := false
	for _, u := range acl.users() {
		if match(int(u)) {
			acl = acl.withoutUser(u)
			changed = true
		}
	}
	if !changed {
		return false
	}
	if err := chACLWrite(path, acl); err != nil {
		log.Printf("[ch-uid] could not revoke ACL on %s: %v", path, err)
		return false
	}
	return true
}

// chUIDScrubPath hands one path back to root when its owner or group matches.
func chUIDScrubPath(p string, match func(int) bool) int {
	uid, gid, ok := chUIDOwner(p)
	if !ok {
		return 0
	}
	nu, ng := uid, gid
	if match(uid) {
		nu = 0
	}
	if match(gid) {
		ng = 0
	}
	if nu == uid && ng == gid {
		return 0
	}
	if err := chLchown(p, nu, ng); err != nil {
		log.Printf("[ch-uid] could not hand %s back to root: %v", p, err)
		return 0
	}
	return 1
}

// chUIDScrubTree is chUIDScrubPath for root and everything under it.
func chUIDScrubTree(root string, match func(int) bool) int {
	n := 0
	_ = filepath.WalkDir(root, func(p string, _ fs.DirEntry, err error) error {
		if err == nil {
			n += chUIDScrubPath(p, match)
		}
		return nil
	})
	return n
}

// chUIDBootScrub hands back everything the previous boot's per-VM uids owned,
// except uids live now (an agent restart that lost its boot marker).
func chUIDBootScrub(live map[int]bool) int {
	match := func(id int) bool { return chPerVMInRange(id) && !live[id] }
	n := 0
	for _, root := range []string{
		filepath.Join(dataRoot, "vms"),
		filepath.Join(dataRoot, "snapshot-templates"),
		filepath.Join(dataRoot, "snapshots"),
		scratchDir(),
	} {
		n += chUIDScrubTree(root, match)
	}
	for _, dir := range chSnapshotSourceDirs() {
		paths := []string{dir, filepath.Join(dir, "state.json"), filepath.Join(dir, "memory-ranges")}
		// A template's per-org images (restore_mmap.go) are restore sources too: a mapped restore's CH
		// reads them through the clone's memory-ranges link, and gets their ACL entry the same way.
		orgImages, _ := filepath.Glob(filepath.Join(dir, orgImagePrefix+"*"))
		for _, p := range append(paths, orgImages...) {
			if chUIDRevokeACL(p, match) {
				n++
			}
		}
	}
	if chUIDRevokeACL(scratchDir(), match) {
		n++
	}
	return n
}

// chSnapshotSourceDirs is every dir a restore may read from: each template
// capture and each snapshot.
func chSnapshotSourceDirs() []string {
	var out []string
	tpl, _ := filepath.Glob(filepath.Join(dataRoot, "snapshot-templates", "*"))
	snaps, _ := filepath.Glob(filepath.Join(dataRoot, "snapshots", "*", "*"))
	// A snapshot's warm image (snapshot_warm.go), which its warm restores read.
	warm, _ := filepath.Glob(filepath.Join(dataRoot, "snapshots", "*", "*", warmDirName))
	snaps = append(snaps, warm...)
	for _, p := range append(tpl, snaps...) {
		if fi, err := os.Lstat(p); err == nil && fi.IsDir() {
			out = append(out, p)
		}
	}
	return out
}

// chUIDNormalizeTree hands every entry under dir that a per-VM uid owns, and
// that no live VM here holds, back to root. For a jail arriving from another
// host or from S3 (its uid numbers are another host's and may be a live VM's
// here) and for one about to leave. A no-op on a tree no per-VM uid touched.
func chUIDNormalizeTree(dir string) int {
	if !chPerVMEnabled() && !chPerVMWasUsed() {
		return chUIDScrubTree(dir, chPerVMInRange)
	}
	chUIDs.mu.Lock()
	defer chUIDs.mu.Unlock()
	if chUIDs.ensureInitLocked() != nil {
		return chUIDScrubTree(dir, chPerVMInRange)
	}
	return chUIDScrubTree(dir, func(id int) bool { return chPerVMInRange(id) && chUIDs.recs[id] == nil })
}

// chPerVMHardenDataDirs closes what an escaped VMM could otherwise read by
// path once every jail is a different uid: jails 0700; the agent-only staging
// dirs that hold copies of jails 0700; every snapshot and template capture
// locked to its owner (through the ACL, keeping any grant's mask). Each is a
// mode every CH identity still works with: a 0700 jail is owned by whoever its
// CH runs as. Runs when the flag is on, at agent start.
func chPerVMHardenDataDirs() {
	if ents, err := os.ReadDir(filepath.Join(dataRoot, "vms")); err == nil {
		for _, e := range ents {
			if e.IsDir() {
				_ = os.Chmod(filepath.Join(dataRoot, "vms", e.Name()), 0o700)
			}
		}
	}
	for _, d := range []string{jailTrashDirName, "snap-upload", "archive", "backups"} {
		p := filepath.Join(dataRoot, d)
		if fi, err := os.Lstat(p); err == nil && fi.IsDir() {
			_ = os.Chmod(p, 0o700)
		}
	}
	locked := 0
	for _, dir := range chSnapshotSourceDirs() {
		if chLockDir(dir) {
			locked++
		}
	}
	if locked > 0 {
		log.Printf("[ch-uid] locked %d snapshot/template dir(s) to their owner", locked)
	}
}

// chLockDir clears a dir's group and other bits through its ACL. Reports
// whether it changed anything.
func chLockDir(dir string) bool {
	acl, err := chACLRead(dir)
	if err != nil {
		return false
	}
	if acl.base(aclGroupObj) == 0 && acl.base(aclOther) == 0 {
		return false
	}
	if err := chACLWrite(dir, acl.withBase(aclGroupObj, 0).withBase(aclOther, 0)); err != nil {
		log.Printf("[ch-uid] could not lock %s: %v", dir, err)
		return false
	}
	return true
}

// chPerVMPrivateDirPerm is the mode for a dir that holds sandbox data only the
// agent reads (a new jail, the trash): 0700 under the flag, else today's 0755.
func chPerVMPrivateDirPerm() os.FileMode {
	if chPerVMEnabled() {
		return 0o700
	}
	return 0o755
}

// chPerVMLockNewSnapshotDir is called on a snapshot or template dir just made:
// under the flag only its owner (the agent, or the CH writing into it) reaches it.
func chPerVMLockNewSnapshotDir(dir string) {
	if chPerVMEnabled() {
		chLockDir(dir)
	}
}

// ── what a launch reads ───────────────────────────────────────────────────────

// chArgsNamePath reports whether a launch opens path as a disk: a --disk spec
// in its argv names it, or, for a --restore, the snapshot's config.json does
// (a memory resume brings its disks back from the config, not the argv).
func chArgsNamePath(chArgs []string, path string) bool {
	if _, err := os.Lstat(path); err != nil {
		return false
	}
	for _, a := range chArgs {
		for _, field := range strings.Split(a, ",") {
			if field == "path="+path {
				return true
			}
		}
	}
	if dir := chRestoreDir(chArgs); dir != "" {
		var cfg struct {
			Disks []struct {
				Path string `json:"path"`
			} `json:"disks"`
		}
		if b, err := readFileInJailCapped(dir, "config.json", 4<<20); err == nil && json.Unmarshal(b, &cfg) == nil {
			for _, d := range cfg.Disks {
				if d.Path == path {
					return true
				}
			}
		}
	}
	return false
}

// chRestoreDir is the dir a --restore in chArgs reads its snapshot from, or "".
func chRestoreDir(chArgs []string) string {
	for i, a := range chArgs {
		if a == "--restore" && i+1 < len(chArgs) {
			for _, field := range strings.Split(chArgs[i+1], ",") {
				if u, ok := strings.CutPrefix(field, "source_url=file://"); ok {
					return u
				}
			}
		}
	}
	return ""
}

type chRestoreSource struct {
	dir   string
	files []string
}

// chRestoreSources is every dir outside jail that a --restore in chArgs reads
// files from, with those files: the targets of the restore dir's
// state.json/memory-ranges/config.json when they resolve outside the jail.
//
// Only regular files inside <dataRoot>/snapshot-templates/ or
// <dataRoot>/snapshots/ are permitted as shared restore sources; a jail's own
// stop-snap directory never legitimately points outside its jail, so any
// symlink planted there is refused rather than granted host POSIX ACLs.
func chRestoreSources(jail string, chArgs []string) []chRestoreSource {
	restoreDir := chRestoreDir(chArgs)
	if restoreDir == "" {
		return nil
	}
	if filepath.Base(filepath.Clean(restoreDir)) == "stop-snap" {
		return nil
	}
	realJail, err := filepath.EvalSymlinks(jail)
	if err != nil {
		realJail = jail
	}
	realDataRoot, err := filepath.EvalSymlinks(dataRoot)
	if err != nil {
		realDataRoot = dataRoot
	}
	allowedRoots := []string{
		filepath.Join(realDataRoot, "snapshot-templates"),
		filepath.Join(realDataRoot, "snapshots"),
	}
	byDir := map[string][]string{}
	var order []string
	for _, f := range []string{"config.json", "state.json", "memory-ranges"} {
		target, err := filepath.EvalSymlinks(filepath.Join(restoreDir, f))
		if err != nil || pathWithin(target, realJail) {
			continue
		}
		allowed := false
		for _, root := range allowedRoots {
			if pathWithin(target, root) {
				allowed = true
				break
			}
		}
		if !allowed {
			log.Printf("[host-agent] WARN chRestoreSources: refusing external target %q outside snapshot roots", target)
			continue
		}
		if st, serr := os.Lstat(target); serr != nil || !st.Mode().IsRegular() {
			continue
		}
		d := filepath.Dir(target)
		if _, seen := byDir[d]; !seen {
			order = append(order, d)
		}
		byDir[d] = append(byDir[d], target)
	}
	out := make([]chRestoreSource, 0, len(order))
	for _, d := range order {
		out = append(out, chRestoreSource{dir: d, files: byDir[d]})
	}
	return out
}

func pathWithin(p, dir string) bool {
	rel, err := filepath.Rel(dir, p)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, "../") && !filepath.IsAbs(rel)
}

// expectedCHUIDForJail returns the per-VM CH UID currently assigned to jailDir,
// or -1 when per-VM UIDs are not active or no UID record matches. Used by
// dialGuestVsockWithPause to verify SO_PEERCRED on vsock.sock (~200 ns).
func expectedCHUIDForJail(jailDir string) int {
	if !chPerVMEnabled() || jailDir == "" {
		return -1
	}
	sbx := filepath.Base(filepath.Clean(jailDir))
	chUIDs.mu.Lock()
	defer chUIDs.mu.Unlock()
	for uid, r := range chUIDs.recs {
		if r != nil && r.Sandbox == sbx {
			return uid
		}
	}
	return -1
}

// sandboxOfAPISock is the sandbox whose jail holds apiSock, or "".
func sandboxOfAPISock(apiSock string) string {
	jail := filepath.Dir(apiSock)
	if filepath.Dir(jail) != filepath.Join(dataRoot, "vms") {
		return ""
	}
	return filepath.Base(jail)
}

// ── /proc ─────────────────────────────────────────────────────────────────────

// chUIDProc is one process running as a per-VM uid.
type chUIDProc struct {
	PID     int
	CH      bool   // a cloud-hypervisor
	Sandbox string // the jail its --api-socket is in, for a CH
}

// chUIDProcScan maps each in-range uid to the live processes that hold it as
// any of their real, effective, saved or filesystem uid. ok=false: /proc could
// not be read.
var chUIDProcScan = func() (map[int][]chUIDProc, bool) {
	// status is served without mmap_lock and cmdline goes through the bounded
	// procCmdline, but a scan that still does not finish must not hold up a
	// launch (the allocator calls this under its lock once, at init): give up
	// after chUIDScanTimeout and decide nothing.
	type res struct {
		m  map[int][]chUIDProc
		ok bool
	}
	done := make(chan res, 1)
	go func() {
		m, ok := chUIDProcScanAt("/proc", procCmdline)
		done <- res{m, ok}
	}()
	select {
	case r := <-done:
		return r.m, r.ok
	case <-time.After(chUIDScanTimeout):
		log.Printf("[ch-uid] /proc scan did not finish in %s; deciding nothing this pass", chUIDScanTimeout)
		return nil, false
	}
}

var chUIDScanTimeout = 10 * time.Second

func chUIDProcScanAt(procRoot string, cmdline func(pid string) ([]byte, error)) (map[int][]chUIDProc, bool) {
	ents, err := os.ReadDir(procRoot)
	if err != nil {
		return nil, false
	}
	out := map[int][]chUIDProc{}
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		// status is built from the task struct without mmap_lock.
		b, err := os.ReadFile(filepath.Join(procRoot, e.Name(), "status"))
		if err != nil {
			continue // exited during the scan
		}
		uids, state, ok := parseProcStatusUIDs(string(b))
		if !ok || state == 'Z' || state == 'X' {
			continue
		}
		seen := map[int]bool{}
		for _, u := range uids {
			if !chPerVMInRange(u) || seen[u] {
				continue
			}
			seen[u] = true
			p := chUIDProc{PID: pid}
			if procMayBeCH(procRoot, e.Name()) {
				if cl, err := cmdline(e.Name()); err == nil {
					argv := strings.Split(strings.TrimRight(string(cl), "\x00"), "\x00")
					if len(argv) > 0 && isCHArgv0(argv[0]) {
						p.CH = true
						for i, f := range argv {
							if f == "--api-socket" && i+1 < len(argv) {
								p.Sandbox = sandboxOfAPISock(argv[i+1])
								break
							}
						}
					}
				}
			}
			out[u] = append(out[u], p)
		}
	}
	return out, true
}

// parseProcStatusUIDs takes the four uids (real, effective, saved, fs) and the
// state letter out of a /proc/<pid>/status body.
func parseProcStatusUIDs(status string) (uids []int, state byte, ok bool) {
	sc := bufio.NewScanner(strings.NewReader(status))
	for sc.Scan() {
		line := sc.Text()
		switch {
		case strings.HasPrefix(line, "State:"):
			if f := strings.Fields(strings.TrimPrefix(line, "State:")); len(f) > 0 && len(f[0]) > 0 {
				state = f[0][0]
			}
		case strings.HasPrefix(line, "Uid:"):
			f := strings.Fields(strings.TrimPrefix(line, "Uid:"))
			if len(f) != 4 {
				return nil, 0, false
			}
			for _, s := range f {
				n, err := strconv.Atoi(s)
				if err != nil {
					return nil, 0, false
				}
				uids = append(uids, n)
			}
		}
	}
	return uids, state, len(uids) == 4 && state != 0
}

// ── readiness ─────────────────────────────────────────────────────────────────

var (
	chPerVMPasswd = "/etc/passwd"
	chPerVMGroup  = "/etc/group"
	chPerVMSubuid = "/etc/subuid"
	chPerVMSubgid = "/etc/subgid"
)

// chPerVMReadiness refuses a host the flag cannot run on safely: the range is
// claimed by something else, the per-VM uid cannot reach the jails, ACLs do not
// work on the data filesystem, or the records cannot be kept.
func chPerVMReadiness() error {
	if err := chPerVMRangeFree(); err != nil {
		return err
	}
	chUIDs.mu.Lock()
	err := chUIDs.ensureInitLocked()
	chUIDs.mu.Unlock()
	if err != nil {
		return err
	}
	probe := chPerVMIdentityFor(chPerVMProbeUID)
	for _, dir := range []string{filepath.Join(dataRoot, "vms"), filepath.Join(dataRoot, "snapshot-templates"), filepath.Join(dataRoot, "snapshots")} {
		if _, err := os.Stat(dir); err != nil {
			continue
		}
		if blocked, ok := chCanTraverse(dir, probe); !ok {
			return fmt.Errorf("%s=1 but a per-VM CH uid (groups %v) cannot traverse %s", chUIDPerVMEnv, probe.Groups, blocked)
		}
	}
	return chPerVMACLProbe()
}

// chPerVMRangeFree: no account, group or other subordinate range uses an id of
// the per-VM range.
func chPerVMRangeFree() error {
	inRange := func(s string) bool {
		n, err := strconv.Atoi(s)
		return err == nil && chPerVMInRange(n)
	}
	for _, f := range []struct {
		path string
		cols []int
	}{{chPerVMPasswd, []int{2, 3}}, {chPerVMGroup, []int{2}}} {
		b, err := os.ReadFile(f.path)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(b), "\n") {
			fields := strings.Split(line, ":")
			for _, c := range f.cols {
				if c < len(fields) && inRange(fields[c]) {
					return fmt.Errorf("%s: %q uses an id in the per-VM CH range %d-%d", f.path, fields[0], chPerVMUIDBase, chPerVMUIDBase+chPerVMUIDCount-1)
				}
			}
		}
	}
	for _, path := range []string{chPerVMSubuid, chPerVMSubgid} {
		b, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(b), "\n") {
			line = strings.TrimSpace(line)
			if line == "" || line == chPerVMSubidLine {
				continue
			}
			f := strings.Split(line, ":")
			if len(f) != 3 {
				continue
			}
			start, e1 := strconv.Atoi(f[1])
			count, e2 := strconv.Atoi(f[2])
			if e1 != nil || e2 != nil {
				continue
			}
			if start < chPerVMUIDBase+chPerVMUIDCount && chPerVMUIDBase < start+count {
				return fmt.Errorf("%s: %q overlaps the per-VM CH range %d-%d", path, line, chPerVMUIDBase, chPerVMUIDBase+chPerVMUIDCount-1)
			}
		}
	}
	return nil
}

// chCanTraverse checks, from mode bits, that id may search every directory on
// the way to dir. Returns the first one it may not.
func chCanTraverse(dir string, id *chVMIdentity) (string, bool) {
	dir = filepath.Clean(dir)
	var chain []string
	for p := dir; ; p = filepath.Dir(p) {
		chain = append(chain, p)
		if p == filepath.Dir(p) {
			break
		}
	}
	for i := len(chain) - 1; i >= 0; i-- {
		fi, err := os.Stat(chain[i])
		if err != nil {
			return chain[i], false
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok {
			continue
		}
		mode := uint32(fi.Mode().Perm())
		var x uint32
		switch {
		case int(st.Uid) == id.UID:
			x = mode >> 6 & 1
		case int(st.Gid) == id.GID || intIn(int(st.Gid), id.Groups):
			x = mode >> 3 & 1
		default:
			x = mode & 1
		}
		if x == 0 {
			return chain[i], false
		}
	}
	return "", true
}

func intIn(n int, xs []int) bool {
	for _, x := range xs {
		if x == n {
			return true
		}
	}
	return false
}

// chPerVMACLProbe proves the data filesystem stores and enforces-as-written a
// named ACL entry (what every restore source grant is).
func chPerVMACLProbe() error {
	f, err := os.CreateTemp(dataRoot, ".pt-ch-uid-acl-probe-*")
	if err != nil {
		return fmt.Errorf("per-VM CH uid ACL probe: %w", err)
	}
	name := f.Name()
	f.Close()
	defer os.Remove(name)
	if err := chACLGrant(name, chPerVMProbeUID, aclPermR, false); err != nil {
		return fmt.Errorf("%s=1 needs POSIX ACLs on %s: %w", chUIDPerVMEnv, dataRoot, err)
	}
	acl, err := chACLRead(name)
	if err != nil || acl.effectiveUserPerm(chPerVMProbeUID) != aclPermR {
		return fmt.Errorf("%s=1: an ACL entry written on %s did not read back (%v)", chUIDPerVMEnv, dataRoot, err)
	}
	return nil
}

// chUIDStartup runs at agent start: when the flag is on, or a previous run left
// records or the flag was ever on, load and adopt, scrub after a reboot, and
// start the reconcile loop.
func chUIDStartup() {
	if !chPerVMEnabled() && !chPerVMWasUsed() {
		if _, err := os.Stat(chPerVMStateDir); err != nil {
			return
		}
	}
	chUIDs.mu.Lock()
	err := chUIDs.ensureInitLocked()
	chUIDs.mu.Unlock()
	if err != nil {
		log.Printf("[ch-uid] WARNING %v", err)
	}
	chUIDs.startLoop()
}
