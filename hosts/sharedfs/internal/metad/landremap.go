package metad

import (
	"errors"
	"fmt"
	"sort"
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Renumbering on land, for forks made before family allocation (volRec
// FamIno false). Such a fork started its own inode counter at its parent's
// counter + 2^24 without moving the parent's, so sibling forks of one parent
// handed out the same numbers. Landing them one after the other wrote the
// second one's new inodes over the first's.
//
// Every inode such a child created (absent from the parent at the fork
// stamp) gets a fresh number from the parent's family counter; the map is
// kept in the parent, ("lmap", child, child ino) -> parent ino, so a re-run
// or a later land of the same child reuses it. Each change is rewritten into
// the parent's numbering before conflicts are compared: the keys of inode,
// parent-pointer and xattr rows, the inode record's own number, a parent
// pointer's directory, a dentry's directory and target. The child's chunk
// rows are read at the child's number (landChange.cino) and written at the
// parent's. The child itself is untouched: its clients, handles and history
// keep the child's numbers; the parent and its time travel only ever see
// the new ones.

func (k *keys) lmapPre(child string) []byte          { return cat(k.p, pack("lmap", child)) }
func (k *keys) lmap(child string, ino uint64) []byte { return cat(k.p, pack("lmap", child, ino)) }

const lmapBatch = 2000

// testNoRemap: land keeps every number (tests: the behaviour before renumbering).
var testNoRemap bool

// landRemap rewrites a pre-family child's changes into the parent's
// numbering. alloc false (a dry run): an inode with no map row yet gets a
// provisional number above every real one, nothing is written, and ok is
// false (the result must not be reused by an apply).
func (v *Volume) landRemap(cv *Volume, fork []byte, changes []landChange, alloc bool) (out []landChange, ok bool, err error) {
	// the inodes the child has rows for, and which of them the parent had
	// at the fork (those keep their numbers)
	seen := map[uint64]bool{}
	var inos []uint64
	for _, ch := range changes {
		if ch.key.kind != 'd' && !seen[ch.key.ino] {
			seen[ch.key.ino] = true
			inos = append(inos, ch.key.ino)
		}
	}
	sort.Slice(inos, func(i, j int) bool { return inos[i] < inos[j] })
	created := map[uint64]bool{}
	for off := 0; off < len(inos); off += 500 {
		part := inos[off:min(off+500, len(inos))]
		r, err := v.srv.kv.Read(func(tx Tx) (any, error) {
			base := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, at: fork}
			fs := make([]*vfut, len(part))
			for i, ino := range part {
				fs[i] = base.vget(kI, ino)
			}
			var c []uint64
			for i, f := range fs {
				if b := must(f); (b == nil || isTomb(b)) && part[i] != wire2.RootIno {
					c = append(c, part[i])
				}
			}
			return c, nil
		})
		if err != nil {
			return nil, false, fmt.Errorf("fork-time inodes: %w", err)
		}
		for _, ino := range r.([]uint64) {
			created[ino] = true
		}
	}
	if len(created) == 0 {
		return changes, true, nil
	}
	// the map so far
	m := map[uint64]uint64{}
	pre := v.k.lmapPre(cv.name)
	b, e := prefixRange(pre)
	for {
		r, err := v.srv.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, e, 5000)), nil })
		if err != nil {
			return nil, false, fmt.Errorf("read inode map: %w", err)
		}
		kvs := r.([]KVPair)
		for _, kv := range kvs {
			if ino, _, err := decodeInt(kv.Key[len(pre):]); err == nil {
				m[ino] = uint64(leInt(kv.Value))
			}
		}
		if len(kvs) < 5000 {
			break
		}
		b = cat(kvs[len(kvs)-1].Key, []byte{0x00})
	}
	if alloc { // the land holds the parent's and the child's root leases
		if err := v.lmapTrim(cv, changes, m); err != nil {
			return nil, false, err
		}
	}
	// inodes this child landed before renumbering existed keep their number
	ident, err := v.landedBeforeRemap(changes, created, m)
	if err != nil {
		return nil, false, err
	}
	for ino := range ident {
		m[ino] = ino
	}
	// numbers for live created inodes without one (a deleted one needs
	// none unless an earlier land already gave it one)
	live := map[uint64]bool{}
	for _, ch := range changes {
		if ch.key.kind == 'i' && created[ch.key.ino] && !isTomb(ch.theirs) {
			live[ch.key.ino] = true
		}
	}
	var need []uint64
	for _, ino := range inos {
		if live[ino] && m[ino] == 0 {
			need = append(need, ino)
		}
	}
	if alloc && len(ident) > 0 {
		ids := make([]uint64, 0, len(ident))
		for ino := range ident {
			ids = append(ids, ino)
		}
		sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
		for off := 0; off < len(ids); off += lmapBatch {
			part := ids[off:min(off+lmapBatch, len(ids))]
			if _, _, _, err := v.srv.kv.Update(func(tx Tx) (any, error) {
				for _, ino := range part {
					tx.Set(v.k.lmap(cv.name, ino), leBytes(int64(ino)))
				}
				return nil, nil
			}); err != nil {
				return nil, false, fmt.Errorf("record inodes landed before renumbering: %w", err)
			}
		}
		landMigrated.Add(int64(len(ids)))
	}
	ok = len(ident) == 0 || alloc // a dry run did not record them: its result is not reused
	if !alloc && len(need) > 0 {
		ok = false
		for i, ino := range need {
			m[ino] = 1<<62 + uint64(i)
		}
		need = nil
	}
	for off := 0; off < len(need); off += lmapBatch {
		part := need[off:min(off+lmapBatch, len(need))]
		r, _, _, err := v.srv.kv.Update(func(tx Tx) (any, error) {
			first, err := v.allocInos(tx, uint64(len(part)))
			if err != nil {
				return nil, err
			}
			for i, ino := range part {
				tx.Set(v.k.lmap(cv.name, ino), leBytes(int64(first+uint64(i))))
			}
			return first, nil
		})
		if err != nil {
			return nil, false, fmt.Errorf("allocate inode numbers: %w", err)
		}
		for i, ino := range part {
			m[ino] = r.(uint64) + uint64(i)
		}
	}
	// rewrite: an inode the child created has its parent number, or (deleted
	// and never landed) no row in the parent at all
	mp := func(ino uint64) (uint64, bool) {
		if !created[ino] {
			return ino, true
		}
		n, ok := m[ino]
		return n, ok
	}
	out = make([]landChange, 0, len(changes))
	for _, ch := range changes {
		switch ch.key.kind {
		case 'i', 'p', 'x':
			n, keep := mp(ch.key.ino)
			if !keep {
				continue
			}
			if n != ch.key.ino {
				ch.cino = ch.key.ino
				ch.key.ino = n
			}
			switch {
			case isTomb(ch.theirs):
			case ch.key.kind == 'i' && ch.cino != 0:
				in, err := decInode(ch.theirs)
				if err != nil || in == nil {
					return nil, false, fmt.Errorf("child inode %d: %v", ch.cino, err)
				}
				in.Ino = n
				ch.theirs = encInode(in)
			case ch.key.kind == 'p':
				if d, keep := mp(uint64(leInt(ch.theirs))); keep {
					ch.theirs = leBytes(int64(d))
				} else {
					ch.theirs = leBytes(0) // its directory never reaches the parent: unknown
				}
			}
		case 'd':
			p, keep := mp(ch.key.p)
			if !keep {
				continue
			}
			ch.key.p = p
			if !isTomb(ch.theirs) {
				ino, typ, err := decDent(ch.theirs)
				if err != nil {
					return nil, false, fmt.Errorf("child dentry %q: %v", ch.key.name, err)
				}
				n, keep := mp(ino)
				if !keep {
					continue
				}
				ch.theirs = encDent(n, typ)
			}
		}
		out = append(out, ch)
	}
	return out, ok, nil
}

