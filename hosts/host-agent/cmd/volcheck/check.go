package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"time"
)

// The checker replays a recorded history against a model of the volume:
//
//   - integrity: every file of every commit, read from S3 alone, is exactly
//     the bytes some write produced, at the path it was written to, and was
//     written before the commit existed;
//   - merge order: each head commit is what the per-file last-writer-wins
//     merge (mergeModel.ts, files only) makes of its inputs' trees, in seq
//     order; a restore is its target's tree; a fork starts at its source's;
//   - cuts: every commit a mount made (explicit, cadence, stop, pull) is
//     the mount's view after some prefix of that mount's own operations, and
//     those prefixes never move backwards;
//   - acknowledgements: an acknowledged commit or stop holds every operation
//     acknowledged before it, and every acknowledged commit is in S3;
//   - reads: a guest read sees what the mount's view says.

var (
	ours     = regexp.MustCompile(`^/(f\d\d|d\d/g\d\d)$`)
	conflict = regexp.MustCompile(`^(/(?:f\d\d|d\d/g\d\d)) \(conflict [^()]*\)$`)
)

type ent struct{ Tok, Vid string }
type ftree map[string]ent

func (t ftree) clone() ftree {
	o := make(ftree, len(t))
	for k, v := range t {
		o[k] = v
	}
	return o
}

// mergeOne is the file rows of mergeModel.ts mergeOne: deletes the writer's
// base held and its side lost (R7, else R8 skipped), then every file the
// side changed against its base wins (R1-R3).
func mergeOne(B, M, H ftree) ftree {
	out := H.clone()
	for p, b := range B {
		if _, ok := M[p]; ok {
			continue
		}
		if h, ok := out[p]; ok && h.Vid == b.Vid {
			delete(out, p)
		}
	}
	for p, m := range M {
		if b, ok := B[p]; !ok || b.Vid != m.Vid {
			out[p] = m
		}
	}
	return out
}

type anomaly struct {
	Kind   string `json:"kind"`
	Volume string `json:"volume,omitempty"`
	Commit string `json:"commit,omitempty"`
	Mount  string `json:"mount,omitempty"`
	Path   string `json:"path,omitempty"`
	Want   string `json:"want,omitempty"`
	Got    string `json:"got,omitempty"`
	Detail string `json:"detail,omitempty"`
	At     string `json:"at,omitempty"`
}

type checker struct {
	evs   []*Ev
	rows  map[string]*dbCommit
	byVol map[string][]*dbCommit
	trees map[string]ftree
	raw   map[string]*tree
	toks  map[string]*Ev
	anoms []anomaly
	cover map[string]int
	warn  map[string]int
	mode  map[string]string // volume -> sync mode
}

func (c *checker) strict(vol string) bool { return c.mode[vol] == "git" }

func (c *checker) bad(a anomaly) {
	c.anoms = append(c.anoms, a)
}

func readJSONL[T any](path string) ([]*T, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []*T
	br := bufio.NewReaderSize(f, 1<<20)
	for {
		line, err := br.ReadBytes('\n')
		if l := bytes.TrimSpace(line); len(l) > 0 {
			v := new(T)
			if e := json.Unmarshal(l, v); e != nil {
				return out, fmt.Errorf("%s: %w", path, e)
			}
			out = append(out, v)
		}
		if err == io.EOF {
			return out, nil
		}
		if err != nil {
			return out, err
		}
	}
}

func ts(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	if t.IsZero() {
		t, _ = time.Parse("2006-01-02 15:04:05.999999-07", s)
	}
	return t
}

func describe(t ftree, p string) string {
	if e, ok := t[p]; ok {
		return e.Tok
	}
	return "(absent)"
}

// diff lists the paths where want and got disagree (tokens), skipping skip.
func diff(want, got ftree, skip map[string]bool) []string {
	var out []string
	seen := map[string]bool{}
	for p, w := range want {
		seen[p] = true
		if skip[p] {
			continue
		}
		if g, ok := got[p]; !ok || g.Tok != w.Tok {
			out = append(out, p)
		}
	}
	for p := range got {
		if !seen[p] && !skip[p] {
			out = append(out, p)
		}
	}
	sort.Strings(out)
	return out
}

