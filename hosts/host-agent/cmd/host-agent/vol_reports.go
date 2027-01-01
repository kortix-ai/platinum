package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// The host's reports to the control plane that are on no commit's
// acknowledgement path (vol_v 17): blocks a fast ack left pending reached S3
// (vold flushedLoop), a commit's inline metadata reached S3 (vold
// metaFlushLoop), and where a format 2 upload stored a pack (the chunk
// writer's reporter). Each used to be a request of its own, about three and a
// half per save on prod; now whatever is queued from every commit and upload
// on the host goes in one POST vol/reports, each item answered as its own
// route would answer it.
//
// A send goes out once the oldest queued item has waited its linger, or the
// batch is full. A stored report waits volReportStoredLinger, so the packs a
// write finishes together go together and the next write's claims see them
// soon after. A flushed report waits nothing: vold already gathered a tick's
// worth. Metadata waits volReportMetaLinger for company, on a sender of its
// own (volMetaReports), because the control plane reads every object in S3
// before it answers it and a chunk write's caller waits for its stored
// reports. At most volReportInFlight sends run at once per sender, and what
// is queued meanwhile goes with the next.
//
// Only while vold.CPTakesReports: a control plane that answers the route 404
// (rolled back) turns it off, and every item of that send, and every report
// after it, goes on its own route as before.

var (
	volReportStoredLinger = 25 * time.Millisecond
	volReportMetaLinger   = 250 * time.Millisecond
)

const (
	volReportInFlight = 2
	// volReportItemsMax: items of each kind per send (the control plane takes
	// up to 256, VOL_REPORT_ITEMS_MAX), and volReportShasMax flushed blocks
	// over all of them (it takes 20000).
	volReportItemsMax = 128
	volReportShasMax  = 16_000
	volReportTimeout  = 15 * time.Second
)

type volReportKind int

const (
	volReportFlushed volReportKind = iota
	volReportMeta
	volReportStored
)

type volReportItem struct {
	ctx   context.Context
	kind  volReportKind
	body  any
	shas  int // flushed blocks it carries
	due   time.Time
	reply chan volReportReply
}

type volReportReply struct {
	err error
	// fallback: the control plane has no batched route; send it on its own.
	fallback bool
}

// errVolReportsGone is an item the batched route could not take because the
// control plane has none: the caller sends it on its own route.
var errVolReportsGone = errors.New("vol reports: the control plane has no batched route")

type volReporter struct {
	mu       sync.Mutex
	q        []*volReportItem
	wake     chan struct{}
	inflight chan struct{}
	once     sync.Once
	// post sends one batch (a variable for tests).
	post func(ctx context.Context, body map[string]any, out any) error
}

// Two senders: a chunk write's caller waits for its stored reports, and the
// control plane checks every metadata object in S3 before it answers a
// meta-flushed item (~100 ms), so the two never share a request. Flushed
// reports (a statement each) go with the stored ones.
var (
	volReports     = &volReporter{}
	volMetaReports = &volReporter{}
)

func (r *volReporter) start() {
	r.once.Do(func() {
		r.wake = make(chan struct{}, 1)
		r.inflight = make(chan struct{}, volReportInFlight)
		if r.post == nil {
			r.post = func(ctx context.Context, body map[string]any, out any) error {
				return volPostEnc(ctx, volPath("reports"), body, out, volReportTimeout, true)
			}
		}
		go r.loop()
	})
}

