package volgw

import (
	"context"
	"slices"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A SQLite database is a file and its log (x.db with x.db-wal or
// x.db-journal), and the plan of a job decides on them as one (planSQLite): a
// job that wrote the database brings all of it, a job that did not is dropped,
// and what someone else committed since the job's base is kept as a conflict
// copy. A fold plans the chain as one job, so it takes in only jobs for which
// that is the same as planning each.
//
// It is when each job wrote the database, with the file in place, and the
// volume has it as the chain's first base does. Merged one by one, each job
// then finds on the volume what its own base holds. It takes that version's
// place or, having made no transaction, leaves the same content there. No
// conflict copy is made on the way, and in the end the volume has what the last
// job has, as after the fold.
//
// A job that only takes a part of the database away is no such job: the file is
// unlinked while its connection goes on writing the -wal, or a -wal goes with
// rows that were never checkpointed. Such a job is dropped, the volume keeps
// the whole version, and a later job meets that one as someone else's. So the
// chain ends there, and nothing more of that database is folded into it.
//
// One job of that kind folds, as the last: one that only removes (or empties)
// the -journal. That is how SQLite commits what the job before it brought.
// Dropped, the volume would not have the transaction.

// foldVolume is the volume a chain is folded for, as the batch finds it.
type foldVolume struct {
	head *volimg.Index
	sub  string
	// changed: a job that runs before the chain can change this path.
	changed func(path string) bool
}

// dbChange is what one job of a chain did to one database.
type dbChange struct {
	file    *volimg.Change // to the database file; nil: none
	log     bool           // it changed the -wal or the -journal
	wrote   bool           // it wrote one of the files, not only a copy or an empty log
	commits bool           // it only removed or emptied the -journal
}

// dbChanges are a job's changes by database (databaseOf). A -shm holds
// nothing, and a folder is no file of one.
func dbChanges(job MergeJob, in jobInput) map[string]*dbChange {
	out := map[string]*dbChange{}
	vid := volimg.VidOf(job.Side.CommitID)
	for i, c := range in.changes {
		if volimg.IsSQLiteShm(c.Path) || isDir(c.B) || isDir(c.M) {
			continue
		}
		db := databaseOf(c.Path)
		d, more := out[db]
		if !more {
			d = &dbChange{}
			out[db] = d
		}
		log := c.Path != db
		if log {
			d.log = true
		} else {
			d.file = &in.changes[i]
		}
		d.wrote = d.wrote || c.M != nil && c.M.Vid == vid && !(log && noLog(c.M))
		d.commits = !more && c.Path == volimg.SQLiteMembers(db)[2] && noLog(c.M)
	}
	for _, r := range removedCopies(job.Removed) {
		out[databaseOf(r.Path)] = &dbChange{} // no write
	}
	for p := range in.foreign {
		out[databaseOf(p)] = &dbChange{}
	}
	return out
}

// keepsDatabases reports whether each SQLite database that the job and the
// chain so far both changed folds (see above). A file that no log lies beside,
// in the chain or on the volume, is planned by itself, database or not.
func (f *foldInput) keepsDatabases(ctx context.Context, changes map[string]*dbChange, vol foldVolume) (ok bool, err error) {
	defer volimg.Catch(&err)
	for db, c := range changes {
		if len(f.dbs[db]) == 0 {
			continue
		}
		path := volimg.Join(vol.sub, db)
		head, err := dbFiles(ctx, vol.head, path)
		if err != nil {
			return false, err
		}
		base, err := dbFiles(ctx, f.b1, db)
		if err != nil {
			return false, err
		}
		log := head[1] != nil || head[2] != nil || base[1] != nil || base[2] != nil
		folds, inPlace := true, base[0] != nil
		for i, d := range append(slices.Clip(f.dbs[db]), c) {
			log = log || d.log
			if d.file != nil {
				inPlace = d.file.M != nil
			}
			folds = folds && inPlace && (d.wrote || d.commits && i == len(f.dbs[db]))
		}
		for i, b := range base {
			h := head[i]
			folds = folds && (b == nil) == (h == nil) && (b == nil || b.Vid == h.Vid)
		}
		if log && (!folds || vol.changed(path)) {
			return false, nil
		}
	}
	return true, nil
}

// dbFiles looks up a database, its -wal and its -journal.
func dbFiles(ctx context.Context, x *volimg.Index, db string) (out [3]*volimg.Entry, err error) {
	mem := volimg.SQLiteMembers(db)
	for i := range out {
		if out[i], _, err = x.Lookup(ctx, mem[i]); err != nil {
			return out, err
		}
	}
	return out, nil
}

// databaseOf is the database p is a file of, going by its name: p itself,
// unless it is named like a log of one.
func databaseOf(p string) string {
	if db, ok := volimg.SQLiteSidecar(p); ok {
		return db
	}
	return p
}

func isDir(e *volimg.Entry) bool { return e != nil && e.Type == volimg.TypeDir }

// noLog: a -wal or -journal that is not there, or is empty, holds nothing.
func noLog(e *volimg.Entry) bool { return e == nil || e.Type == volimg.TypeFile && e.Size == 0 }