func checkMain(dir string) (*checker, error) {
	evs, err := readJSONL[Ev](dir + "/history.jsonl")
	if err != nil {
		return nil, err
	}
	rows, err := readJSONL[dbCommit](dir + "/commits.jsonl")
	if err != nil {
		return nil, err
	}
	trees, err := readJSONL[tree](dir + "/trees.jsonl")
	if err != nil {
		return nil, err
	}
	if len(evs) == 0 || len(rows) == 0 || len(trees) == 0 {
		return nil, fmt.Errorf("incomplete replay: need events, commit rows and scans")
	}
	sort.SliceStable(evs, func(i, j int) bool { return evs[i].N < evs[j].N })
	c := &checker{evs: evs, rows: map[string]*dbCommit{}, byVol: map[string][]*dbCommit{}, trees: map[string]ftree{}, raw: map[string]*tree{},
		toks: map[string]*Ev{}, cover: map[string]int{}, warn: map[string]int{}, mode: map[string]string{}}
	for _, r := range rows {
		if r.ID == "" || r.VolumeID == "" || c.rows[r.ID] != nil || ts(r.CreatedAt).IsZero() {
			return nil, fmt.Errorf("invalid or duplicate commit %q", r.ID)
		}
		c.rows[r.ID] = r
		c.byVol[r.VolumeID] = append(c.byVol[r.VolumeID], r)
	}
	for _, t := range trees {
		if r := c.rows[t.Commit]; r == nil || r.VolumeID != t.Volume {
			return nil, fmt.Errorf("scan does not match commit %q", t.Commit)
		}
		for p, f := range t.Files {
			if f == nil {
				return nil, fmt.Errorf("null file %q", p)
			}
		}
		if t.Err == "" && t.Files == nil {
			return nil, fmt.Errorf("missing file map for %q", t.Commit)
		}
		if t.Err != "" {
			if _, ok := c.raw[t.Commit]; !ok {
				c.raw[t.Commit] = t
			}
			continue
		}
		if prev := c.raw[t.Commit]; prev != nil && prev.Err == "" && !reflect.DeepEqual(prev, t) {
			c.bad(anomaly{Kind: "CONFLICTING_SCAN", Commit: t.Commit, Volume: t.Volume})
			continue
		}
		c.raw[t.Commit] = t
	}
	for _, e := range evs {
		if e.Op == "" || e.T0.IsZero() || e.T1.Before(e.T0) {
			return nil, fmt.Errorf("invalid event %d", e.N)
		}
		if (e.Op == "write" || e.Op == "api-write") && e.Tok != "" {
			c.toks[e.Tok] = e
		}
		if e.Op == "create-vol" {
			c.mode[e.Vol] = e.Outcome
		}
		if e.Op == "fork" && e.NewVol != "" {
			c.mode[e.NewVol] = c.mode[e.Vol]
		}
	}
	heads := map[string]bool{}
	for _, row := range rows {
		if row.OnHead && row.Seq != nil && !row.Purged {
			heads[row.VolumeID] = true
		}
		if mode := c.mode[row.VolumeID]; mode != "git" && mode != "drive" {
			c.bad(anomaly{Kind: "MISSING_MODE", Volume: row.VolumeID})
		}
	}
	for vol := range c.mode {
		if !heads[vol] {
			c.bad(anomaly{Kind: "MISSING_HEAD", Volume: vol})
		}
	}
	for _, e := range evs {
		if e.Res != "ok" {
			continue
		}
		vol := e.Vol
		if e.Op == "fork" {
			vol = e.NewVol
		}
		if vol != "" && !heads[vol] {
			c.bad(anomaly{Kind: "MISSING_HEAD", Volume: vol})
		}
		if e.Commit == "" && (e.Outcome == "noop" || (e.Op != "commit" && e.Op != "api-write" && e.Op != "restore" && e.Op != "fork")) {
			continue
		}
		r := c.rows[e.Commit]
		if r == nil || r.VolumeID != vol || r.Purged {
			c.bad(anomaly{Kind: "ACKED_COMMIT_MISSING", Volume: vol, Commit: e.Commit, Mount: e.Mount, At: fmt.Sprintf("op %d", e.N)})
		}
	}
	c.integrity()
	c.quietLWW()
	c.headChain()
	c.forks()
	c.mounts()
	c.durability()
	return c, nil
}

