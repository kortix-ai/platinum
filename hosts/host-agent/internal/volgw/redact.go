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
	VolumeID string             `json:"volumeId"`
	OrgID    string             `json:"orgId"`
	Redact   []RedactCommit     `json:"redact"`
	Holders  []volimg.CommitRef `json:"holders"`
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

// RedactResult is the command's result.
type RedactResult struct {
	// Units: the 4 KiB units of redacted content (journal units included).
	Units        int            `json:"units"`
	JournalUnits int            `json:"journalUnits"`
	Paths        []RedactPaths  `json:"paths"`
	Holders      []RedactHolder `json:"holders"`
	// Applied: the scrubbed images are stored (Apply and no live holder).
	Applied   bool  `json:"applied"`
	ElapsedMs int64 `json:"elapsedMs"`
}

// RedactPaths lists the files one redacted commit added or changed.
type RedactPaths struct {
	CommitID string   `json:"commitId"`
	Paths    []string `json:"paths"`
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

// Redact finds the content the redacted commits wrote in every holder and,
// with Apply and no holder serving it live, zeroes it where it is residue.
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
	out := &RedactResult{Paths: []RedactPaths{}, Holders: []RedactHolder{}}
	var units []volimg.RedactUnit
	for _, c := range r.Redact {
		us, paths, err := volimg.RedactedUnits(ctx, st, r.OrgID, r.VolumeID, c.Commit, c.Base)
		if errors.Is(err, volimg.ErrUnsupportedExt4) {
			return nil, ext4Refused(err, map[string]any{"commit_id": c.Commit.CommitID})
		}
		if err != nil {
			return nil, fmt.Errorf("volgw: redact %s: %w", c.Commit.CommitID, err)
		}
		units = append(units, us...)
		if paths == nil {
			paths = []string{}
		}
		out.Paths = append(out.Paths, RedactPaths{CommitID: c.Commit.CommitID, Paths: paths})
	}
	sort.SliceStable(units, func(a, b int) bool { return units[a].Off < units[b].Off })
	seen := map[int64]bool{}
	for _, u := range units {
		if !seen[u.Off] {
			seen[u.Off] = true
			out.Units++
			if u.Journal {
				out.JournalUnits++
			}
		}
	}
	holds := make([]volimg.RedactHold, 0, len(r.Holders))
	live := false
	for _, h := range r.Holders {
		hold, err := volimg.RedactHolds(ctx, st, r.OrgID, r.VolumeID, h, units)
		if err != nil {
			return nil, fmt.Errorf("volgw: redact: holder %s: %w", h.CommitID, err)
		}
		if !hold.Holds() {
			continue
		}
		live = live || len(hold.Live) > 0
		holds = append(holds, hold)
	}
	byID := map[string]volimg.CommitRef{}
	for _, h := range r.Holders {
		byID[h.CommitID] = h
	}
	out.Applied = r.Apply && !live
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
	out.ElapsedMs = time.Since(start).Milliseconds()
	g.cfg.Logf("[volgw] redact %s: %d units (%d journal), %d holders, applied=%v, %dms", r.VolumeID, out.Units, out.JournalUnits, len(out.Holders), out.Applied, out.ElapsedMs)
	return out, nil
}

func redactRefs(rs []RedactCommit) []volimg.CommitRef {
	out := make([]volimg.CommitRef, 0, 2*len(rs))
	for _, c := range rs {
		out = append(out, c.Commit, c.Base)
	}
	return out
}