// landMigrated counts inodes recognised as landed before renumbering
// (identity rows written).
var landMigrated atomic.Int64

// landedBeforeRemap finds the inodes a pre-family child created that it
// had ALREADY landed before renumbering existed: that land wrote them into
// the parent under the child's own numbers. Renumbering them now would land
// a second copy under a fresh number and leave the first one in the parent
// without a name (with the parent's own edits to it since: unreachable),
// and a delete of one in the child would never reach the parent. They keep
// their number instead (identity rows in the map: migrated forward on this
// first land with renumbering), so the land compares and merges them as any
// other key (a parent edit since is a conflict for the policy).
//
// Evidence that the parent's inode n is this child's: n is a number the
// child created (absent from the parent at the fork), it is live in the
// parent now, and the parent names it at a path the child has a dentry row
// for (live or deleted since): (dir as the parent numbers it, name) -> n.
// Directories are resolved top-down (a dir recognised this way maps the
// child's dentries under it). A number the parent holds at no such path is
// not taken (a sibling's colliding inode from the same old era stays the
// sibling's; the child's file gets a fresh number, as before).
func (v *Volume) landedBeforeRemap(changes []landChange, created map[uint64]bool, m map[uint64]uint64) (map[uint64]bool, error) {
	var cand []uint64
	for ino := range created {
		if m[ino] == 0 {
			cand = append(cand, ino)
		}
	}
	if len(cand) == 0 {
		return nil, nil
	}
	sort.Slice(cand, func(i, j int) bool { return cand[i] < cand[j] })
	liveNow := map[uint64]bool{}
	for off := 0; off < len(cand); off += 500 {
		part := cand[off:min(off+500, len(cand))]
		r, err := v.srv.kv.Read(func(tx Tx) (any, error) {
			c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}}
			fs := make([]*vfut, len(part))
			for i, ino := range part {
				fs[i] = c.vget(kI, ino)
			}
			var out []uint64
			for i, f := range fs {
				if must(f) != nil {
					out = append(out, part[i])
				}
			}
			return out, nil
		})
		if err != nil {
			return nil, fmt.Errorf("parent inodes landed before renumbering: %w", err)
		}
		for _, ino := range r.([]uint64) {
			liveNow[ino] = true
		}
	}
	if len(liveNow) == 0 {
		return nil, nil
	}
	ident := map[uint64]bool{}
	pmap := func(d uint64) (uint64, bool) {
		switch {
		case !created[d]:
			return d, true
		case ident[d]:
			return d, true
		case m[d] != 0:
			return m[d], true
		}
		return 0, false
	}
	type dk struct {
		p    uint64
		name string
	}
	type ask struct {
		dk
		want uint64 // the child's live dentry target (0: deleted in the child)
	}
	// the child's own inode rows: type, or "" for a delete
	ctype := map[uint64]string{}
	for _, ch := range changes {
		if ch.key.kind == 'i' && created[ch.key.ino] {
			if in, _ := decInode(ch.theirs); in != nil && !isTomb(ch.theirs) {
				ctype[ch.key.ino] = in.Type
			} else {
				ctype[ch.key.ino] = ""
			}
		}
	}
	type dhit struct {
		ino uint64
		typ string
	}
	tried := map[dk]bool{}
	for {
		var asks []ask
		for _, ch := range changes {
			if ch.key.kind != 'd' {
				continue
			}
			p, ok := pmap(ch.key.p)
			k := dk{p, ch.key.name}
			if !ok || tried[k] {
				continue
			}
			tried[k] = true
			a := ask{dk: k}
			if !isTomb(ch.theirs) {
				if ino, _, err := decDent(ch.theirs); err == nil {
					a.want = ino
				}
			}
			asks = append(asks, a)
		}
		if len(asks) == 0 {
			return ident, nil
		}
		grew := false
		for off := 0; off < len(asks); off += 500 {
			part := asks[off:min(off+500, len(asks))]
			r, err := v.srv.kv.Read(func(tx Tx) (any, error) {
				c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}}
				fs := make([]*vfut, len(part))
				for i, a := range part {
					fs[i] = c.vget(kD, a.p, a.name)
				}
				out := make([]dhit, len(part))
				for i, f := range fs {
					if b := must(f); b != nil {
						if ino, typ, err := decDent(b); err == nil {
							out[i] = dhit{ino, typ}
						}
					}
				}
				return out, nil
			})
			if err != nil {
				return nil, fmt.Errorf("parent names of inodes landed before renumbering: %w", err)
			}
			for i, h := range r.([]dhit) {
				a := part[i]
				switch {
				case !liveNow[h.ino] || ident[h.ino]:
				case a.want != 0 && a.want != h.ino:
					// the child names another inode here (it replaced the
					// file): the parent's is the child's old one only if
					// the child deleted that one
					if ctype[h.ino] == "" {
						ident[h.ino], grew = true, true
					}
				case ctype[h.ino] == "" || ctype[h.ino] == h.typ:
					ident[h.ino], grew = true, true
				}
			}
		}
		if !grew {
			return ident, nil
		}
	}
}

