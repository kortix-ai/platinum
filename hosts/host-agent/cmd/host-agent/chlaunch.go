package main

// Starting Cloud Hypervisor through its transient systemd scope.
//
// `systemd-run --scope` asks PID 1 for the VM's scope and only then execs CH. When
// systemd cannot create the scope, systemd-run exits 1 and CH never ran. On
// 2026-10-28 an unattended systemd upgrade re-executed PID 1 on load-lane host h4
// (06:22:16.769) while a resume was launching (06:22:17.06): "Failed to start
// transient scope unit: Message recipient disconnected from message bus without
// replying", CH "exited after 44ms", and the resume became a failed-start. Prod
// hosts run the same unattended upgrades, so every systemd upgrade opens that window.
//
// Nothing was consumed at that point (CH never read the snapshot), so startCH
// relaunches with a fresh unit name. An exit AFTER the exec is CH's own and stays
// the caller's to handle, exactly as before.

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

var (
	// scopeLaunchBackoff is the wait before each relaunch; its length bounds them.
	// A systemd re-exec takes ~70 ms, a package upgrade's daemon-reload a few hundred.
	scopeLaunchBackoff = []time.Duration{250 * time.Millisecond, time.Second, 3 * time.Second}
	// scopeConfirmMax: a launcher still undecided after this is handed to the caller
	// as running; its readiness wait already owns a slow systemd.
	scopeConfirmMax = 5 * time.Second
)

// startCH starts the launchCH command for a VM with ch.log as its output and its
// own process group. On the systemd-run path it returns only once the launcher has
// become CH, relaunching when systemd failed to create the scope. The error means
// CH never ran, so the caller's start-failure cleanup applies.
//
// Not beside a VM of the same sandbox that has not gone (vm_end.go), whoever asks.
//
// Under PT_CH_UID_PER_VM a launch is given its own uid here, once: a
// scope relaunch reuses it. The uid is bound to CH's pid once CH runs, and marked
// failed (to be released) when it never did.
func startCH(sandboxID string, cpu, ramMb int, args []string, chLog *os.File) (*exec.Cmd, error) {
	if isPendingRecovery(sandboxID) || vmEnding(sandboxID) {
		return nil, errEarlierVMRuns
	}
	var id *chVMIdentity
	if chPerVMEnabled() {
		var err error
		if id, err = chPerVMPrepareLaunch(sandboxID, args); err != nil {
			return nil, fmt.Errorf("per-VM CH uid: %w", err)
		}
	}
	cmd, err := startScoped(sandboxID, func() *exec.Cmd { return launchCHAs(sandboxID, cpu, ramMb, args, id) }, chLog)
	if err == nil {
		// startScoped returns once the launcher has become CH, so this pid is
		// CH's own (ch_nofile.go: a CH born with the agent's 1024 runs out).
		raiseCHNofile(sandboxID, cmd.Process.Pid)
	}
	if id != nil {
		if err != nil {
			chUIDs.launchFailed(id.UID)
		} else {
			chUIDs.bindPID(id.UID, cmd.Process.Pid)
			log.Printf("[ch-uid] %s: cloud-hypervisor pid %d runs as uid %d", sandboxID, cmd.Process.Pid, id.UID)
		}
	}
	return cmd, err
}

func startScoped(sandboxID string, build func() *exec.Cmd, chLog *os.File) (*exec.Cmd, error) {
	for attempt := 0; ; attempt++ {
		cmd := build()
		if chLog != nil { // nil: build has set where the output goes
			cmd.Stdout, cmd.Stderr = chLog, chLog
		}
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		target := scopeTarget(cmd.Args)
		if target == "" || !scopeLaunchFailed(cmd, target) {
			return cmd, nil
		}
		_ = cmd.Wait() // the launcher exited before the exec: reap it, CH never ran
		why := "(no ch.log output)"
		if chLog != nil {
			if tail := chLogTail(filepath.Dir(chLog.Name()), 300); tail != "" {
				why = tail
			}
		}
		if attempt >= len(scopeLaunchBackoff) {
			return nil, fmt.Errorf("systemd could not create the VM scope in %d attempts: %s", attempt+1, why)
		}
		log.Printf("[host-agent] launch %s: systemd could not create the VM scope (attempt %d), relaunching in %s: %s",
			sandboxID, attempt+1, scopeLaunchBackoff[attempt], why)
		time.Sleep(scopeLaunchBackoff[attempt])
	}
}

// scopeTarget is the program a scope launcher ends up running: the argument
// after "--", or, when that is the PT_CH_PRIVDROP setpriv, the program after
// setpriv's own "--" (setpriv execs it in the same process within a millisecond,
// so waiting to see setpriv itself would stall to scopeConfirmMax), with or
// without the prlimit of a launch with GPUs in front (withPinLimit). "" for a
// direct launch (no scope, nothing to confirm).
func scopeTarget(args []string) string {
	if len(args) == 0 || filepath.Base(args[0]) != "systemd-run" {
		return ""
	}
	for i, a := range args {
		if a == "--" && i+1 < len(args) {
			if args[i+1] == prlimitBinary && i+3 < len(args) {
				i += 2 // prlimit and its one flag
			}
			if args[i+1] == setprivBinary {
				for j := i + 2; j+1 < len(args); j++ {
					if args[j] == "--" {
						return args[j+1]
					}
				}
				return ""
			}
			return args[i+1]
		}
	}
	return ""
}

// scopeLaunchFailed watches a just-started launcher until it has exec'd target
// (false) or has exited while still being the launcher (true): systemd-run only
// exits before its exec when the scope could not be created. A zombie keeps the
// command name of its last exec, which tells the launcher's exit from CH's own.
func scopeLaunchFailed(cmd *exec.Cmd, target string) bool {
	want, err := os.Stat(target)
	if err != nil {
		return false // cannot compare: keep the previous behaviour
	}
	pid := cmd.Process.Pid
	launcher := filepath.Base(cmd.Path)
	if len(launcher) > 15 {
		launcher = launcher[:15] // TASK_COMM_LEN - 1
	}
	exe := fmt.Sprintf("/proc/%d/exe", pid)
	deadline := time.Now().Add(scopeConfirmMax)
	for {
		if got, err := os.Stat(exe); err == nil && os.SameFile(got, want) {
			return false
		}
		state, comm, ok := procStatComm(pid)
		if !ok {
			return false
		}
		if state == 'Z' {
			return comm == launcher
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// procStatComm reads the state letter and command name from /proc/<pid>/stat.
// The name sits in parentheses and may itself contain spaces or parentheses.
func procStatComm(pid int) (state byte, comm string, ok bool) {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0, "", false
	}
	s := string(b)
	lp, rp := strings.IndexByte(s, '('), strings.LastIndexByte(s, ')')
	if lp < 0 || rp < lp || rp+2 >= len(s) {
		return 0, "", false
	}
	return s[rp+2], s[lp+1 : rp], true
}
