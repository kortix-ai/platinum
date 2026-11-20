package fileapi

// Restore: make a path of the volume (or the whole volume) what it was at
// a stamp, through the volume's writer client, as ordinary writes that
// every live mount sees as it sees another mount's.
//
// Both trees are walked side by side, the earlier one in a time-travel
// session at the stamp and the current one in a live session, and only the
// differences are written: a name that did not exist then is removed, one
// that is missing is created, a file whose content differs is published
// with the earlier version's chunk list. No chunk is read or uploaded: the
// publish names chunks the store already holds (and small files' blob
// rows), so a restore costs metadata only, whatever the files' sizes. Mode
// and modification time are restored too; a file that was hard-linked comes
// back as one file per name (sharing its chunks); extended attributes and
// special files (fifos, devices) are left as they are.
//
// It is not one transaction: a mount reading the tree during a restore can
// see part of it done. When it returns, the path is the earlier tree.

import (
	"sync"
	"syscall"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type RestoreResult struct {
	Stamp     string `json:"stamp"` // the volume's head after the restore
	Created   int    `json:"created"`
	Updated   int    `json:"updated"`
	Removed   int    `json:"removed"`
	Unchanged int    `json:"unchanged"`
	Skipped   int    `json:"skipped"` // special files
	// Chunks: chunk names republished (referenced, never copied); Bytes:
	// the logical bytes of the files republished.
	Chunks int64 `json:"chunks_referenced"`
	Bytes  int64 `json:"bytes_referenced"`
}

var restoreLocks sync.Map // vol -> *sync.Mutex

type restorer struct {
	old, live *sess
	c         *client2.Client
	res       RestoreResult
}

func (a *API) restore(vol string, parts []string, at string) (*RestoreResult, error) {
	mu, _ := restoreLocks.LoadOrStore(vol, &sync.Mutex{})
	mu.(*sync.Mutex).Lock()
	defer mu.(*sync.Mutex).Unlock()
	old, err := dial(a.cfg.Metad, vol, at)
	if err != nil {
		if err == errNoVolume {
			return nil, aerr(404, "path_not_found", "the volume has no such version")
		}
		return nil, err
	}
	defer old.close()
	live, err := dial(a.cfg.Metad, vol, "")
	if err != nil {
		return nil, err
	}
	defer live.close()
	c, release, err := a.acquire(vol)
	if err != nil {
		return nil, err
	}
	defer release()
	x := &restorer{old: old, live: live, c: c}
	if len(parts) == 0 {
		if err := x.dir(wire2.RootIno, wire2.RootIno, ""); err != nil {
			return nil, err
		}
	} else {
		for _, n := range parts {
			if hidden(n) {
				return nil, aerr(400, "bad_request", "the path names a reserved file")
			}
		}
		oparent, err := old.resolve(parts[:len(parts)-1])
		var oin *wire2.Inode
		name := parts[len(parts)-1]
		switch {
		case err == nil && oparent.Type == "d":
			if oin, err = old.lookup(oparent.Ino, name); err != nil && errnoOf(err) != wire2.ENOENT {
				return nil, err
			}
		case err != nil && errnoOf(err) != wire2.ENOENT && errnoOf(err) != wire2.ENOTDIR:
			return nil, err
		}
		lparent := uint64(0)
		if oin != nil {
			// the path existed: its parent folders are made if missing
			if lparent, err = dirOf(c, parts[:len(parts)-1], true); err != nil {
				return nil, err
			}
		} else if lparent, err = dirOf(c, parts[:len(parts)-1], false); err != nil {
			// neither then nor now: nothing to do
			if ae, ok := err.(*apiError); ok && ae.code == "path_not_found" {
				return x.done(vol, a)
			}
			return nil, err
		}
		lin, err := live.lookup(lparent, name)
		if err != nil && errnoOf(err) != wire2.ENOENT {
			return nil, err
		}
		var op uint64
		if oparent != nil {
			op = oparent.Ino
		}
		if err := x.apply(oin, op, lparent, name, lin, joinPath(parts)); err != nil {
			return nil, err
		}
	}
	return x.done(vol, a)
}

func (x *restorer) done(vol string, a *API) (*RestoreResult, error) {
	h, err := a.head(vol)
	if err != nil {
		return nil, err
	}
	x.res.Stamp = h
	return &x.res, nil
}

// listAll: every entry of dir in session s (hidden names left out).
func listAll(s *sess, dir uint64) (map[string]*wire2.Inode, []string, error) {
	out := map[string]*wire2.Inode{}
	var order []string
	cur := ""
	for {
		ds, ins, next, err := s.readdir(dir, cur, 1000)
		if err != nil {
			return nil, nil, err
		}
		for i, d := range ds {
			if hidden(d.Name) || ins[i] == nil {
				continue
			}
			out[d.Name] = ins[i]
			order = append(order, d.Name)
		}
		if next == "" {
			return out, order, nil
		}
		cur = next
	}
}

// dir makes the live dir lino hold what the earlier dir oino held.
func (x *restorer) dir(oino, lino uint64, path string) error {
	olds, order, err := listAll(x.old, oino)
	if err != nil {
		return err
	}
	lives, lorder, err := listAll(x.live, lino)
	if err != nil {
		return err
	}
	for _, n := range lorder {
		if _, ok := olds[n]; !ok {
			if err := x.remove(lives[n], lino, n, path+"/"+n); err != nil {
				return err
			}
		}
	}
	for _, n := range order {
		if err := x.apply(olds[n], oino, lino, n, lives[n], path+"/"+n); err != nil {
			return err
		}
	}
	return nil
}

func (x *restorer) remove(in *wire2.Inode, parent uint64, name, path string) error {
	x.res.Removed++
	if in.Type == "d" {
		if err := removeTree(x.c, in.Ino, path); err != nil {
			return err
		}
		if e := x.c.LibRmdir(parent, name); e != 0 && !isErr(e, wire2.ENOENT, syscall.ENOENT) {
			return errnoError(e, path)
		}
		return nil
	}
	if e := x.c.LibUnlink(parent, name); e != 0 && !isErr(e, wire2.ENOENT, syscall.ENOENT) {
		return errnoError(e, path)
	}
	return nil
}

// sameContent: the two versions hold the same bytes (without reading them).
func sameContent(a, b *wire2.Inode) bool {
	if a.Size != b.Size || a.NChunks != b.NChunks {
		return false
	}
	switch {
	case a.Ino == b.Ino && a.Ver == b.Ver:
		return true
	case a.NChunks == 0:
		return string(a.Inline) == string(b.Inline) && int64(len(a.Inline)) == a.Size
	case a.NChunks == 1 && a.C1 != "":
		return a.C1 == b.C1
	case a.LR != "":
		return a.LR == b.LR
	}
	return false
}

// apply makes parent/name (live: its current inode or nil) what old was
// (nil: absent). oparent: old's parent in the earlier tree.
func (x *restorer) apply(old *wire2.Inode, oparent, parent uint64, name string, live *wire2.Inode, path string) error {
	if old == nil {
		if live != nil {
			return x.remove(live, parent, name, path)
		}
		return nil
	}
	if old.Type != "d" && old.Type != "f" && old.Type != "l" {
		x.res.Skipped++
		return nil
	}
	if live != nil && (live.Type != old.Type || (old.Type == "l" && live.Target != old.Target)) {
		if err := x.remove(live, parent, name, path); err != nil {
			return err
		}
		x.res.Removed-- // replaced, counted as created below
		live = nil
	}
	var ino uint64
	dirty := false // a folder whose entries this restore changed
	switch old.Type {
	case "l":
		if live != nil {
			x.res.Unchanged++
			return nil
		}
		if _, e := x.c.LibSymlink(parent, name, old.Target); e != 0 {
			return errnoError(e, path)
		}
		x.res.Created++
		return nil
	case "d":
		if live != nil {
			ino = live.Ino
		} else {
			n, e := x.c.LibMkdir(parent, name)
			if e != 0 {
				return errnoError(e, path)
			}
			ino = n
			x.res.Created++
		}
		before := x.res.Created + x.res.Updated + x.res.Removed
		if err := x.dir(old.Ino, ino, path); err != nil {
			return err
		}
		dirty = x.res.Created+x.res.Updated+x.res.Removed != before
		if live != nil {
			x.res.Unchanged++
		}
	case "f":
		if old.NChunks == 0 && int64(len(old.Inline)) != old.Size {
			// a listing may carry an inode without its inline bytes
			full, err := x.old.lookup(oparent, name)
			if err != nil {
				return err
			}
			old = full
		}
		switch {
		case live == nil:
			n, e := x.c.LibCreate(parent, name, old.Mode)
			if e != 0 {
				return errnoError(e, path)
			}
			ino = n
			x.res.Created++
		case sameContent(old, live):
			ino = live.Ino
			x.res.Unchanged++
		default:
			ino = live.Ino
			x.res.Updated++
		}
		if live == nil || !sameContent(old, live) {
			var chunks []string
			var data []byte
			if old.NChunks == 0 {
				data = old.Inline
				if data == nil {
					data = []byte{}
				}
			} else {
				cs, err := x.old.chunkList(old)
				if err != nil {
					return err
				}
				chunks = cs
				x.res.Chunks += int64(len(cs))
			}
			x.res.Bytes += old.Size
			in, e := x.c.LibPublishList(ino, old.Size, old.Mtime, chunks, data)
			if e != 0 {
				return errnoError(e, path)
			}
			live = in
		}
	}
	// mode and modification time (a folder's after its entries changed)
	var set uint32
	if live == nil || live.Mode != old.Mode {
		set |= wire2.SetMode
	}
	if live == nil || live.Mtime != old.Mtime || dirty {
		set |= wire2.SetMtime
	}
	if set != 0 {
		if _, e := x.c.LibSetattr(ino, set, old.Mode, old.Mtime); e != 0 {
			return errnoError(e, path)
		}
	}
	return nil
}
