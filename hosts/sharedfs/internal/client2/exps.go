package client2

// Kernel-interface experiments (fastfuse branch only). Each name turns one
// change on; `-x all` turns on the default set (expDefaults). Kept as
// switches only so each change's contribution can be measured on its own.
// The names in expOn are on in every mount unless removed (`-x -wbehind`).
//
//	noflush    FOPEN_NOFLUSH on read-only opens, and on write opens whose
//	           publish can wait for RELEASE (under a lease)
//	killpriv   negotiate HANDLE_KILLPRIV_V2: the kernel asks
//	           security.capability once per inode instead of once per write;
//	           the daemon clears suid/sgid itself (killpriv.go)
//	noxattr    answer getxattr ENOSYS: the kernel never asks again (drops
//	           user.* xattrs: contract change, measured only)
//	symlinks   FUSE_CACHE_SYMLINKS
//	leasettl   lease-long (24 h) kernel entry/attr TTLs for loaded leased dirs,
//	           with exact invalidation when the lease ends
//	memfile    small files live in memory, no local cache file per file
//	nodefperm  no default_permissions: the daemon checks permissions
//	cfr        copy_file_range done in the daemon (a chunk-list clone when
//	           both files are shared)
//	rmtree     (on by default) rm -rf collapses into one trash rename per
//	           directory; metad reclaims the trash in the background
//	mmapjournal lease journals are written by copying into a MAP_SHARED
//	           mapping of the file (same crash guarantee, no write(2) per op)
//	wbehind    (on by default) a 1 MiB chunk completed by a write is hashed and
//	           stored in the background; the publish (close/fsync) only waits
//	           for those in flight
//	gc400      GOGC 400 for the daemon
//	noopendir  FUSE_NO_OPENDIR_SUPPORT (go-fuse patch): no OPENDIR/RELEASEDIR
//	           round trips; the kernel caches every listing, invalidated by
//	           our own ops (iversion), pushed remote changes and the dir's
//	           mtime (auto_inval_data)
//	spin       the FUSE reader spins 20 µs on a non-blocking fd before
//	           blocking (go-fuse patch SpinRead): no vCPU halt + IPI per request
//	trackfast  per-op counters without a map lookup or allocation
//	pubfault   fault injection for tests: while <cache>/pubfault exists,
//	           every publish fails EIO before it sends anything

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// expOn: on unless the mount's -x removes them.
var expOn = []string{"wbehind", "rmtree"}

var expAll = []string{"noflush", "killpriv", "symlinks", "leasettl", "memfile", "gc400", "cfr", "rmtree", "mmapjournal", "nodefperm", "noopendir"}

type expSet struct {
	once sync.Once
	m    map[string]bool
}

func (c *Client) exp(name string) bool {
	c.exps.once.Do(func() {
		c.exps.m = map[string]bool{}
		for _, a := range expOn {
			c.exps.m[a] = true
		}
		for _, x := range strings.Split(c.cfg.Exp, ",") {
			x = strings.TrimSpace(x)
			switch {
			case x == "":
			case x == "all":
				for _, a := range expAll {
					c.exps.m[a] = true
				}
			case strings.HasPrefix(x, "-"):
				delete(c.exps.m, x[1:])
			default:
				c.exps.m[x] = true
			}
		}
	})
	return c.exps.m[name]
}

// ExpNames: the experiments in effect (for the mount log).
func (c *Client) ExpNames() []string {
	c.exp("")
	var out []string
	for k := range c.exps.m {
		out = append(out, k)
	}
	return out
}

// FUSE_HANDLE_KILLPRIV_V2, FUSE_NO_OPENDIR_SUPPORT (go-fuse defines them
// for Linux only)
const (
	capHandleKillprivV2 = 1 << 28
	capNoOpendirSupport = 1 << 24
)

// pubFault: the pubfault experiment is on and its file exists.
func (c *Client) pubFault() bool {
	if !c.exp("pubfault") {
		return false
	}
	_, err := os.Stat(filepath.Join(c.cfg.Cache, "pubfault"))
	return err == nil
}
