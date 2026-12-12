package volimg

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// scanFuncs parses the packages that read volume files by their index
// entries (this one, the gateway, vold and the host agent's commands) and
// reports, per function, whether it ranges over an entry's Extents and
// whether it calls the ext4 guard (Ext4Guard.Content, or the gateway's
// contentRefusal and guardRefusal).
func scanFuncs(t *testing.T) (extents, guarded map[string]bool) {
	t.Helper()
	extents, guarded = map[string]bool{}, map[string]bool{}
	for _, dir := range []string{".", "../volgw", "../vold", "../../cmd/host-agent", "../../cmd/volscan"} {
		files, err := filepath.Glob(filepath.Join(dir, "*.go"))
		if err != nil {
			t.Fatal(err)
		}
		if len(files) == 0 {
			t.Fatalf("no sources in %s", dir)
		}
		for _, f := range files {
			if strings.HasSuffix(f, "_test.go") {
				continue
			}
			af, err := parser.ParseFile(token.NewFileSet(), f, nil, 0)
			if err != nil {
				t.Fatal(err)
			}
			pkg := filepath.Base(filepath.Dir(f))
			if pkg == "." {
				pkg = "volimg"
			}
			for _, d := range af.Decls {
				fn, ok := d.(*ast.FuncDecl)
				if !ok || fn.Body == nil {
					continue
				}
				recv := ""
				if fn.Recv != nil && len(fn.Recv.List) > 0 {
					recv = exprName(fn.Recv.List[0].Type) + "."
				}
				key := pkg + "/" + filepath.Base(f) + ":" + recv + fn.Name.Name
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					switch x := n.(type) {
					case *ast.RangeStmt:
						if s, ok := x.X.(*ast.SelectorExpr); ok && s.Sel.Name == "Extents" {
							extents[key] = true
						}
					case *ast.CallExpr:
						name := ""
						switch fun := x.Fun.(type) {
						case *ast.SelectorExpr:
							name = fun.Sel.Name
						case *ast.Ident:
							name = fun.Name
						}
						switch name {
						case "Content", "contentRefusal", "guardRefusal":
							guarded[key] = true
						}
					}
					return true
				})
			}
		}
	}
	return extents, guarded
}

// mustGuard are the readers that answer for a file's bytes from the index:
// each checks the guard itself. Every other host
// reader of file bytes goes through one of them (the sync, the log apply and
// the SQLite-aware copy call Gateway.Read; merges and sub_path images copy
// through putFromSide).
var mustGuard = []string{
	"volgw/read.go:Gateway.Read",
	"volgw/http.go:Gateway.serveRead",
	"volgw/merge.go:session.putFromSide",
	"host-agent/vol_drivelog.go:volReadSmall",
	"host-agent/vol_ignore.go:volIgnoreOfImage",
}

// notBytes are the functions that range over Extents without answering for
// a file's bytes as a file, and why.
var notBytes = map[string]string{
	"volimg/apply.go:ImageFile.ReadAt":                   "the source of WriteFile: built by putFromSide (guarded), and by merges and the gateway's own scratch copies, whose images are refused whole (read-write open, side check)",
	"volimg/apply.go:ImageFile.Runs":                     "the same source's block runs",
	"volimg/apply.go:ImageFile.Share":                    "the same source's shared blocks",
	"volimg/dataowner.go:orphanInodes":                   "block ownership accounting",
	"volimg/delta.go:deltaRun.direntOwners":              "block ownership accounting",
	"volimg/delta.go:deltaRun.holey":                     "sparseness",
	"volimg/delta.go:deltaRun.wrote":                     "which blocks a commit wrote",
	"volimg/format.go:Entry.SameContent":                 "compares two entries",
	"volimg/format.go:appendEntry":                       "index encoding",
	"volimg/format.go:readEntry":                         "index decoding",
	"volimg/pieces.go:fileRecipes":                       "the recipes (piece lists) of the image blocks a file's extents name; reads no file bytes, and its only caller LoadFilePieces calls the guard first",
	"volimg/redact.go:RedactedUnits":                     "hashes the 4 KiB image units a redacted commit's changed files cover, to match and scrub them as raw units; never answered as a file (an image with inline_data is refused whole first)",
	"volimg/redact.go:fileOwners":                        "block ownership accounting: which file covers a matched unit",
	"volimg/redact.go:fileRanges":                        "block ownership accounting: the units an index's files cover",
	"host-agent/vol_chunks.go:volChunker.WriteChunked":   "stores image blocks by file for dedupe; read back as blocks, never as a file",
	"host-agent/vol_drivelog.go:volLogSameData":          "compares two entries",
	"host-agent/vol_index.go:volChangedFiles":            "which files a commit changed",
	"host-agent/vol_index.go:volStreamFiles.add":         "a full index's file extents for the chunker (kept once per hard-linked inode), as volChangedFiles; never read as a file",
	"host-agent/vol_index.go:volWrittenSinceBase":        "which blocks a commit wrote",
	"host-agent/vol_logapply.go:volGuestFS.stageFiles":   "sparseness; the bytes come from its read callback (Gateway.Read)",
	"host-agent/vol_sync_chunk.go:volFromHead":           "block shas for dedupe hints",
	"host-agent/vol_sync_chunk.go:volGuestFS.prepStaged": "sparseness",
	"volgw/convert.go:clipFiles":                         "format conversion, block for block",
	"volgw/diff.go:extentsKey":                           "an identity key",
	"volgw/merge.go:edgeReads.add":                       "read-ahead hints",
	"volgw/upload.go:freedBytes":                         "block accounting: the image bytes a remove frees, for the size check; never read as a file",
}

// Every reader that answers for a file's bytes from the index calls the ext4
// guard, and every other function that ranges over
// an entry's extents is listed with why it is not one: a new reader fails
// here until it is guarded or explained.
func TestEveryContentReaderCallsTheExt4Guard(t *testing.T) {
	extents, guarded := scanFuncs(t)
	for _, k := range mustGuard {
		if !guarded[k] {
			t.Errorf("%s does not call the ext4 guard", k)
		}
	}
	must := map[string]bool{}
	for _, k := range mustGuard {
		must[k] = true
	}
	var keys []string
	for k := range extents {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if !must[k] && notBytes[k] == "" && !guarded[k] {
			t.Errorf("%s ranges over an entry's extents and neither calls the ext4 guard nor is listed in notBytes", k)
		}
	}
	for k := range notBytes {
		if !extents[k] {
			t.Errorf("notBytes lists %s, which no longer ranges over extents", k)
		}
	}
}

func exprName(e ast.Expr) string {
	switch x := e.(type) {
	case *ast.StarExpr:
		return exprName(x.X)
	case *ast.Ident:
		return x.Name
	case *ast.IndexExpr:
		return exprName(x.X)
	}
	return "?"
}
