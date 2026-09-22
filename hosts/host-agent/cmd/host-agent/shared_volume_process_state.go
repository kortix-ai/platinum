package main

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
)

type sharedVolumeProcessState struct {
	start uint64
	group int
	state string
}

// sharedVolumeProcGone reports whether a /proc/<pid> read failed because the
// process no longer exists. A task reaped between open and read makes the read
// return ESRCH rather than ENOENT; both mean the process is gone.
func sharedVolumeProcGone(err error) bool {
	return os.IsNotExist(err) || errors.Is(err, syscall.ESRCH)
}

func (state sharedVolumeProcessState) exited() bool {
	return state.state == "Z" || state.state == "X" || state.state == "x"
}

func sharedVolumeProcState(pid int) (sharedVolumeProcessState, error) {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return sharedVolumeProcessState{}, err
	}
	return parseSharedVolumeProcState(pid, b)
}

func parseSharedVolumeProcState(pid int, b []byte) (sharedVolumeProcessState, error) {
	end := strings.LastIndexByte(string(b), ')')
	if end < 0 {
		return sharedVolumeProcessState{}, fmt.Errorf("invalid process stat for pid=%d", pid)
	}
	fields := strings.Fields(string(b[end+1:]))
	if len(fields) <= 19 {
		return sharedVolumeProcessState{}, fmt.Errorf("incomplete process stat for pid=%d", pid)
	}
	start, startErr := strconv.ParseUint(fields[19], 10, 64)
	group, groupErr := strconv.Atoi(fields[2])
	// Kernel threads legitimately have process group 0. They must remain
	// inspectable during a complete /proc scan even though an attachment's
	// own process group is always strictly positive.
	if startErr != nil || groupErr != nil || group < 0 || len(fields[0]) != 1 {
		return sharedVolumeProcessState{}, fmt.Errorf("invalid process identity for pid=%d", pid)
	}
	return sharedVolumeProcessState{start: start, group: group, state: fields[0]}, nil
}

// Called only after exact scope and pre-registration child absence were
// established. Zombie entries may remain in /proc indefinitely, but any live
// group member still refuses cleanup, even with an empty scope observation.
func sharedVolumeProcessGroupHasLiveMembers(group int) (bool, error) {
	if group <= 0 {
		return false, fmt.Errorf("shared-volume process group identity is incomplete")
	}
	entries, err := os.ReadDir("/proc")
	if err != nil || len(entries) > 32768 {
		return false, fmt.Errorf("shared-volume process group inventory is unavailable")
	}
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 0 {
			continue
		}
		state, err := sharedVolumeProcState(pid)
		if sharedVolumeProcGone(err) {
			continue
		}
		if err != nil {
			return false, fmt.Errorf("shared-volume process group member cannot be inspected: %w", err)
		}
		if state.group == group && !state.exited() {
			return true, nil
		}
	}
	return false, nil
}
