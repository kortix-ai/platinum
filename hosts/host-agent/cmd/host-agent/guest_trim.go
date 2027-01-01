package main

// A file a guest deletes never gives its blocks back to the host. The guest
// sees a discard-capable disk (Cloud Hypervisor advertises 2 TB of discard and
// punches a hole in rootfs.ext4 for every range it is handed), but pt-init
// mounts the root without `discard` and nothing in a guest runs fstrim. So a
// rootfs file on the host only ever grows to the guest's high-water mark, and
// every snapshot, backup and archive chunks the deleted bytes as if they were
// live: they are not zero, so they never dedup to the zero chunk.
//
// Measured on prod 2026-10-07: rootfs allocation minus ext4 "used" summed to
// ~890 GiB over 1,307 sandboxes on five hosts. On dev, a 3 GB write and rm
// left 2.9 GB allocated on the host; one `fstrim /` returned all of it at once.
//
// So every guestTrimEvery the agent asks each live guest to fstrim its root,
// one guest at a time. FITRIM only ever discards blocks ext4 has marked free,
// and a filesystem trims only groups freed since its last trim, so a repeat
// costs little. A guest busy with a stop, backup or snapshot is skipped until
// the next pass; so is a root that is a volume (its blocks are vold's, not a
// file here). An image without fstrim (util-linux or busybox) does nothing.

import (
	"log"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	guestTrimEvery   = 6 * time.Hour
	guestTrimFirst   = 20 * time.Minute // after agent start: let a roll's resumes settle first
	guestTrimTimeout = 2 * time.Minute
	guestTrimPause   = 2 * time.Second // between guests
)

const guestTrimScript = `command -v fstrim >/dev/null 2>&1 && exec fstrim -v / 2>&1
command -v busybox >/dev/null 2>&1 && exec busybox fstrim -v / 2>&1
exit 0`

// util-linux: "/: 19.6 GiB (21002960896 bytes) trimmed"; busybox: "/: 21002960896 bytes trimmed".
var fstrimBytesRe = regexp.MustCompile(`(\d+) bytes\)? trimmed`)

func fstrimBytes(out string) int64 {
	m := fstrimBytesRe.FindStringSubmatch(out)
	if m == nil {
		return 0
	}
	n, _ := strconv.ParseInt(m[1], 10, 64)
	return n
}

// trimGuestRoot asks one guest to trim its root and returns the bytes it
// reported trimmed (the free space it handed back, not all of it newly freed).
func trimGuestRoot(sandboxID string) (int64, bool) {
	if sandboxBusy(sandboxID) || volHasRootMount(sandboxID) {
		return 0, false
	}
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	live := ok && v.bootReady
	vmsMu.Unlock()
	if !live {
		return 0, false
	}
	gate := guestGateFor(sandboxID)
	gate.enter()
	defer gate.leave()
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 3*time.Second)
	if err != nil {
		return 0, false
	}
	defer conn.Close()
	req := guestReq{Op: "exec", Cmd: []string{"sh", "-c", guestTrimScript}, TimeoutMs: int(guestTrimTimeout / time.Millisecond)}
	if writeJSON(conn, req) != nil {
		return 0, false
	}
	var r guestResp
	if err := readJSON(conn, &r, guestTrimTimeout+5*time.Second); err != nil {
		log.Printf("[guest-trim] %s: %v", sandboxID, err)
		return 0, false
	}
	if r.ExitCode != 0 || r.Error != "" {
		log.Printf("[guest-trim] %s exit=%d err=%q out=%q", sandboxID, r.ExitCode, r.Error, strings.TrimSpace(r.Stdout))
		return 0, false
	}
	return fstrimBytes(r.Stdout), true
}

func trimAllGuests() {
	vmsMu.Lock()
	ids := make([]string, 0, len(vms))
	for id := range vms {
		// snapshot_warm.go: frozen for its capture. build_vm.go: its disks go with it.
		if isWarmBuilder(id) || isBuildVM(id) {
			continue
		}
		ids = append(ids, id)
	}
	vmsMu.Unlock()
	t0 := time.Now()
	var n int
	var total int64
	for _, id := range ids {
		if b, ok := trimGuestRoot(id); ok {
			n++
			total += b
		}
		time.Sleep(guestTrimPause)
	}
	log.Printf("[guest-trim] %d of %d guests trimmed, %.1f GiB of free space handed back, %s",
		n, len(ids), float64(total)/(1<<30), time.Since(t0).Round(time.Second))
}

func guestTrimLoop() {
	time.Sleep(guestTrimFirst)
	for {
		trimAllGuests()
		time.Sleep(guestTrimEvery)
	}
}
