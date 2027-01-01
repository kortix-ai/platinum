// Package pagecache keeps bulk file I/O out of the page cache. Pages a
// process reads or writes are charged to its cgroup beside its heap: a copy
// of many GiB fills the cgroup with them, and from then on every allocation
// the process makes reclaims first, waiting on the writeback of the dirty
// ones at the tail of the LRU. Those stalls land on whichever thread
// allocates, serving ops included. A file written or read once, and not
// again soon, drops its pages here as the I/O goes.
package pagecache

import "os"

// Window: how far a streaming writer runs ahead of the pages it drops.
const Window = 8 << 20

// Drop releases the clean cached pages of [off, off+n) of f (n = 0: to the
// end). Dirty pages stay until written back (WriteBehind).
func Drop(f *os.File, off, n int64) { drop(f, off, n) }

// WriteBehind is for a file written front to back, now up to end: it starts
// the writeback of what was written, then waits for and drops the pages
// more than Window behind end. A file written so holds about 2 Window of
// page cache whatever its size; its bytes stay in the file.
func WriteBehind(f *os.File, end int64) { writeBehind(f, end) }
