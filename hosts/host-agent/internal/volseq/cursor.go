package volseq

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// FileCursors keeps each replica's applied cursor in a file of its own
// (<Dir>/<replica>.cursor), so an agent that restarts takes up the stream
// where it was: a push it already applied is then a no-op, and one it
// missed a gap it reads from the log.
type FileCursors struct {
	Dir string

	mu sync.Mutex
	m  map[string]int64
}

func (c *FileCursors) file(id string) string { return filepath.Join(c.Dir, id+".cursor") }

func (c *FileCursors) Load(id string) (int64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if v, ok := c.m[id]; ok {
		return v, true
	}
	b, err := os.ReadFile(c.file(id))
	if err != nil {
		return 0, false
	}
	v, err := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
	if err != nil || v < 0 {
		return 0, false
	}
	if c.m == nil {
		c.m = map[string]int64{}
	}
	c.m[id] = v
	return v, true
}

func (c *FileCursors) Save(id string, v int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if old, ok := c.m[id]; ok && old == v {
		return
	}
	if c.m == nil {
		c.m = map[string]int64{}
	}
	c.m[id] = v
	if err := os.MkdirAll(c.Dir, 0o700); err != nil {
		return
	}
	tmp := c.file(id) + ".tmp"
	if os.WriteFile(tmp, []byte(strconv.FormatInt(v, 10)), 0o600) == nil {
		_ = os.Rename(tmp, c.file(id))
	}
}

// Drop forgets a replica's cursor (it closed).
func (c *FileCursors) Drop(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.m, id)
	_ = os.Remove(c.file(id))
}
