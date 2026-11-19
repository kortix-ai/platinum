package volgw

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A listing entry carries the permission bits, owner and symlink target, so a
// mount (clients/ptfs) can show a tree without a stat per file.
func TestListEntryCarriesModeOwnerAndTarget(t *testing.T) {
	exe := fileEntry(&volimg.Entry{Path: "bin/run", Type: volimg.TypeFile, Mode: 0o100755, UID: 1000, GID: 1000, Size: 7})
	if exe.Mode != 0o755 || exe.UID != 1000 || exe.GID != 1000 || exe.SymlinkTarget != nil {
		t.Fatalf("file entry = %+v", exe)
	}
	ln := fileEntry(&volimg.Entry{Path: "cur", Type: volimg.TypeSymlink, Mode: 0o120777, Target: "bin/run"})
	if ln.SymlinkTarget == nil || *ln.SymlinkTarget != "bin/run" {
		t.Fatalf("symlink entry = %+v", ln)
	}
	// Stat's own fields win over the embedded entry's in its JSON.
	b, _ := json.Marshal(&Stat{FileEntry: exe, Mode: 0o700, UID: 1, GID: 2})
	if s := string(b); !strings.Contains(s, `"mode":448`) || !strings.Contains(s, `"uid":1`) || strings.Count(s, `"mode"`) != 1 {
		t.Fatalf("stat json = %s", s)
	}
}
