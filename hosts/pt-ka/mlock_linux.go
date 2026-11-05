package main

import "syscall"

// lockMemory keeps the keepalive's pages in RAM (mlockall of what is mapped
// at start: the binary and the runtime): under memory pressure on a guest
// whose disk is stalled, a page read back from that disk would stop the
// pings that keep its network alive. Best-effort.
func lockMemory() { _ = syscall.Mlockall(syscall.MCL_CURRENT) }
