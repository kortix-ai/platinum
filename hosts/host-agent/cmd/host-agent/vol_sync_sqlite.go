package main

import (
	"context"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Drive sync of SQLite databases (see volimg/sqlitefam.go). A database and
// its -wal and -journal reach the guest as one guarded set, never file by
// file, and in an order where every intermediate state is a whole database:
// the old sidecars go first (the database alone is its last checkpoint),
// then the database, then the new sidecars. A reader that opens it
// meanwhile sees an older database or the new one, never a mix it would
// checkpoint into the file. The set is applied only if every member is
// still what the guest committed: a guest writing the database keeps its
// own (its next commit and the merge decide). "-shm" is never written or
// removed: the guest's connections map it, and SQLite rebuilds it.

// volSQLiteFam is one database among a sync's changes: its database, -wal
// and -journal entries in the guest's commit (m) and in head (h).
type volSQLiteFam struct {
	key  string
	m, h [3]*volimg.Entry
}

type volSQLiteFams map[string]*volSQLiteFam

// has reports whether p is a member of one of the databases (-shm too).
func (f volSQLiteFams) has(p string) bool {
	if f[p] != nil {
		return true
	}
	db, ok := volimg.SQLiteSidecar(p)
	return ok && f[db] != nil
}

// volSQLiteFamilies finds the databases among changes (M to head): a changed
// sidecar, or a changed file with a -wal or -journal beside it in M or head.
// The database file must exist on one side and every member present on
// either side must be a regular file; anything else syncs per file.
func volSQLiteFamilies(ctx context.Context, mIdx, hIdx *volimg.Index, changes []volimg.Change) (volSQLiteFams, error) {
	cand := map[string]bool{}
	for _, ch := range changes {
		if db, ok := volimg.SQLiteSidecar(ch.Path); ok {
			cand[db] = true
			continue
		}
		e := ch.M
		if e == nil {
			e = ch.B
		}
		if e == nil || e.Type != volimg.TypeFile || cand[ch.Path] {
			continue
		}
		for _, s := range []string{"-wal", "-journal"} {
			_, inM, err := mIdx.Lookup(ctx, ch.Path+s)
			if err != nil {
				return nil, err
			}
			_, inH, err := hIdx.Lookup(ctx, ch.Path+s)
			if err != nil {
				return nil, err
			}
			if inM || inH {
				cand[ch.Path] = true
				break
			}
		}
	}
	out := volSQLiteFams{}
next:
	for k := range cand {
		if k == "" || !volimg.ValidIndexPath(k) {
			continue
		}
		f := &volSQLiteFam{key: k}
		mem := volimg.SQLiteMembers(k)
		hasDB := false
		for i, p := range mem {
			me, inM, err := mIdx.Lookup(ctx, p)
			if err != nil {
				return nil, err
			}
			he, inH, err := hIdx.Lookup(ctx, p)
			if err != nil {
				return nil, err
			}
			if (inM && me.Type != volimg.TypeFile) || (inH && he.Type != volimg.TypeFile) {
				continue next
			}
			if i < 3 {
				if inM {
					f.m[i] = me
				}
				if inH {
					f.h[i] = he
				}
			}
			hasDB = hasDB || (i == 0 && (inM || inH))
		}
		if hasDB {
			out[k] = f
		}
	}
	return out, nil
}

// paths lists every member the sync must stat.
func (f volSQLiteFams) paths() []string {
	var out []string
	for k := range f {
		mem := volimg.SQLiteMembers(k)
		out = append(out, mem[:3]...)
	}
	return out
}

// split sorts the databases head removes whole (applied before the deletes,
// so their directory can go) from the rest (applied after the writes, once
// their directory exists).
func (f volSQLiteFams) split() (gone, rest []*volSQLiteFam) {
	for _, x := range f {
		if x.h == [3]*volimg.Entry{} {
			gone = append(gone, x)
		} else {
			rest = append(rest, x)
		}
	}
	sort.Slice(gone, func(i, j int) bool { return gone[i].key < gone[j].key })
	sort.Slice(rest, func(i, j int) bool { return rest[i].key < rest[j].key })
	return gone, rest
}

// volSQLiteSet is one database's guarded set: every guard must hold, then
// the acts run in order (rm path, or mv tmp over path).
type volSQLiteSet struct {
	guards [][2]string // path, expected stat line (MISSING: absent)
	acts   []volSQLiteAct
}

type volSQLiteAct struct {
	rm        bool
	path, tmp string
	vid       [16]byte // mv: head's version it writes
}

// applySQLite brings each database to head's version as one guarded set.
// body returns the reader of a head entry's content.
func (g volGuestFS) applySQLite(ctx context.Context, fams []*volSQLiteFam, locals map[string]volLocal,
	done map[string]volSyncedFile, body func(*volimg.Entry) (func(io.Writer) error, error)) (applied, kept int, adopt []vold.AdoptEntry, err error) {
	var sets []volSQLiteSet
	for _, f := range fams {
		mem := volimg.SQLiteMembers(f.key)
		var set volSQLiteSet
		var need [3]bool
		ok, todo := true, false
		for i := 0; i < 3 && ok; i++ {
			p, l, he := mem[i], locals[mem[i]], f.h[i]
			if d, hit := done[p]; hit && he != nil && d.vid == he.Vid && l.raw != "" && l.raw == d.raw {
				set.guards = append(set.guards, [2]string{p, l.raw}) // head's version already
				continue
			}
			if he == nil && !l.exists {
				set.guards = append(set.guards, [2]string{p, "MISSING"})
				continue
			}
			if !l.matches(f.m[i]) || (l.exists && l.raw == "") {
				ok = false // changed here since the commit, or not guardable
				break
			}
			exp := "MISSING"
			if l.exists {
				exp = l.raw
			}
			set.guards = append(set.guards, [2]string{p, exp})
			if he != nil && f.m[i] != nil && he.Vid == f.m[i].Vid {
				continue // the guest has head's version of this member
			}
			need[i], todo = true, true
		}
		if !ok {
			kept++
			continue
		}
		if !todo {
			continue
		}
		stage := func(i int) error {
			rd, err := body(f.h[i])
			if err != nil {
				return err
			}
			tmp, err := g.stage(ctx, mem[i], f.h[i], rd)
			if err != nil {
				return err
			}
			set.acts = append(set.acts, volSQLiteAct{path: mem[i], tmp: tmp, vid: f.h[i].Vid})
			return nil
		}
		for i := 1; i < 3; i++ {
			if need[i] && locals[mem[i]].exists {
				set.acts = append(set.acts, volSQLiteAct{rm: true, path: mem[i]})
			}
		}
		if need[0] {
			if f.h[0] == nil {
				set.acts = append(set.acts, volSQLiteAct{rm: true, path: mem[0]})
			} else if err := stage(0); err != nil {
				return applied, kept, adopt, err
			}
		}
		for i := 1; i < 3; i++ {
			if need[i] && f.h[i] != nil {
				if err := stage(i); err != nil {
					return applied, kept, adopt, err
				}
			}
		}
		sets = append(sets, set)
	}
	res, err := g.guardedSets(ctx, sets)
	if err != nil {
		return applied, kept, adopt, err
	}
	for i, set := range sets {
		all := true
		for j, a := range set.acts {
			r := res[i][j]
			if !r.done {
				all = false
				continue
			}
			if a.rm {
				continue
			}
			adopt = append(adopt, vold.AdoptEntry{Path: a.path, Vid: volimg.VidString(a.vid), Size: r.size, MtimeMs: r.mtimeMs})
			if r.raw != "" {
				done[a.path] = volSyncedFile{vid: a.vid, raw: r.raw}
			}
		}
		if all {
			applied++
		} else {
			kept++
		}
	}
	return applied, kept, adopt, nil
}

// volSQLiteScript runs guarded sets: "<nguards> <nacts>", the guards as
// "path expect" pairs, the acts as "R path -" or "M path tmp". A set whose
// guards all hold runs its acts in order and stops at the first failure
// (every prefix of the order is a whole database); otherwise it drops its
// temp files. One line per act: DEL, KEPT, ERR, or "OK <stat of tmp>".
const volSQLiteScript = `
st() { stat -c '%s|%i|%F|%y' -- "$1" 2>/dev/null || echo MISSING; }
while [ $# -gt 0 ]; do
  ng=$1; na=$2; shift 2; ok=1
  while [ "$ng" -gt 0 ]; do
    [ "$(st "$1")" = "$2" ] || ok=0
    shift 2; ng=$((ng-1))
  done
  while [ "$na" -gt 0 ]; do
    k=$1; p=$2; tmp=$3; shift 3; na=$((na-1))
    if [ $ok = 0 ]; then [ "$k" = M ] && rm -f -- "$tmp"; echo KEPT; continue; fi
    if [ "$k" = R ]; then
      if rm -f -- "$p"; then echo DEL; else ok=0; echo ERR; fi
      continue
    fi
    id=$(st "$tmp")
    if [ "$id" = MISSING ]; then ok=0; echo ERR; continue; fi
    if mv -f -- "$tmp" "$p"; then echo "OK $id"; else rm -f -- "$tmp"; ok=0; echo ERR; fi
  done
done`

func (g volGuestFS) guardedSets(ctx context.Context, sets []volSQLiteSet) ([][]volGuardResult, error) {
	out := make([][]volGuardResult, 0, len(sets))
	for i := 0; i < len(sets); {
		args := []string{"sh", "-c", volSQLiteScript, "sh"}
		lines, j := 0, i
		for ; j < len(sets) && (j == i || lines+len(sets[j].acts) <= 150); j++ {
			s := sets[j]
			lines += len(s.acts)
			args = append(args, strconv.Itoa(len(s.guards)), strconv.Itoa(len(s.acts)))
			for _, gd := range s.guards {
				args = append(args, g.abs(gd[0]), gd[1])
			}
			for _, a := range s.acts {
				if a.rm {
					args = append(args, "R", g.abs(a.path), "-")
				} else {
					args = append(args, "M", g.abs(a.path), g.abs(a.tmp))
				}
			}
		}
		if lines == 0 {
			for ; i < j; i++ {
				out = append(out, nil)
			}
			continue
		}
		r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: args, TimeoutMs: 60_000}, nil, 65*time.Second)
		if err != nil {
			return nil, err
		}
		got := strings.Split(strings.TrimRight(r.Stdout, "\n"), "\n")
		if r.ExitCode != 0 || len(got) != lines {
			return nil, fmt.Errorf("guest sync sqlite batch: exit %d, %d of %d answers: %s", r.ExitCode, len(got), lines, strings.TrimSpace(r.Stderr))
		}
		for ; i < j; i++ {
			res := make([]volGuardResult, len(sets[i].acts))
			for k := range res {
				tag, rest, _ := strings.Cut(got[0], " ")
				got = got[1:]
				res[k].done = tag == "DEL" || tag == "OK"
				if f := strings.SplitN(rest, "|", 4); len(f) == 4 {
					res[k].raw = rest
					res[k].size, _ = strconv.ParseInt(f[0], 10, 64)
					if mt, err := time.Parse("2006-01-02 15:04:05.999999999 -0700", f[3]); err == nil {
						res[k].mtimeMs = mt.UnixMilli()
					}
				}
			}
			out = append(out, res)
		}
	}
	return out, nil
}
