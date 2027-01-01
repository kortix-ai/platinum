package volgw

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// RedactReq is the volume.gateway.redact payload: the commits an admin
// redacts, each with the commit its content is measured against, and every
// other commit of the volume that may still hold that content.
type RedactReq struct {
	VolumeID string         `json:"volumeId"`
	OrgID    string         `json:"orgId"`
	Redact   []RedactCommit `json:"redact"`
	// Holders: oldest first (the control plane sends them by creation
	// time); RedactNothing.AddedBy names the first that serves the content.
	Holders []volimg.CommitRef `json:"holders"`
	// Apply: scrub the holders' residue and journal units (blocks and map
	// segments are stored; each new image.json comes back in the result for
	// the control plane to put in place). False: only report. Nothing is
	// scrubbed when any holder still serves the content live.
	Apply bool `json:"apply,omitempty"`
}

// RedactCommit is one redacted commit and its base.
type RedactCommit struct {
	Commit volimg.CommitRef `json:"commit"`
	Base   volimg.CommitRef `json:"base"`
}

// MaxRedactScanBytes caps the distinct stored block bytes one run reads
// (the holders' and bases' images): past it the run is refused (422
// redaction_too_large) before any block is read. Every block is read and
// hashed once; 64 GiB is about 4 minutes at 300 MB/s from the bucket.
var MaxRedactScanBytes int64 = 64 << 30

// RedactResult is the command's result.
type RedactResult struct {
	// Units: the distinct 4 KiB units of redacted content (by their bytes).
	Units int `json:"units"`
	// JournalUnits: the units found in holders' clean journals.
	JournalUnits int            `json:"journalUnits"`
	Paths        []RedactPaths  `json:"paths"`
	Holders      []RedactHolder `json:"holders"`
	// Nothing: redacted commits that wrote file data, all of which their
	// base already serves in a file and no other redacted commit wrote: the
	// run has nothing of theirs to remove, and is not applied.
	Nothing []RedactNothing `json:"nothing"`
	// Applied: the scrubbed images are stored (Apply, no live holder and no
	// commit in Nothing).
	Applied bool `json:"applied"`
	// ScannedBytes: the stored block bytes read and hashed.
	ScannedBytes int64 `json:"scannedBytes"`
	ElapsedMs    int64 `json:"elapsedMs"`
}

// RedactPaths lists the files one redacted commit added or changed.
type RedactPaths struct {
	CommitID string   `json:"commitId"`
	Paths    []string `json:"paths"`
}

// RedactNothing is a redacted commit with nothing to redact: Units are the
// distinct units it wrote, all served by its base (BaseID) in a file;
// AddedBy is the oldest holder that serves them in a file (the version that
// added them, when it is kept), or "".
type RedactNothing struct {
	CommitID string `json:"commitId"`
	BaseID   string `json:"baseId"`
	AddedBy  string `json:"addedBy,omitempty"`
	Units    int    `json:"units"`
}

// RedactHolder is one commit that holds redacted units.
type RedactHolder struct {
	CommitID string              `json:"commitId"`
	Live     []volimg.RedactLive `json:"live,omitempty"`
	Residue  int                 `json:"residue"`
	Journal  int                 `json:"journal"`
	// The scrubbed image, when Applied: its sha, size and image.json
	// (base64), which the control plane writes to the commit's dir after it
	// records the sha.
	ImageSha  string `json:"imageSha,omitempty"`
	SizeBytes int64  `json:"sizeBytes,omitempty"`
	ImageJSON string `json:"imageJson,omitempty"`
}

