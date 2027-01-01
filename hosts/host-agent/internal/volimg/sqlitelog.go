package volimg

import (
	"context"
	"encoding/binary"
)

// IsSQLiteLog reports whether f starts as a SQLite -wal or -journal does.
// SQLite itself goes by these bytes: a file with others is no part of the
// database that it has the name for, and an empty one has nothing of it.
func IsSQLiteLog(f SQLiteFile) (bool, error) {
	if f.Size() < 8 {
		return false, nil
	}
	b, err := readAt(f, 8, 0)
	if err != nil {
		return false, err
	}
	return string(b) == sqliteJournalMagic || binary.BigEndian.Uint32(b)&^1 == sqliteWALMagic, nil
}

// isLog is PlanOpts.IsLog for a file with the name of a -wal or -journal.
func (o *PlanOpts) isLog(ctx context.Context, f FileRef) (bool, error) {
	if f.E == nil || f.E.Type != TypeFile {
		return false, nil
	}
	if o.IsLog == nil {
		return true, nil
	}
	return o.IsLog(ctx, f)
}

// dropLogs takes out of fams, the databases a job decides whole, each that is
// itself the -wal or -journal of one: a log has no log of its own, whatever has
// the name of one.
func (o *PlanOpts) dropLogs(ctx context.Context, h *HeadView, m Tree, pre func(string) string, fams map[string]bool) error {
	for k := range fams {
		if _, ok := SQLiteSidecar(k); !ok {
			continue
		}
		mine, _, err := m.Lookup(ctx, k)
		if err != nil {
			return err
		}
		heads, _, err := h.Lookup(ctx, pre(k))
		if err != nil {
			return err
		}
		db := false
		for _, f := range []FileRef{{E: mine, Side: true}, {E: heads}} {
			if f.E == nil || f.E.Type != TypeFile {
				continue
			}
			log, err := o.isLog(ctx, f)
			if err != nil {
				return err
			}
			db = db || !log
		}
		if !db {
			delete(fams, k)
		}
	}
	return nil
}
