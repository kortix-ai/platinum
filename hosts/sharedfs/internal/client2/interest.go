package client2

import "github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"

// interestSnapshot: every record this mount may hold (cached attrs, open
// files, kernel nodes) and every dir whose dentries or listing it may hold,
// plus everything named by an event received but not yet applied. A hostd
// filters this client's stream to events touching these (wire2/mux.go), so
// they are sent on every connect: a new or restarted hostd then knows the
// whole cache. The pending events are read first: an event leaves the queue
// only after it is applied (c.applying), so nothing falls between the scans.
func (c *Client) interestSnapshot() (attrs, dirs []uint64) {
	a := map[uint64]struct{}{wire2.RootIno: {}}
	d := map[uint64]struct{}{}
	add := func(m map[uint64]struct{}, k uint64) {
		if k != 0 {
			m[k] = struct{}{}
		}
	}
	c.emu.Lock()
	for _, q := range [][]wire2.Events{c.evq, c.applying} {
		for _, es := range q {
			for i := range es.Events {
				e := &es.Events[i]
				add(d, e.Parent)
				add(d, e.Parent2)
				add(a, e.Ino)
				add(a, e.Ino2)
				if e.Inode != nil {
					add(a, e.Inode.Ino)
					if e.Kind == wire2.EvMkdir {
						add(d, e.Inode.Ino)
					}
				}
			}
		}
	}
	c.emu.Unlock()
	c.mu.Lock()
	for k := range c.inodes {
		add(a, k)
	}
	for k := range c.dirs {
		add(d, k)
	}
	for k := range c.files {
		add(a, k)
	}
	for k := range c.knodes {
		add(a, k) // the kernel may hold attrs and dentries under any node
		add(d, k)
	}
	c.mu.Unlock()
	for k := range a {
		attrs = append(attrs, k)
	}
	for k := range d {
		dirs = append(dirs, k)
	}
	return attrs, dirs
}
