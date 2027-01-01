package main

import (
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// "Which cloud-hypervisor is this sandbox's?" used to be answered by walking all of
// /proc: ~19 ms on a prod host with ~1,070 processes (2026-10-31, .124: 28 of them
// hypervisors), paid before every resume, on create, stop, disk grow and snapshot
// eviction. launchCH puts every hypervisor in its own systemd scope,
// pt-vm-<sandbox>-<ns>, so the sandbox's scopes hold the only candidates.
//
// The scope answers only while it is PROVEN complete: one full /proc walk finds no
// hypervisor that the look by scope does not, and since then no VM was launched
// outside the slice. Anything else, or any read the scope path cannot finish, falls
// back to the full walk (vmPids).

var (
	chScopeDir   = "/sys/fs/cgroup/pt.slice/pt-vms.slice"
	chProcRoot   = "/proc"
	chScopeExact atomic.Bool
)

// chScopeRecheck re-proves completeness with a full walk this often.
const chScopeRecheck = 5 * time.Minute

func chScopeIndexLoop() {
	for {
		refreshCHScopeExact()
		time.Sleep(chScopeRecheck)
	}
}

// refreshCHScopeExact publishes whether scope lookups may be trusted. The
// launch-mode state is read under its lock and the result stored inside it, so
// an uncapped launch (noteUncappedVM) cannot be overwritten by a check that
// started before it.
func refreshCHScopeExact() {
	holds := chScopeIndexHolds()
	launchModeState.mu.Lock()
	exact := holds && launchModeState.cur.VMSlice && !launchModeState.everDegraded && launchModeState.uncappedVMs == 0
	prev := chScopeExact.Swap(exact)
	launchModeState.mu.Unlock()
	if prev != exact {
		log.Printf("[host-agent] hypervisor lookup by scope: %v (every live hypervisor in its own scope: %v)", exact, holds)
	}
}

// chScopeIndexHolds walks /proc once and reports whether the look by scope finds
// every hypervisor of this agent that the walk does.
func chScopeIndexHolds() bool {
	if st, err := os.Stat(chScopeDir); err != nil || !st.IsDir() {
		return false
	}
	byVM, sure := scanVMs()
	for vm, pids := range byVM {
		procs, ok := chScopeProcs(chScopeDirOf(chScopeDir, vm), vm)
		for _, pid := range pids {
			p := strconv.Itoa(pid)
			if (!ok || !slices.Contains(procs, p)) && procExists(p) {
				return false
			}
		}
	}
	return sure
}

// chScopeDirOf is the slice directory that holds the VM id's scopes: vmsDir, or
// for a build VM (build_vm.go) the builds' slice beside it.
func chScopeDirOf(vmsDir, id string) string {
	if isBuildVM(id) {
		return filepath.Join(filepath.Dir(vmsDir), buildsSlice)
	}
	return vmsDir
}

// chScopeProcs lists the processes in a sandbox's scopes; ok is false when they
// could not all be read.
func chScopeProcs(scopeDir, sandboxID string) (pids []string, ok bool) {
	ents, err := os.ReadDir(scopeDir)
	if err != nil {
		return nil, false
	}
	for _, e := range ents {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), "pt-vm-"+sandboxID+"-") {
			continue
		}
		b, err := os.ReadFile(filepath.Join(scopeDir, e.Name(), "cgroup.procs"))
		if err != nil {
			if os.IsNotExist(err) {
				continue // collected since the listing
			}
			return nil, false
		}
		pids = append(pids, strings.Fields(string(b))...)
	}
	return pids, true
}

// sandboxOfSock names the sandbox whose jail holds apiSock
// (<dataRoot>/vms/<sandbox>/api.sock), or "" for any other path.
func sandboxOfSock(apiSock string) string {
	if filepath.Base(apiSock) != "api.sock" {
		return ""
	}
	dir := filepath.Dir(apiSock)
	if filepath.Dir(dir) != filepath.Join(dataRoot, "vms") {
		return ""
	}
	return filepath.Base(dir)
}