// ---- map cleanup ----
//
// A row (child, c) -> p is needed while c can still appear in a land of
// that child with something to do in the parent. It cannot once both hold:
//   - c is not live in the child (deleted, or its row gone): inode numbers
//     are never handed out twice, and a deleted inode stays deleted (an
//     open handle keeps it live, unlinked, until its last close; a client
//     journal replays its ops into the child under their request ids, and a
//     committed op is never applied again), so the child's row for c is a
//     delete from now on, or nothing;
//   - p is not live in the parent: that delete has nothing left to remove
//     (an open handle in the parent keeps p live too).
// Then a later land's change for c is a no-op with the row or without it
// (without it, it is dropped as for any inode that never reached the
// parent). lmapTrim removes such rows at a land with renumbering, which
// holds both volumes' root leases (no other land of this child runs), each
// in a transaction that reads p (a concurrent write to p aborts it): safe
// across metad restarts, a crash only leaves rows for the next land.
// Every row of a child that no longer exists (deleted, or a re-created
// volume of that name, which is a family fork and never reads the map) is
// removed by GC (sweepLandMaps).

var lmapTrimmed atomic.Int64

func (v *Volume) lmapTrim(cv *Volume, changes []landChange, m map[uint64]uint64) error {
	liveC := map[uint64]bool{}
	for _, ch := range changes {
		if ch.key.kind == 'i' && !isTomb(ch.theirs) {
			liveC[ch.key.ino] = true
		}
	}
	var dead []uint64
	for c := range m {
		if !liveC[c] {
			dead = append(dead, c)
		}
	}
	sort.Slice(dead, func(i, j int) bool { return dead[i] < dead[j] })
	for off := 0; off < len(dead); off += 500 {
		part := dead[off:min(off+500, len(dead))]
		r, _, _, err := v.srv.kv.Update(func(tx Tx) (any, error) {
			c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}}
			fs := make([]*vfut, len(part))
			for i, ci := range part {
				fs[i] = c.vget(kI, m[ci])
			}
			var gone []uint64
			for i, f := range fs {
				if must(f) == nil {
					tx.Clear(v.k.lmap(cv.name, part[i]))
					gone = append(gone, part[i])
				}
			}
			return gone, nil
		})
		if err != nil {
			return fmt.Errorf("trim inode map: %w", err)
		}
		for _, c := range r.([]uint64) {
			delete(m, c)
		}
		lmapTrimmed.Add(int64(len(r.([]uint64))))
	}
	return nil
}