// integrity builds the token trees and checks each file's bytes and origin.
func (c *checker) integrity() {
	for id, t := range c.raw {
		if t.Err != "" {
			continue
		}
		row := c.rows[id]
		ft := ftree{}
		for p, f := range t.Files {
			if m := conflict.FindStringSubmatch(p); m != nil {
				// A conflict copy: some write's exact bytes, written to the
				// path the copy is named after.
				c.cover["conflict copies checked"]++
				if !f.OK {
					c.bad(anomaly{Kind: "CORRUPT", Volume: t.Volume, Commit: id, Path: p, Got: f.Bad + " tok=" + f.Tok, Detail: "a conflict copy read from S3 is not the exact bytes of any write"})
				} else if w := c.toks[f.Tok]; w == nil || w.Path != m[1] {
					c.bad(anomaly{Kind: "MISPLACED", Volume: t.Volume, Commit: id, Path: p, Got: f.Tok, Detail: "a conflict copy holds content no write made at its path"})
				}
				continue
			}
			if !ours.MatchString(p) {
				c.warn["foreign path in a commit"]++
				if len(c.warn) < 1000 && strings.Count(p, "/") <= 2 {
					c.warn["foreign: "+p]++
				}
				continue
			}
			c.cover["files checked"]++
			if !f.OK {
				c.bad(anomaly{Kind: "CORRUPT", Volume: t.Volume, Commit: id, Path: p, Got: f.Bad + " tok=" + f.Tok, Detail: "a file read from S3 is not the exact bytes of any write"})
				ft[p] = ent{Tok: "corrupt:" + f.Sha, Vid: f.Vid}
				continue
			}
			ft[p] = ent{Tok: f.Tok, Vid: f.Vid}
			w := c.toks[f.Tok]
			switch {
			case w == nil:
				c.bad(anomaly{Kind: "PHANTOM", Volume: t.Volume, Commit: id, Path: p, Got: f.Tok, Detail: "content no recorded write produced"})
			case w.Path != p:
				c.bad(anomaly{Kind: "MISPLACED", Volume: t.Volume, Commit: id, Path: p, Got: f.Tok, Want: w.Path, Detail: "content written to another path"})
			case row != nil && w.T0.After(ts(row.CreatedAt).Add(2*time.Second)):
				c.bad(anomaly{Kind: "FROM_THE_FUTURE", Volume: t.Volume, Commit: id, Path: p, Got: f.Tok, Detail: fmt.Sprintf("write started %s, commit row created %s", w.T0.Format(time.RFC3339Nano), row.CreatedAt)})
			}
		}
		c.trees[id] = ft
	}
}

