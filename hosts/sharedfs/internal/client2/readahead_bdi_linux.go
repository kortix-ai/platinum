package client2

import (
	"fmt"
	"os"

	"golang.org/x/sys/unix"
)

// mountReadahead sets the kernel readahead window of the FUSE mount at mp to
// kb KiB. The FUSE init can only lower the kernel's default (128 KiB), so a
// sequential read reached us as 128 KiB requests, one round trip each: a
// file read from the local cache ran at ~1 GB/s, ~1.3 GB/s with 1 MiB
// requests (one chunk, MaxWrite). Readahead stays adaptive: a random read
// still asks for what it reads. Best effort (needs root, as the mount does).
func mountReadahead(mp string, kb int) error {
	var st unix.Stat_t
	if err := unix.Stat(mp, &st); err != nil {
		return err
	}
	p := fmt.Sprintf("/sys/class/bdi/%d:%d/read_ahead_kb", unix.Major(uint64(st.Dev)), unix.Minor(uint64(st.Dev)))
	return os.WriteFile(p, []byte(fmt.Sprintf("%d\n", kb)), 0)
}
