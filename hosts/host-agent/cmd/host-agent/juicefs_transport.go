package main

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

// A child has one immutable owner from Start through Wait, independently of
// whether attach is published or a supervisor is recovering another child.
// Retaining this tuple also makes repeated stops safe after PID reuse.
type juicefsVirtiofsProcess struct {
	cmd        *exec.Cmd
	pid        int
	start      uint64
	scope      string
	generation uint64
	done       chan struct{}
}

// Callers hold the attachment lock. A checkpoint lease owns the transport,
// including uncertain freeze/resume windows; generic recovery must not kill
// remaining scope members, unplug the guest, or start a replacement. Unknown
// or unreadable barriers are ownership uncertainty, not an absent lease.
func juicefsCheckpointAllowsTransportRecovery(attachmentID string) error {
	if err := juicefsRuntimeCheckpointAdmission(""); err != nil {
		return err
	}
	if err := validateSharedID("attachment_id", attachmentID); err != nil {
		return errors.New("JuiceFS transport recovery lacks attachment identity")
	}
	barrier, err := readJuiceFSCheckpointQuiesceState(attachmentID)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil || !juicefsCheckpointTerminal(barrier) {
		return errors.New("JuiceFS transport is held by an active or uncertain checkpoint barrier")
	}
	return nil
}

func adoptJuiceFSVirtiofsProcess(m *juicefsVolumeMount, cmd *exec.Cmd) *juicefsVirtiofsProcess {
	pid, start := sharedVolumeVirtiofsIdentityForPublication(cmd)
	if pid != cmd.Process.Pid {
		start = 0
	}
	m.mu.Lock()
	process := &juicefsVirtiofsProcess{
		cmd: cmd, pid: cmd.Process.Pid, start: start, scope: m.scope,
		generation: m.generation, done: make(chan struct{}),
	}
	m.process = process
	m.cmd, m.pid, m.start = cmd, process.pid, process.start
	m.mu.Unlock()
	go func() {
		_ = process.cmd.Wait() // the only Wait owner for this generation
		close(process.done)
	}()
	return process
}

func stopJuiceFSVirtiofsProcess(process *juicefsVirtiofsProcess) error {
	// An old closed completion channel is never a replacement child's exit
	// proof, and a reaped wrapper alone is never proof of an empty scope.
	for _, phase := range []struct {
		signal syscall.Signal
		wait   time.Duration
	}{{syscall.SIGTERM, 2 * time.Second}, {syscall.SIGKILL, 3 * time.Second}} {
		select {
		case <-process.done:
			return stopRecordedSharedVolumeProcess(process.pid, process.start, process.scope)
		default:
		}
		if !signalRecordedSharedVolumeProcessGroup(process.pid, process.start, phase.signal) {
			// A live os.Process owns a kernel child handle, unlike a persisted
			// numeric PID. It is safe when /proc identity lookup failed and Go
			// rejects the signal itself if Wait already reaped this child.
			_ = process.cmd.Process.Signal(phase.signal)
		}
		timer := time.NewTimer(phase.wait)
		select {
		case <-process.done:
			timer.Stop()
			return stopRecordedSharedVolumeProcess(process.pid, process.start, process.scope)
		case <-timer.C:
		}
	}
	return errors.New("JuiceFS virtiofsd did not reap after bounded stop")
}
