package main

import (
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
)

// leftBuildVMsWait bounds endLeftBuildVMs however many there are: the control plane
// waits for this agent's first heartbeat. An exit takes well under a second. A var for
// the tests.
var leftBuildVMsWait = 15 * time.Second

// endLeftBuildVMs ends the build VMs an earlier agent started (build_vm.go), before
// this one looks at anything else that runs here. Nobody follows their builds any more.
//
// The order is the point. Before recovery reserves the addresses of what runs, so
// theirs are free. And before the control plane is told that the builds are over
// (reconcileOrphanedCommands, releasePreviousAgentClaims): it may start one again at
// once, and the first try should not still be running then.
//
// What cannot be proven gone stays: a hypervisor that outlives SIGKILL keeps its jail,
// its TAP and, through reserveIPsFromLiveCH, its address, and sweepOrphanCH goes on
// after it every minute. It also keeps the place of a build VM, so this host builds
// nothing in one until it is gone. The next start of the agent tries the jail again.
//
// The jails go in the background, as freeing their disks can take long. The channel
// closes when that is done.
func endLeftBuildVMs() <-chan struct{} {
	done := make(chan struct{})
	jails, _ := filepath.Glob(filepath.Join(dataRoot, "vms", buildVMPrefix+"*"))
	if len(jails) == 0 {
		close(done)
		return done
	}
	deadline := time.Now().Add(leftBuildVMsWait)
	gone, taps := killLeftBuildVMs(jails, deadline)
	holdPlaceForLeft(jails, gone)
	for _, tap := range taps {
		if time.Now().After(deadline) {
			break // sweepOrphanTaps has them
		}
		teardownLeftTAP(tap)
	}
	log.Printf("[build-vm] ended %d of %d build VM(s) of an earlier agent", len(gone), len(jails))
	go func() {
		defer close(done)
		for _, jail := range gone {
			removeLeftJail(jail)
		}
	}()
	return done
}

// holdPlaceForLeft takes the place of a build VM (build_vm_run.go) until none of the jails
// that are not gone has a hypervisor.
func holdPlaceForLeft(jails, gone []string) {
	var left []string
	for _, jail := range jails {
		if id := filepath.Base(jail); !slices.Contains(gone, jail) {
			left = append(left, id)
		}
	}
	if len(left) == 0 {
		return
	}
	buildVMPlaces <- struct{}{} // the agent starts: all are free
	go func() {
		defer guard("build_vm_left")
		for _, id := range left {
			for !buildVMOps.kill(id) {
				time.Sleep(buildVMEndAgain)
			}
		}
		<-buildVMPlaces
	}()
}

var teardownLeftTAP = teardownTAP // a seam for the tests

// killLeftBuildVMs kills the hypervisors of the jails, all together, until none runs or
// the deadline is over. It returns the jails no process serves, and the TAPs that only
// ended ones had. Whose a hypervisor is, vm_process.go says.
func killLeftBuildVMs(jails []string, deadline time.Time) (gone, taps []string) {
	left := map[string]bool{} // TAPs, by name; only the process knows it
	for {
		sure := true
		running := map[string]bool{}
		for _, jail := range jails {
			procs, ok := vmLook(filepath.Base(jail))
			sure = sure && ok
			for _, p := range procs {
				running[jail] = true
				if tap, _ := chTAP(p.pid); tap != "" {
					left[tap] = true
				}
				_ = p.kill()
				p.release()
			}
		}
		if sure && len(running) == 0 || time.Now().After(deadline) {
			if !sure { // which is no proof that anything is gone
				log.Printf("[build-vm] /proc cannot be read: %d build VM(s) of an earlier agent stay", len(jails))
				return nil, nil
			}
			for _, jail := range jails {
				if running[jail] {
					log.Printf("[build-vm] %s of an earlier agent does not end", filepath.Base(jail))
				} else {
					gone = append(gone, jail)
				}
			}
			return gone, unclaimedTAPs(left)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// unclaimedTAPs is those of taps that none of this host's hypervisors has. One whose TAP
// cannot be told may have any of them.
func unclaimedTAPs(taps map[string]bool) (free []string) {
	byVM, sure := scanVMs()
	for _, pids := range byVM {
		for _, pid := range pids {
			tap, ok := chTAP(pid)
			sure = sure && ok
			delete(taps, tap)
		}
	}
	if !sure {
		return nil // sweepOrphanTaps looks at who has them open
	}
	for tap := range taps {
		free = append(free, tap)
	}
	return free
}

// chTAP is the TAP of a hypervisor by its arguments, or by the config it was restored
// from. A process that is gone has none; ok is false for one that does not say.
func chTAP(pid int) (tap string, ok bool) {
	argv, err := procCmdline(itoa(pid))
	if err == nil {
		if tap, _ = recovery.ParseCHArgvTapIP(string(argv)); tap == "" {
			tap, _ = restoreConfigTapIP(strings.Split(string(argv), "\x00"))
		}
	}
	return tap, tap != "" || !procExists(itoa(pid))
}

// removeLeftJail deletes a jail nothing runs in: a directory, and nothing beyond it.
func removeLeftJail(jail string) {
	id := filepath.Base(jail)
	if st, err := os.Lstat(jail); err != nil || !st.IsDir() {
		log.Printf("[build-vm] %s of an earlier agent is no directory and stays (%v)", id, err)
		return
	}
	if mounted, ok := mountedUnder(jail); !ok || mounted {
		log.Printf("[build-vm] %s of an earlier agent may have a mount in its jail, which stays", id)
		return
	}
	if err := os.RemoveAll(jail); err != nil {
		log.Printf("[build-vm] %s of an earlier agent: %v", id, err)
	}
}
