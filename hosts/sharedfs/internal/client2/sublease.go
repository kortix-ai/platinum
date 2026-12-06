package client2

// Subleases: the host's guest file server (host-agent nodefs, serving this
// mount into sandboxes) lends a directory lease this mount holds on to a
// guest, whose relay then answers some lookups itself
// (nodefswire.FeatureDirLease). A remote client changes nothing in the
// subtree until this mount releases its lease at metad, so the server only
// needs to know when that is about to happen, and this mount must not
// release before the guest has stopped.
//
// The server asks, as root, with getxattr(dir, SubleaseXattr) on a dir in
// the subtree:
//
//   - "ok <key> <n>": the lease covering dir is held and in use. This
//     mount will not release it at metad before subleaseTerm from now,
//     unless the server lets go first (setxattr(any dir, SubleaseXattr,
//     "release <key> <n>")). key names the lease (dir and generation); n
//     numbers the terms given on it, and a release covers the terms up to
//     its n only, so one the server decided on before a later term was
//     given leaves that term standing.
//   - "recall <key>": the lease is being released (a recall, or this mount
//     is done with it). Nothing is extended; the release waits for the
//     server's "release" or for the term given last to run out.
//   - ENODATA: no lease covers dir, or it is too close to its fence: a
//     term is given only when it ends well before metad could give the
//     subtree to anyone else (renewedAt + TTL), so a lease lost without a
//     release (a partition) never leaves a guest relying on it.
//
// The server asks again every few tens of milliseconds while a guest holds
// a lease on the subtree, so a recall waits for it about that long.
//
// Only root may use the name (the trusted namespace), and the guests' file
// server passes only user.* names through: a guest cannot take one.

import (
	"fmt"
	"syscall"
	"time"
)

// SubleaseXattr is the name the host's guest file server asks with.
const SubleaseXattr = "trusted.ptsfs.sublease"

// subleaseTerm is how long one "ok" holds the lease here.
const subleaseTerm = 2 * time.Second

func (l *lease) subKey() string { return fmt.Sprintf("%d.%d", l.dir, l.gen) }

// sublease answers getxattr(ino, SubleaseXattr).
func (c *Client) sublease(ino uint64) ([]byte, syscall.Errno) {
	l := c.leaseFor(ino)
	if l == nil {
		return nil, syscall.ENODATA
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.finished || l.lost {
		return nil, syscall.ENODATA
	}
	if !l.active {
		return []byte("recall " + l.subKey()), 0
	}
	now := time.Now()
	// metad keeps everyone else out until renewedAt + TTL (fenceAfter);
	// stop a fifth of the TTL short of it.
	if c.testNoFence || now.Add(subleaseTerm).Before(l.renewedAt.Add(l.ttl-l.ttl/5)) {
		if u := now.Add(subleaseTerm); u.After(l.subUntil) {
			l.subUntil = u
		}
		c.stats.subleases.Add(1)
		l.subSeq++
		return []byte(fmt.Sprintf("ok %s %d", l.subKey(), l.subSeq)), 0
	}
	return nil, syscall.ENODATA
}

// subleaseRelease answers setxattr(ino, SubleaseXattr, "release <key>"):
// the server no longer relies on the lease key names. ino may be any
// directory of the mount: the one the server asked about may be gone (a
// tree removal is often what recalled the lease).
func (c *Client) subleaseRelease(ino uint64, v []byte) syscall.Errno {
	var key string
	var seq uint64
	if n, err := fmt.Sscanf(string(v), "release %s %d", &key, &seq); n != 2 || err != nil {
		return syscall.EINVAL
	}
	for _, l := range c.allLeases() {
		l.mu.Lock()
		if l.subKey() == key && seq >= l.subSeq {
			l.subUntil = time.Time{}
			l.cond.Broadcast()
		}
		l.mu.Unlock()
	}
	return 0
}

// subleaseWait holds a release until no sublease rests on l (the server
// let go, or the term it got last ran out). l.mu held.
func (l *lease) subleaseWait() {
	for !l.subUntil.IsZero() && time.Now().Before(l.subUntil) {
		l.waitUntil(l.subUntil)
	}
}