// do queues one item and waits for its answer. errVolReportsGone: send it on
// its own route.
func (r *volReporter) do(ctx context.Context, kind volReportKind, body any, shas int, linger time.Duration) error {
	r.start()
	it := &volReportItem{ctx: ctx, kind: kind, body: body, shas: shas, due: time.Now().Add(linger), reply: make(chan volReportReply, 1)}
	r.mu.Lock()
	r.q = append(r.q, it)
	r.mu.Unlock()
	r.poke()
	select {
	case rep := <-it.reply:
		if rep.fallback {
			return errVolReportsGone
		}
		return rep.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// doMany queues items together and waits for every answer, in order.
func (r *volReporter) doMany(ctx context.Context, kind volReportKind, bodies []any, shas []int, linger time.Duration) ([]error, error) {
	r.start()
	due := time.Now().Add(linger)
	items := make([]*volReportItem, len(bodies))
	r.mu.Lock()
	for i, b := range bodies {
		items[i] = &volReportItem{ctx: ctx, kind: kind, body: b, shas: shas[i], due: due, reply: make(chan volReportReply, 1)}
	}
	r.q = append(r.q, items...)
	r.mu.Unlock()
	r.poke()
	errs := make([]error, len(items))
	for i, it := range items {
		select {
		case rep := <-it.reply:
			if rep.fallback {
				return nil, errVolReportsGone
			}
			errs[i] = rep.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return errs, nil
}

func (r *volReporter) poke() {
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

// loop sends a batch whenever the oldest queued item is due or a batch is
// full, and a send slot is free.
func (r *volReporter) loop() {
	for {
		r.mu.Lock()
		queued := len(r.q) > 0
		var wait time.Duration
		if queued {
			due := r.q[0].due
			for _, it := range r.q[1:] {
				if it.due.Before(due) {
					due = it.due
				}
			}
			wait = time.Until(due)
			if r.fullLocked() {
				wait = 0
			}
		}
		r.mu.Unlock()
		if !queued {
			<-r.wake
			continue
		}
		if wait > 0 {
			t := time.NewTimer(wait)
			select {
			case <-t.C:
			case <-r.wake:
				t.Stop()
				continue
			}
		}
		r.inflight <- struct{}{}
		batch := r.take()
		if len(batch) == 0 {
			<-r.inflight
			continue
		}
		go func() {
			defer func() { <-r.inflight }()
			r.send(batch)
		}()
	}
}

// fullLocked: a send would carry a whole batch already.
func (r *volReporter) fullLocked() bool {
	var n [3]int
	shas := 0
	for _, it := range r.q {
		n[it.kind]++
		shas += it.shas
	}
	return n[volReportFlushed] >= volReportItemsMax || n[volReportMeta] >= volReportItemsMax || n[volReportStored] >= volReportItemsMax || shas >= volReportShasMax
}

// take is the next batch: everything queued, up to the bounds, in order. An
// item whose caller gave up is dropped.
func (r *volReporter) take() []*volReportItem {
	r.mu.Lock()
	defer r.mu.Unlock()
	var n [3]int
	shas := 0
	var batch, rest []*volReportItem
	for _, it := range r.q {
		if it.ctx.Err() != nil {
			continue
		}
		if n[it.kind] >= volReportItemsMax || (it.shas > 0 && shas+it.shas > volReportShasMax && shas > 0) {
			rest = append(rest, it)
			continue
		}
		n[it.kind]++
		shas += it.shas
		batch = append(batch, it)
	}
	r.q = rest
	return batch
}

func (r *volReporter) send(batch []*volReportItem) {
	body := map[string]any{}
	var groups [3][]*volReportItem
	var parts [3][]any
	for _, it := range batch {
		groups[it.kind] = append(groups[it.kind], it)
		parts[it.kind] = append(parts[it.kind], it.body)
	}
	for k, name := range [3]string{"flushed", "metaFlushed", "stored"} {
		if len(parts[k]) > 0 {
			body[name] = parts[k]
		}
	}
	var out map[string][]json.RawMessage
	ctx, cancel := context.WithTimeout(context.Background(), volReportTimeout)
	err := r.post(ctx, body, &out)
	cancel()
	var he *httpStatusError
	// The route answers 200 or refuses the whole body (400); a 404 or 405 is
	// a control plane without it.
	if errors.As(err, &he) && (he.status == http.StatusNotFound || he.status == http.StatusMethodNotAllowed) {
		if vold.SetCPLacksReports() {
			log.Printf("[host-agent] vol reports: the control plane has no batched route (%d); reports go one route each until a commit answer says it takes them", he.status)
		}
		for _, it := range batch {
			it.reply <- volReportReply{fallback: true}
		}
		return
	}
	for k, name := range [3]string{"flushed", "metaFlushed", "stored"} {
		answers := out[name]
		for i, it := range groups[k] {
			switch {
			case err != nil:
				it.reply <- volReportReply{err: err}
			case i >= len(answers):
				it.reply <- volReportReply{err: errors.New("vol reports: the control plane answered no item")}
			default:
				it.reply <- volReportReply{err: volReportItemErr(answers[i])}
			}
		}
	}
}

// volReportItemErr is one item's answer as its own route's error would be:
// nil for a 2xx, an *httpStatusError carrying the status and body otherwise.
func volReportItemErr(raw json.RawMessage) error {
	var st struct {
		Status int `json:"status"`
	}
	if err := json.Unmarshal(raw, &st); err != nil || st.Status == 0 {
		return errors.New("vol reports: an item answer without a status")
	}
	if st.Status >= 200 && st.Status < 300 {
		return nil
	}
	return &httpStatusError{status: st.Status, body: string(raw)}
}