// headChain replays each volume's head commits in seq order.
func (c *checker) headChain() {
	restoreTo := map[string]string{}
	apiWrite := map[string]*Ev{}
	for _, e := range c.evs {
		if e.Op == "restore" && e.Res == "ok" && e.Commit != "" {
			restoreTo[e.Commit] = e.Target
		}
		if e.Op == "api-write" && e.Res == "ok" && e.Commit != "" {
			apiWrite[e.Commit] = e
		}
	}
	for vol, rows := range c.byVol {
		var heads []*dbCommit
		for _, r := range rows {
			if r.OnHead && r.Seq != nil {
				heads = append(heads, r)
			}
		}
		sort.Slice(heads, func(i, j int) bool { return *heads[i].Seq < *heads[j].Seq })
		for i := 1; i < len(heads); i++ {
			h, prev := heads[i], heads[i-1]
			if h.Parent != "" && h.Parent != prev.ID {
				c.bad(anomaly{Kind: "CHAIN_BROKEN", Volume: vol, Commit: h.ID, Want: prev.ID, Got: h.Parent, Detail: "a head commit's parent is not the head before it"})
			}
			got, ok := c.trees[h.ID]
			H, ok2 := c.trees[prev.ID]
			if !ok || !ok2 {
				c.cover["head steps skipped (tree missing)"]++
				continue
			}
			var want ftree
			skip := map[string]bool{}
			if !c.strict(vol) && h.Kind != "restore" {
				c.cover["head steps not modelled (drive "+h.Kind+")"]++
				continue
			}
			switch h.Kind {
			case "restore":
				tgt := restoreTo[h.ID]
				if tgt == "" {
					c.cover["head steps skipped (restore not ours)"]++
					continue
				}
				T, ok := c.trees[tgt]
				if !ok {
					c.cover["head steps skipped (tree missing)"]++
					continue
				}
				want = T
			case "merge":
				want = H
				okAll := true
				for _, s := range h.Merged {
					sr := c.rows[s]
					M, ok1 := c.trees[s]
					var B ftree
					var ok2 bool
					if sr != nil {
						B, ok2 = c.trees[sr.Base]
					}
					if !ok1 || !ok2 {
						okAll = false
						break
					}
					want = mergeOne(B, M, want)
				}
				if !okAll {
					c.cover["head steps skipped (side or base tree missing)"]++
					continue
				}
			case "fast", "side", "api":
				if w := apiWrite[h.ID]; w != nil {
					want = H.clone()
					want[w.Path] = ent{Tok: w.Tok}
					break
				}
				B, ok := c.trees[h.Base]
				if h.Base == "" || !ok {
					c.cover["head steps skipped (base tree missing)"]++
					continue
				}
				want = mergeOne(B, got, H)
			default:
				c.cover["head steps skipped (kind "+h.Kind+")"]++
				continue
			}
			c.cover["head steps checked ("+h.Kind+")"]++
			for _, p := range diff(want, got, skip) {
				c.bad(anomaly{Kind: "MERGE_ORDER", Volume: vol, Commit: h.ID, Path: p, Want: describe(want, p), Got: describe(got, p),
					Detail: fmt.Sprintf("head seq %d kind %s (parent %s, base %s, merged %v) is not last-writer-wins over its inputs", *h.Seq, h.Kind, prev.ID, h.Base, h.Merged)})
			}
		}
	}
}

func (c *checker) forks() {
	for _, e := range c.evs {
		if e.Op != "fork" || e.Res != "ok" || e.NewVol == "" {
			continue
		}
		rows := c.byVol[e.NewVol]
		sort.Slice(rows, func(i, j int) bool { return seqOf(rows[i]) < seqOf(rows[j]) })
		if len(rows) == 0 {
			c.bad(anomaly{Kind: "FORK_MISSING", Volume: e.NewVol, Detail: "an acknowledged fork has no commits"})
			continue
		}
		first := rows[0]
		got, ok1 := c.trees[first.ID]
		want, ok2 := c.trees[e.Target]
		if !ok1 || !ok2 {
			c.cover["forks skipped (tree missing)"]++
			continue
		}
		c.cover["forks checked"]++
		for _, p := range diff(want, got, nil) {
			c.bad(anomaly{Kind: "FORK_MISMATCH", Volume: e.NewVol, Commit: first.ID, Path: p, Want: describe(want, p), Got: describe(got, p), Detail: "fork at " + e.Target})
		}
	}
}

func seqOf(r *dbCommit) int64 {
	if r.Seq == nil {
		return 1 << 62
	}
	return *r.Seq
}

// state is a mount's view after an op: path -> token ("" absent) for every
// path it is sure of; unsure paths are missing from sure.
type state struct {
	sure   map[string]string
	n      int64 // the op it follows
	t0, t1 time.Time
}

