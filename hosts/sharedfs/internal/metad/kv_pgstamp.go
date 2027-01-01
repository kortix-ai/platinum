package metad

// Converting a Postgres store from stamp mode "xid" to "group".
//
// No row is rewritten. Every stamp an xid-mode store holds is the xid8 of
// the transaction that wrote it, so all of them are below the xid H of the
// converting transaction, which runs while nothing else writes (it holds an
// EXCLUSIVE lock on kv and kvd and refuses to start while a metad session
// is connected). Group mode then needs exactly three things, all set in that
// one transaction:
//
//   - the global sequence past H: every new group stamp S > H, so new log
//     entries and versions order after every old one;
//   - every partition's head (sfs_heads) at H: a group-mode reader's head is
//     (H, 0xffff) until the partition's next group, which covers every old
//     stamp (H', 0x0000) with H' < H;
//   - the mode record set to "group", so an xid-mode metad started later
//     refuses the store (pgCheckMode).
//
// The other direction is refused: after group writes, stamps from the
// sequence are above xids the database will hand out for a long time, so an
// xid-mode metad would order new entries below them.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// StampMigration is what PgMigrateStamp found and did.
type StampMigration struct {
	From     string // the store's mode before ("" = empty store, no record)
	Recorded bool   // From came from the mode record (else inferred)
	Head     int64  // H: every partition's head after the conversion
	StampG   int64  // the global sequence's last value after the conversion
	Rows     int64  // kv rows (unchanged)
	Applied  bool
}

// pgMetadApp is the application_name metad's pools connect with
// (openPgKV); a session with it is a running metad.
const pgMetadApp = "sharedfs-metad"

type pgRowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// pgStoreMode is the mode a store is written in: its record, or for a store
// with data and no record, what each mode leaves behind (group commits
// write sfs_heads, group and commit take stamps from sfs_stamp_g, xid
// touches neither). "" = no record and no data.
func pgStoreMode(ctx context.Context, q pgRowQuerier) (mode string, recorded bool, err error) {
	var have []byte
	err = q.QueryRow(ctx, `SELECT v FROM kv WHERE k = $1`, pgModeKey).Scan(&have)
	if err == nil {
		return string(have), true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", false, err
	}
	var used bool
	if err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kv WHERE k <> $1)`, pgModeKey).Scan(&used); err != nil {
		return "", false, err
	}
	if !used {
		return "", false, nil
	}
	var heads, seq bool
	err = q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM sfs_heads WHERE s <> 0),
		(SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END > 1000000000 FROM sfs_stamp_g)`).Scan(&heads, &seq)
	if err != nil {
		return "", false, err
	}
	switch {
	case heads:
		return "group", false, nil
	case seq:
		return "commit", false, nil
	default:
		return "xid", false, nil
	}
}

// PgMigrateStamp converts the store at dsn from stamp mode xid to group.
// apply=false reports what it would do and changes nothing. Every metad
// serving the store must be stopped first: it refuses while any session
// named sharedfs-metad is connected to the database. A store already in
// group mode, or empty, is left as it is.
func PgMigrateStamp(ctx context.Context, dsn string, apply bool) (StampMigration, error) {
	var m StampMigration
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		return m, err
	}
	if _, ok := cfg.RuntimeParams["search_path"]; !ok {
		cfg.RuntimeParams["search_path"] = pgSchemaName
	}
	cfg.RuntimeParams["application_name"] = "sharedfs-stamp-migrate"
	c, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return m, err
	}
	defer c.Close(context.Background())

	for _, rel := range []string{"kv", "kvd", "sfs_heads", "sfs_stamp_g"} {
		var ok bool
		if err := c.QueryRow(ctx, `SELECT to_regclass($1) IS NOT NULL`, rel).Scan(&ok); err != nil {
			return m, err
		}
		if !ok {
			return m, fmt.Errorf("%s missing from the search path: not a sharedfs store", rel)
		}
	}

	tx, err := c.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return m, err
	}
	defer tx.Rollback(context.Background())
	if _, err := tx.Exec(ctx, `SET LOCAL lock_timeout = '10s'`); err != nil {
		return m, err
	}
	// No writer runs while this transaction does: one in flight is waited
	// for (or the lock times out), a new one waits for the commit.
	if _, err := tx.Exec(ctx, `LOCK TABLE kv, kvd, sfs_heads IN EXCLUSIVE MODE`); err != nil {
		return m, fmt.Errorf("lock the store (is a metad still writing?): %w", err)
	}
	var others int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
		WHERE datname = current_database() AND pid <> pg_backend_pid() AND application_name = $1`, pgMetadApp).Scan(&others); err != nil {
		return m, err
	}
	if others > 0 {
		return m, fmt.Errorf("%d %s session(s) are connected to this database: stop every metad serving the store first", others, pgMetadApp)
	}
	if m.From, m.Recorded, err = pgStoreMode(ctx, tx); err != nil {
		return m, err
	}
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM kv`).Scan(&m.Rows); err != nil {
		return m, err
	}
	switch m.From {
	case "group":
		return m, nil // nothing to do
	case "":
		// empty: the first group-mode metad records the mode itself
		return m, nil
	case "xid":
	default:
		return m, fmt.Errorf("the store is in stamp mode %q: only xid converts to group", m.From)
	}
	var nHeads int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM sfs_heads WHERE p BETWEEN 0 AND $1`, pgParts-1).Scan(&nHeads); err != nil {
		return m, err
	}
	if nHeads != pgParts {
		return m, fmt.Errorf("sfs_heads has %d of %d partition rows: apply the schema first", nHeads, pgParts)
	}
	// H: this transaction's own xid8, above every committed xid-mode stamp.
	if err := tx.QueryRow(ctx, `SELECT pg_current_xact_id()::text::bigint`).Scan(&m.Head); err != nil {
		return m, err
	}
	var last int64
	if err := tx.QueryRow(ctx, `SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END FROM sfs_stamp_g`).Scan(&last); err != nil {
		return m, err
	}
	m.StampG = max(last, m.Head, 1_000_000_000)
	if !apply {
		return m, nil
	}
	// setval is not transactional: a failed commit leaves the sequence
	// higher, which only skips stamps.
	if _, err := tx.Exec(ctx, `SELECT setval('sfs_stamp_g', $1)`, m.StampG); err != nil {
		return m, err
	}
	if _, err := tx.Exec(ctx, `UPDATE sfs_heads SET s = $1 WHERE p BETWEEN 0 AND $2`, m.Head, pgParts-1); err != nil {
		return m, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO kv(k, v) VALUES ($1, 'group') ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, pgModeKey); err != nil {
		return m, err
	}
	cctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := tx.Commit(cctx); err != nil {
		return m, err
	}
	m.Applied = true
	return m, nil
}
