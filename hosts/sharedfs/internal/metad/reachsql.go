package metad

import (
	"context"
	"encoding/hex"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// SQLReach is a ReachSource that runs query on the Postgres at dsn and
// keeps every chunk it returns: one column, a chunk name as 64 hex
// characters (text) or 32 raw bytes (bytea). It lets a feature that keeps
// its own rows (snapshot history) add its chunks to the sweep's reach
// without code here: metad -sweep-reach-sql "SELECT sha FROM ...".
func SQLReach(dsn, query string) ReachSource {
	return func(ctx context.Context, emit func(string)) error {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
		defer cancel()
		conn, err := pgx.Connect(ctx, dsn)
		if err != nil {
			return err
		}
		defer conn.Close(context.Background())
		rows, err := conn.Query(ctx, query, pgx.QueryExecModeSimpleProtocol)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			vals, err := rows.Values()
			if err != nil {
				return err
			}
			if len(vals) != 1 {
				return fmt.Errorf("reach query: %d columns, want 1", len(vals))
			}
			switch v := vals[0].(type) {
			case string:
				if !validSha(v) {
					return fmt.Errorf("reach query: %q is not a chunk name", v)
				}
				emit(v)
			case []byte:
				if len(v) != 32 {
					return fmt.Errorf("reach query: %d-byte value, want 32", len(v))
				}
				emit(hex.EncodeToString(v))
			default:
				return fmt.Errorf("reach query: column of type %T", v)
			}
		}
		return rows.Err()
	}
}
