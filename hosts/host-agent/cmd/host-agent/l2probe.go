package main

import (
	"os"
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
)

// l2ProbeWire is one L2 cache node's object sample, sent by the CP so this
// host can say which of those objects it already holds in its own chunk
// cache. Empty entries are volume-block frames, which have no L1 path; they
// stay in the list so indices line up with the node's sample.
type l2ProbeWire struct {
	Node string   `json:"node"`
	At   string   `json:"at"`
	SHAs []string `json:"shas"`
}

type l2ProbeAnswer struct {
	Node    string `json:"node"`
	At      string `json:"at"`
	Checked int    `json:"checked"`
	Present []int  `json:"present"`
}

var l2Probe struct {
	sync.Mutex
	running bool
	last    string // node+at of the latest probe taken, so a resend is not re-run
	answer  *l2ProbeAnswer
}

// takeL2Probe stats each sampled object in the local chunk cache, off the
// heartbeat goroutine: ~512 stats, once per node sample every few minutes.
func takeL2Probe(p *l2ProbeWire) {
	if p == nil || p.Node == "" || len(p.SHAs) > 512 {
		return
	}
	key := p.Node + "@" + p.At
	l2Probe.Lock()
	if l2Probe.running || l2Probe.last == key {
		l2Probe.Unlock()
		return
	}
	l2Probe.running, l2Probe.last = true, key
	l2Probe.Unlock()
	go func() {
		ans := &l2ProbeAnswer{Node: p.Node, At: p.At, Present: []int{}}
		for i, sha := range p.SHAs {
			if len(sha) != 64 {
				continue
			}
			ans.Checked++
			if _, err := os.Stat(cas.LocalChunkPath(sha)); err == nil {
				ans.Present = append(ans.Present, i)
			}
		}
		l2Probe.Lock()
		l2Probe.answer, l2Probe.running = ans, false
		l2Probe.Unlock()
	}()
}

// pendingL2ProbeAnswer hands the latest answer to the next beat exactly once.
func pendingL2ProbeAnswer() *l2ProbeAnswer {
	l2Probe.Lock()
	defer l2Probe.Unlock()
	a := l2Probe.answer
	l2Probe.answer = nil
	return a
}

// requeueL2ProbeAnswer puts back an answer whose beat never arrived, unless a
// newer one has already replaced it.
func requeueL2ProbeAnswer(a *l2ProbeAnswer) {
	if a == nil {
		return
	}
	l2Probe.Lock()
	if l2Probe.answer == nil {
		l2Probe.answer = a
	}
	l2Probe.Unlock()
}