// sweepLandMaps (GC): removes the map rows of every child of vol that no
// longer is a pre-family fork of it. Returns the children swept.
func sweepLandMaps(kv KV, prefix string, k *keys, vol string) (int, error) {
	pre := cat(k.p, pack("lmap"))
	b, e := prefixRange(pre)
	n := 0
	for {
		// the next child with rows: one row, then skip past its prefix
		r, err := kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, e, 1)), nil })
		if err != nil {
			return n, err
		}
		kvs := r.([]KVPair)
		if len(kvs) == 0 {
			return n, nil
		}
		child, _, err := decodeStr(kvs[0].Key[len(pre):])
		if err != nil {
			return n, fmt.Errorf("lmap row %x: %v", kvs[0].Key, err)
		}
		cb, ce := prefixRange(k.lmapPre(child))
		swept, _, _, err := kv.Update(func(tx Tx) (any, error) {
			ck, err := volKeysTx(tx, prefix, child, false)
			if err == nil {
				if rec, err := readVolRec(tx, ck); err != nil {
					return nil, err
				} else if rec != nil && rec.Parent == vol && !rec.FamIno {
					return false, nil // still a pre-family fork of vol: its land needs them
				}
			} else if !errors.Is(err, errNoVolume) {
				return nil, err
			}
			tx.ClearRange(cb, ce)
			return true, nil
		})
		if err != nil {
			return n, err
		}
		if swept == true {
			n++
		}
		b = ce
	}
}
