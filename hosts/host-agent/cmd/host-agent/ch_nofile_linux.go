//go:build linux

package main

import "golang.org/x/sys/unix"

// readNofile is a process's RLIMIT_NOFILE.
func readNofile(pid int) (nofileLimit, error) {
	var cur unix.Rlimit
	if err := unix.Prlimit(pid, unix.RLIMIT_NOFILE, nil, &cur); err != nil {
		return nofileLimit{}, err
	}
	return nofileLimit{soft: cur.Cur, hard: cur.Max}, nil
}

// ensureNofile raises a running process's RLIMIT_NOFILE to at least want
// (prlimit(2); the agent runs as root, so it may raise the hard limit of any
// process, a per-VM CH uid included). When the hard limit cannot be raised, the
// soft one still goes up to it.
func ensureNofile(pid int, want uint64) (before, after nofileLimit, changed bool, err error) {
	if before, err = readNofile(pid); err != nil {
		return before, before, false, err
	}
	soft, hard, change := chNofilePlan(before.soft, before.hard, want)
	if !change {
		return before, before, false, nil
	}
	if err = unix.Prlimit(pid, unix.RLIMIT_NOFILE, &unix.Rlimit{Cur: soft, Max: hard}, nil); err != nil {
		if before.soft >= before.hard {
			return before, before, false, err
		}
		if err2 := unix.Prlimit(pid, unix.RLIMIT_NOFILE, &unix.Rlimit{Cur: before.hard, Max: before.hard}, nil); err2 != nil {
			return before, before, false, err
		}
	}
	after, rerr := readNofile(pid)
	if rerr != nil {
		after = nofileLimit{soft: soft, hard: hard}
	}
	return before, after, after != before, nil
}
