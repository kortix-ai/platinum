package main

import (
	"errors"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// "Which cloud-hypervisor serves this api.sock?" used to be answered by walking
// all of /proc: ~19 ms on a prod host with ~1,070 processes (2026-10-31, .124:
// 28 of them hypervisors), paid before every resume, on create, stop, disk grow
// and snapshot eviction. launchCH puts every hypervisor in its own systemd scope,
// pt-vm-<sandbox>-<ns>, so the sandbox's scopes hold the only candidates.
//
// The scope answers only while it is PROVEN complete: one full /proc walk shows
// every live hypervisor inside the scope of the sandbox its socket belongs to,
// and since then no VM was launched outside the slice. Anything else, or any
// read the scope path cannot finish, falls back to the full walk.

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
	holds := chScopeIndexHolds(chProcRoot, chScopeDir, procReadFileBounded)
	launchModeState.mu.Lock()
	exact := holds && launchModeState.cur.VMSlice && !launchModeState.everDegraded && launchModeState.uncappedVMs == 0
	prev := chScopeExact.Swap(exact)
	launchModeState.mu.Unlock()
	if prev != exact {
		log.Printf("[host-agent] hypervisor lookup by scope: %v (every live hypervisor in its own scope: %v)", exact, holds)
	}
}

// chScopeIndexHolds walks /proc once and reports whether every live hypervisor
// sits in a pt-vm-<sandbox>-* scope of the sandbox its api socket belongs to.
func chScopeIndexHolds(procRoot, scopeDir string, readFile func(string) ([]byte, error)) bool {
	if st, err := os.Stat(scopeDir); err != nil || !st.IsDir() {
		return false
	}
	idx, ok := scanCHProcsWith(procRoot, readFile)
	if !ok {
		return false
	}
	for sock, pid := range idx {
		sbx := sandboxOfSock(sock)
		if sbx == "" {
			return false
		}
		cg, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "cgroup"))
		if err != nil {
			if os.IsNotExist(err) || errors.Is(err, syscall.ESRCH) {
				continue // exited since the walk
			}
			return false
		}
		if !strings.Contains(string(cg), "/"+filepath.Base(scopeDir)+"/pt-vm-"+sbx+"-") {
			return false
		}
	}
	return true
}

// chPidForSockInScope looks for the hypervisor serving apiSock among the
// processes of its sandbox's scopes. ok is false whenever the answer is not
// certain, and the caller then walks /proc.
func chPidForSockInScope(procRoot, scopeDir, apiSock string, readFile func(string) ([]byte, error)) (pid int, ok bool) {
	sbx := sandboxOfSock(apiSock)
	if sbx == "" {
		return 0, false
	}
	procs, ok := chScopeProcs(scopeDir, sbx)
	if !ok {
		return 0, false
	}
	for _, p := range procs {
		if !procMayBeCH(procRoot, p) {
			continue
		}
		sock, known := chSockOf(procRoot, p, readFile)
		if !known {
			return 0, false
		}
		if sock == apiSock {
			n, err := strconv.Atoi(p)
			return n, err == nil
		}
	}
	return 0, true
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

// chSockOf names the api.sock that a process serves as a live hypervisor: "" for
// one that is none, is gone, or is inside its own exit, where no vCPU of it runs
// (procread.go). known is false when nothing tells.
//
// Its argv says so. One whose argv does not answer is known by the scope that it
// was started in (launchCH): the cgroup needs nothing of the process's memory.
func chSockOf(procRoot, pid string, readFile func(string) ([]byte, error)) (sock string, known bool) {
	b, err := readFile(filepath.Join(procRoot, pid, "cmdline"))
	if err == nil {
		// A zombie has no argv left: it reads as gone, not as a survivor.
		fields := strings.Split(strings.TrimRight(string(b), "\x00"), "\x00")
		i := slices.Index(fields, "--api-socket")
		if !isCHArgv0(fields[0]) || i < 0 || i+1 == len(fields) {
			return "", true
		}
		return fields[i+1], true
	}
	if os.IsNotExist(err) || errors.Is(err, syscall.ESRCH) || procExiting(pid) {
		return "", true
	}
	n, _ := strconv.Atoi(pid)
	id, inVM := strings.CutPrefix(vmScopeUnitForPid(procRoot, n), "pt-vm-") // pt-vm-<sandbox>-<ns>.scope
	if !inVM {
		_, err := os.Stat(filepath.Join(procRoot, pid))
		return "", os.IsNotExist(err)
	}
	return filepath.Join(dataRoot, "vms", id[:max(strings.LastIndexByte(id, '-'), 0)], "api.sock"), true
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