func (s *state) clone() *state {
	o := &state{sure: make(map[string]string, len(s.sure))}
	for k, v := range s.sure {
		o.sure[k] = v
	}
	return o
}

// matches compares a state with a commit tree on the paths the state is sure of.
func (s *state) matches(t ftree) (bool, string) {
	for p, tok := range s.sure {
		e, ok := t[p]
		if tok == "" && ok {
			return false, fmt.Sprintf("%s: want absent, got %s", p, e.Tok)
		}
		if tok != "" && (!ok || e.Tok != tok) {
			return false, fmt.Sprintf("%s: want %s, got %s", p, tok, describe(t, p))
		}
	}
	return true, ""
}

func (c *checker) baseState(commit string) *state {
	t, ok := c.trees[commit]
	if !ok {
		return &state{sure: map[string]string{}}
	}
	s := &state{sure: map[string]string{}}
	for p, e := range t {
		s.sure[p] = e.Tok
	}
	// Every other path of ours is known absent.
	for i := 0; i < 64; i++ {
		for _, p := range []string{fmt.Sprintf("/f%02d", i), fmt.Sprintf("/d%d/g%02d", i%3, i)} {
			if _, ok := s.sure[p]; !ok && ours.MatchString(p) {
				s.sure[p] = ""
			}
		}
	}
	return s
}

