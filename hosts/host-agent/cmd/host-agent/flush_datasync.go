package main

// PT_CH_FLUSH_DATASYNC=1 in /etc/platinum/host.env makes Cloud Hypervisor (infra/ch/patches/0018) flush a
// raw disk's image with fdatasync(2) instead of fsync(2) when the guest flushes, as QEMU does: the image
// inode's timestamps (changed by every write) no longer force a host file system journal commit, and its
// device cache flushes, on every guest flush. What a flush must keep, it keeps: every completed write and
// the metadata needed to read it back (size, allocation, an unshared reflink extent, a punched hole).
//
// The agent passes the key through to CH unchanged (sandboxChildProcessEnv); CH reads it once per process,
// so a VM started (or restored) after the key changes flushes the new way, and a running VM keeps its
// mode. A CH without 0018 ignores the key. At start the agent says whether this host's CH acts on it.

import (
	"log"
	"os"
	"strings"
)

// chFlushDatasyncProbe is one whole string literal of CH 0018: the line a raw disk logs when its flushes
// are fdatasync. A binary holding it honours PT_CH_FLUSH_DATASYNC. flush_datasync_test.go checks the
// patch still carries it as one literal (a probe spanning two Rust literals is never found).
const chFlushDatasyncProbe = "RAW disk: a guest flush is an fdatasync of the image (PT_CH_FLUSH_DATASYNC)"

var chHasFlushDatasync = func() bool { return chBinaryHas(chBinary, chFlushDatasyncProbe) }

// flushDatasyncWanted reads PT_CH_FLUSH_DATASYNC as CH does: exactly "1", surrounding whitespace aside.
func flushDatasyncWanted() bool {
	return strings.TrimSpace(os.Getenv("PT_CH_FLUSH_DATASYNC")) == "1"
}

// flushDatasyncState is what this host's guest flushes are: "" when the host does not ask, "on" when it
// asks and its CH carries 0018, "off(ch cannot)" when it asks and its CH does not.
func flushDatasyncState() string {
	switch {
	case !flushDatasyncWanted():
		return ""
	case !chHasFlushDatasync():
		return "off(ch cannot)"
	default:
		return "on"
	}
}

// reportFlushDatasync logs flushDatasyncState once per agent start, for a host that asks.
func reportFlushDatasync() {
	switch st := flushDatasyncState(); st {
	case "":
	case "on":
		log.Printf("[host-agent] flush-datasync on: guest flushes of raw disks are fdatasync (PT_CH_FLUSH_DATASYNC=1, CH 0018 in %s)", chBinary)
	default:
		log.Printf("[host-agent] flush-datasync %s: PT_CH_FLUSH_DATASYNC=1 but %s lacks CH patch 0018, so guest flushes stay fsync", st, chBinary)
	}
}