// Redact finds the content the redacted commits wrote in every holder, by
// its bytes at any offset, and, with Apply and no holder serving it live,
// zeroes it where it is residue.
func (g *Gateway) Redact(ctx context.Context, r RedactReq) (*RedactResult, error) {
	start := time.Now()
	if r.OrgID == "" || r.VolumeID == "" || len(r.Redact) == 0 {
		return nil, badRequest("orgId, volumeId and at least one redacted commit are required")
	}
	for _, c := range append(append([]volimg.CommitRef{}, r.Holders...), redactRefs(r.Redact)...) {
		if c.SubPath != "" {
			return nil, badRequest("a sub_path commit's image is re-rooted: it is never redacted or scrubbed here")
		}
	}
	ctx = volimg.WithVolume(ctx, r.VolumeID)
	st := g.cfg.Store
	out := &RedactResult{Paths: []RedactPaths{}, Holders: []RedactHolder{}, Nothing: []RedactNothing{}}
	per := make([][]volimg.RedactUnit, len(r.Redact))
	var all []volimg.RedactUnit
	for i, c := range r.Redact {
		us, paths, err := volimg.RedactedUnits(ctx, st, r.OrgID, r.VolumeID, c.Commit, c.Base)
		if errors.Is(err, volimg.ErrUnsupportedExt4) {
			return nil, ext4Refused(err, map[string]any{"commit_id": c.Commit.CommitID})
		}
		if err != nil {
			return nil, fmt.Errorf("volgw: redact %s: %w", c.Commit.CommitID, err)
		}
		per[i] = us
		all = append(all, us...)
		if paths == nil {
			paths = []string{}
		}
		out.Paths = append(out.Paths, RedactPaths{CommitID: c.Commit.CommitID, Paths: paths})
	}
	// The match reads every distinct stored block of the holders and bases
	// once: refuse a run past the cap before reading any.
	refs := append([]volimg.CommitRef{}, r.Holders...)
	for _, c := range r.Redact {
		refs = append(refs, c.Base)
	}
	n, err := volimg.ScanBytes(ctx, st, r.OrgID, r.VolumeID, refs)
	if err != nil {
		return nil, fmt.Errorf("volgw: redact: %w", err)
	}
	if n > MaxRedactScanBytes {
		return nil, apiErr(422, "redaction_too_large",
			fmt.Sprintf("the versions to check hold %d GiB of distinct data; one redaction reads up to %d GiB", (n+(1<<30)-1)>>30, MaxRedactScanBytes>>30),
			map[string]any{"scan_bytes": n, "max_scan_bytes": MaxRedactScanBytes, "retryable": false})
	}
	scan := volimg.NewRedactScan(st, r.OrgID, r.VolumeID, all)
	// The content: each version's units, less those its base serves in a file.
	want := map[volimg.SHA]bool{}
	for i, c := range r.Redact {
		inBase, err := scan.FileHashes(ctx, c.Base)
		if err != nil {
			return nil, fmt.Errorf("volgw: redact: base %s: %w", c.Base.CommitID, err)
		}
		for _, u := range per[i] {
			if !inBase[u.Hash] {
				want[u.Hash] = true
			}
		}
	}
	out.Units = len(want)
	// A commit that wrote units, none of them in the content: its base
	// serves all of them in a file and no other redacted commit wrote them.
	// Success would remove none of what the caller named it for.
	for i, c := range r.Redact {
		wrote := map[volimg.SHA]bool{}
		for _, u := range per[i] {
			wrote[u.Hash] = true
		}
		if len(wrote) == 0 || anyIn(wrote, want) {
			continue
		}
		n := RedactNothing{CommitID: c.Commit.CommitID, BaseID: c.Base.CommitID, Units: len(wrote)}
		for _, h := range r.Holders {
			hold, err := scan.Holds(ctx, h, wrote)
			if err != nil {
				return nil, fmt.Errorf("volgw: redact: holder %s: %w", h.CommitID, err)
			}
			if servesFile(hold) {
				n.AddedBy = h.CommitID
				break
			}
		}
		out.Nothing = append(out.Nothing, n)
	}
	holds := make([]volimg.RedactHold, 0, len(r.Holders))
	live := false
	for _, h := range r.Holders {
		hold, err := scan.Holds(ctx, h, want)
		if err != nil {
			return nil, fmt.Errorf("volgw: redact: holder %s: %w", h.CommitID, err)
		}
		if !hold.Holds() {
			continue
		}
		live = live || len(hold.Live) > 0
		out.JournalUnits += len(hold.Journal)
		holds = append(holds, hold)
	}
	byID := map[string]volimg.CommitRef{}
	for _, h := range r.Holders {
		byID[h.CommitID] = h
	}
	out.Applied = r.Apply && !live && len(out.Nothing) == 0
	for _, hold := range holds {
		res := RedactHolder{CommitID: hold.CommitID, Live: hold.Live, Residue: len(hold.Residue), Journal: len(hold.Journal)}
		if out.Applied {
			offs := append(append([]int64{}, hold.Residue...), hold.Journal...)
			sort.Slice(offs, func(a, b int) bool { return offs[a] < offs[b] })
			raw, sha, ups, err := volimg.ScrubImage(ctx, st, r.OrgID, r.VolumeID, byID[hold.CommitID], offs)
			if err != nil {
				return nil, fmt.Errorf("volgw: redact: scrub %s: %w", hold.CommitID, err)
			}
			if _, err := volimg.UploadAll(ctx, st, r.OrgID, ups, g.cfg.Parallelism); err != nil {
				return nil, fmt.Errorf("volgw: redact: upload %s: %w", hold.CommitID, err)
			}
			res.ImageSha, res.SizeBytes, res.ImageJSON = sha, byID[hold.CommitID].SizeBytes, base64.StdEncoding.EncodeToString(raw)
		}
		out.Holders = append(out.Holders, res)
	}
	out.ScannedBytes = scan.Scanned
	out.ElapsedMs = time.Since(start).Milliseconds()
	g.cfg.Logf("[volgw] redact %s: %d units (%d in journals), %d holders, %d with nothing to redact, %d MiB read, applied=%v, %dms", r.VolumeID, out.Units, out.JournalUnits, len(out.Holders), len(out.Nothing), out.ScannedBytes>>20, out.Applied, out.ElapsedMs)
	return out, nil
}

func anyIn(a, b map[volimg.SHA]bool) bool {
	for h := range a {
		if b[h] {
			return true
		}
	}
	return false
}

func servesFile(h volimg.RedactHold) bool {
	for _, l := range h.Live {
		if l.Owner == "file" {
			return true
		}
	}
	return false
}

func redactRefs(rs []RedactCommit) []volimg.CommitRef {
	out := make([]volimg.CommitRef, 0, 2*len(rs))
	for _, c := range rs {
		out = append(out, c.Commit, c.Base)
	}
	return out
}