// mounts runs each mount's view through its own operations and checks every
// commit the mount made against those views.
func (c *checker) mounts() {
	byMount := map[string][]*Ev{}
	for _, e := range c.evs {
		if e.Mount != "" {
			byMount[e.Mount] = append(byMount[e.Mount], e)
		}
	}
	for m, evs := range byMount {
		if !c.strict(evs[0].Vol) {
			// Drive mode syncs other mounts' changes into a running mount,
			// so its view is not its own operations: only what a read saw is
			// checked (integrity), and quietLWW checks the outcome.
			for _, e := range evs {
				if e.Op == "read" && e.Res == "ok" && e.Saw != nil {
					c.cover["guest reads checked (integrity only)"]++
					if !e.Saw.OK {
						c.bad(anomaly{Kind: "GUEST_READ_CORRUPT", Mount: m, Volume: e.Vol, Path: e.Path, Got: e.Saw.Bad, At: fmt.Sprintf("op %d", e.N)})
					} else if w := c.toks[e.Saw.Tok]; w == nil || w.Path != e.Path {
						c.bad(anomaly{Kind: "GUEST_READ_MISPLACED", Mount: m, Volume: e.Vol, Path: e.Path, Got: e.Saw.Tok, At: fmt.Sprintf("op %d", e.N)})
					}
				}
			}
			continue
		}
		var states []*state
		cur := &state{sure: map[string]string{}}
		push := func(e *Ev) {
			s := cur.clone()
			s.n, s.t0, s.t1 = e.N, e.T0, e.T1
			states = append(states, s)
		}
		type ack struct {
			e     *Ev
			idx   int
			reset string    // the commit the mount was last switched to
			at    time.Time // when that switch completed
		}
		var reset string
		var resetAt time.Time
		recentDel := map[string]time.Time{}
		var acks []ack
		for _, e := range evs {
			switch e.Op {
			case "mount":
				cur = c.baseState(e.Mounted)
				reset, resetAt = e.Mounted, e.T1
				if _, ok := c.trees[e.Mounted]; !ok {
					c.cover["mount views unknown (no tree)"]++
				}
			case "pull":
				if e.Res == "ok" && e.Mounted != "" && e.Commit == "" && e.Mounted == reset {
					// The host found nothing to commit and stayed where it
					// was: the view is unchanged (anything pending that it
					// missed is reported by the ack check).
					push(e)
					acks = append(acks, ack{e, len(states) - 1, reset, resetAt})
				} else if e.Res == "ok" && e.Mounted != "" {
					// The pull's own commit is of the old view: record it,
					// then the switch.
					push(e)
					acks = append(acks, ack{e, len(states) - 1, reset, resetAt})
					cur = c.baseState(e.Mounted)
					reset, resetAt = e.Mounted, e.T1
					if _, ok := c.trees[e.Mounted]; !ok {
						c.cover["mount views unknown (no tree)"]++
					}
					// A delete made just before a pull can miss the pull's
					// commit (reported by the ack check) and land later:
					// such paths are unsure until the mount touches them.
					for p, at := range recentDel {
						if e.T0.Sub(at) < 10*time.Second {
							delete(cur.sure, p)
						}
					}
					push(e)
				} else if e.Res != "fail" {
					cur = &state{sure: map[string]string{}}
				}
			case "stop":
				if e.Res == "ok" {
					push(e)
					acks = append(acks, ack{e, len(states) - 1, reset, resetAt})
				}
			case "start":
				cur = &state{sure: map[string]string{}} // unknown until the pull after it
			case "write":
				switch e.Res {
				case "ok":
					cur.sure[e.Path] = e.Tok
				case "unknown":
					delete(cur.sure, e.Path)
				}
			case "delete":
				switch e.Res {
				case "ok":
					if e.Absent {
						if tok, ok := cur.sure[e.Path]; ok && tok != "" {
							c.bad(anomaly{Kind: "READ_MISMATCH", Mount: m, Path: e.Path, Want: tok, Got: "(absent)", At: fmt.Sprintf("op %d", e.N), Detail: "a delete found the file missing"})
						}
					}
					cur.sure[e.Path] = ""
					recentDel[e.Path] = e.T1
				case "unknown":
					delete(cur.sure, e.Path)
				}
			case "read":
				if e.Res != "ok" {
					break
				}
				got := ""
				if e.Saw != nil {
					got = e.Saw.Tok
					if !e.Saw.OK {
						c.bad(anomaly{Kind: "GUEST_READ_CORRUPT", Mount: m, Path: e.Path, Got: e.Saw.Bad, At: fmt.Sprintf("op %d", e.N)})
						break
					}
				}
				c.cover["guest reads checked"]++
				if want, ok := cur.sure[e.Path]; ok && want != got {
					c.bad(anomaly{Kind: "READ_MISMATCH", Mount: m, Volume: e.Vol, Path: e.Path, Want: orAbsent(want), Got: orAbsent(got), At: fmt.Sprintf("op %d %s", e.N, e.T0.Format(time.RFC3339Nano)),
						Detail: "the guest read something other than the mount's view"})
				}
				cur.sure[e.Path] = got
			case "commit":
				if e.Res == "ok" {
					push(e)
					acks = append(acks, ack{e, len(states) - 1, reset, resetAt})
				}
			}
			if e.Op == "write" || e.Op == "delete" || e.Op == "read" || e.Op == "mount" || e.Op == "start" {
				push(e)
			}
		}
		c.checkMountCommits(m, evs, states)
		for _, a := range acks {
			c.checkAck(m, a.e, states[a.idx], a.reset, a.at)
		}
	}
}

func orAbsent(s string) string {
	if s == "" {
		return "(absent)"
	}
	return s
}

// mountCommits are the commits a mount wrote, oldest first.
func (c *checker) mountCommits(m string) []*dbCommit {
	var out []*dbCommit
	for _, r := range c.rows {
		if r.MountID == m && (r.Kind == "side" || r.Kind == "fast") {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if ti, tj := ts(out[i].CreatedAt), ts(out[j].CreatedAt); !ti.Equal(tj) {
			return ti.Before(tj)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func (c *checker) checkMountCommits(m string, evs []*Ev, states []*state) {
	lo := 0
	for _, r := range c.mountCommits(m) {
		t, ok := c.trees[r.ID]
		if !ok {
			c.cover["mount commits skipped (tree missing)"]++
			continue
		}
		at := ts(r.CreatedAt)
		hi := -1
		for i, s := range states {
			if !s.t0.After(at) {
				hi = i
			}
		}
		if hi < 0 {
			continue
		}
		found := -1
		var why string
		for i := lo; i <= hi; i++ {
			ok, w := states[i].matches(t)
			if ok {
				found = i
				break
			}
			if i == hi {
				why = w
			}
		}
		c.cover["mount commits checked as cuts"]++
		if found < 0 {
			// Does any earlier state match? Then the history went backwards.
			back := -1
			for i := 0; i < lo; i++ {
				if ok, _ := states[i].matches(t); ok {
					back = i
				}
			}
			kind, detail := "NOT_A_CUT", "the commit is no prefix of the mount's operations: "+why
			if back >= 0 {
				kind, detail = "CUT_WENT_BACK", fmt.Sprintf("the commit matches op %d, before the op %d an earlier commit already held: %s", states[back].n, states[lo].n, why)
			}
			c.bad(anomaly{Kind: kind, Volume: r.VolumeID, Commit: r.ID, Mount: m, At: r.CreatedAt, Detail: detail})
			continue
		}
		lo = found
	}
}

// checkAck: the last commit the mount made by the time an acknowledged
// commit/stop/pull answered must hold the view at that point.
func (c *checker) checkAck(m string, e *Ev, s *state, reset string, resetAt time.Time) {
	var last *dbCommit
	limit := e.T1
	for _, r := range c.mountCommits(m) {
		if !ts(r.CreatedAt).After(limit) {
			last = r
		}
	}
	// A mount that made no commit since it was last switched (a pull, a
	// start) holds that commit: nothing of its own is unsaved.
	if reset != "" && (last == nil || ts(last.CreatedAt).Before(resetAt)) {
		last = c.rows[reset]
	}
	if e.Commit != "" && e.Outcome != "noop" && (e.Op == "commit" || e.Op == "pull") {
		last = c.rows[e.Commit]
	}
	if last == nil {
		// Nothing written by the mount: the view must still be its base.
		return
	}
	t, ok := c.trees[last.ID]
	if !ok {
		c.cover["acks skipped (tree missing)"]++
		return
	}
	c.cover["acks checked ("+e.Op+")"]++
	if ok, why := s.matches(t); !ok {
		c.bad(anomaly{Kind: "ACKED_" + strings.ToUpper(e.Op) + "_INCOMPLETE", Volume: e.Vol, Commit: last.ID, Mount: m, At: fmt.Sprintf("op %d %s", e.N, e.T1.Format(time.RFC3339Nano)),
			Detail: "the mount's last commit by the acknowledgement lacks acknowledged operations: " + why})
	}
}

// durability: every commit row of ours must be in S3 and readable from S3
// alone, and every acknowledged commit id must be one of them.
func (c *checker) durability() {
	for id, r := range c.rows {
		if r.Purged {
			c.cover["commits purged"]++
			continue
		}
		t := c.raw[id]
		switch {
		case !r.MetaFlushed:
			c.bad(anomaly{Kind: "META_NOT_FLUSHED", Volume: r.VolumeID, Commit: id, Detail: "meta_flushed is false after quiescence (kind " + r.Kind + ")"})
		case !r.S3Written:
			c.bad(anomaly{Kind: "NOT_IN_S3", Volume: r.VolumeID, Commit: id, Detail: "s3_written is false after quiescence (kind " + r.Kind + ")"})
		case t == nil:
			c.bad(anomaly{Kind: "MISSING_SCAN", Volume: r.VolumeID, Commit: id})
		case t.Err != "":
			c.bad(anomaly{Kind: "UNREADABLE_FROM_S3", Volume: r.VolumeID, Commit: id, Detail: t.Err})
		default:
			c.cover["commits read from S3 alone"]++
		}
	}
}

func (c *checker) report(w io.Writer) {
	ops := map[string]int{}
	var first, last time.Time
	for _, e := range c.evs {
		ops[e.Op+"."+e.Res]++
		if e.Op == "fault" {
			ops["fault:"+e.Note]++
		}
		if first.IsZero() || e.T0.Before(first) {
			first = e.T0
		}
		if e.T1.After(last) {
			last = e.T1
		}
	}
	fmt.Fprintf(w, "history: %d ops over %s\n", len(c.evs), last.Sub(first).Round(time.Second))
	printMap(w, "ops", ops)
	printMap(w, "coverage", c.cover)
	kinds := map[string]int{}
	for _, r := range c.rows {
		kinds[r.Kind]++
	}
	printMap(w, "commit kinds", kinds)
	printMap(w, "warnings", c.warn)
	byKind := map[string]int{}
	for _, a := range c.anoms {
		byKind[a.Kind]++
	}
	fmt.Fprintf(w, "ANOMALIES: %d\n", len(c.anoms))
	printMap(w, "anomalies by kind", byKind)
	sort.Slice(c.anoms, func(i, j int) bool { return c.anoms[i].Kind+c.anoms[i].At < c.anoms[j].Kind+c.anoms[j].At })
	for i, a := range c.anoms {
		if i >= 200 {
			fmt.Fprintf(w, "... %d more\n", len(c.anoms)-i)
			break
		}
		b, _ := json.Marshal(a)
		fmt.Fprintf(w, "  %s\n", b)
	}
}

func printMap(w io.Writer, title string, m map[string]int) {
	var ks []string
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	fmt.Fprintf(w, "%s:\n", title)
	for _, k := range ks {
		fmt.Fprintf(w, "  %-50s %d\n", k, m[k])
	}
}

// quietLWW (drive mode): a path whose last operation was a write, at least
// 30 s after every other operation on that path from any writer, ends with
// that write at the path in the volume's final head: the last write wins.
// A last delete that lost (its writer had not yet seen the version it
// would remove) is a warning, as eventual sync allows it.
func (c *checker) quietLWW() {
	type pop struct {
		e *Ev
	}
	ops := map[string]map[string][]*Ev{} // vol -> path -> acked ops
	for _, e := range c.evs {
		if (e.Op == "write" || e.Op == "delete" || e.Op == "api-write") && e.Res == "ok" && !e.Absent {
			if ops[e.Vol] == nil {
				ops[e.Vol] = map[string][]*Ev{}
			}
			ops[e.Vol][e.Path] = append(ops[e.Vol][e.Path], e)
		}
	}
	for vol, paths := range ops {
		if c.strict(vol) {
			continue
		}
		var final *dbCommit
		for _, r := range c.byVol[vol] {
			if r.OnHead && r.Seq != nil && (final == nil || *r.Seq > *final.Seq) {
				final = r
			}
		}
		if final == nil {
			continue
		}
		head, ok := c.trees[final.ID]
		if !ok {
			c.cover["quiet paths skipped (final tree missing)"]++
			continue
		}
		for p, es := range paths {
			sort.Slice(es, func(i, j int) bool { return es[i].T0.Before(es[j].T0) })
			last := es[len(es)-1]
			quiet := true
			for _, o := range es[:len(es)-1] {
				if o.T1.Add(30 * time.Second).After(last.T0) {
					quiet = false
				}
			}
			// A restore after it replaces the path's history.
			for _, e := range c.evs {
				if e.Vol == vol && e.Op == "restore" && e.T0.After(last.T0) {
					quiet = false
				}
			}
			if !quiet {
				continue
			}
			c.cover["quiet paths checked (drive)"]++
			got := describe(head, p)
			if last.Op == "delete" {
				if _, ok := head[p]; ok {
					c.warn["drive: a quiet last delete lost"]++
				}
				continue
			}
			if got != last.Tok {
				c.bad(anomaly{Kind: "LOST_LAST_WRITE", Volume: vol, Commit: final.ID, Path: p, Want: last.Tok, Got: got, At: fmt.Sprintf("op %d %s", last.N, last.T0.Format(time.RFC3339Nano)),
					Detail: "the path's last write, 30 s clear of any other operation on it, is not what the final head holds"})
			}
		}
	}
}
