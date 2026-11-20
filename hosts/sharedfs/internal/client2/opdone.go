package client2

// Which of this client's request ids may still be resent.
//
// metad keeps an idempotency record per request ("op", cid, epoch, id) so a
// resend of a request that already committed is answered instead of applied
// twice. A lease batch is resent for as long as its holder is cut off, and
// replayed from the journal at the next start until its commit line is
// written, so metad used to keep every record of a lease holder for as long
// as it held a lease: for a mount that is forever.
//
// The client knows better: a batch id is open from the moment its send
// line is journaled (before it is first sent) until the commit line that
// covers it (sendBatch, sendAround, dropAround); the shared-mode op
// sendAround resends with one id is open until it is answered. Every other
// request is resent only until its deadline, which metad's OpRetain covers.
// ORenew carries Done = the smallest open id (or the next id when none is
// open): no request of this client epoch below it will be sent again, so
// metad may trim its records (TrimOps). A batch of a lease that is lost or
// stopped with its journal kept stays open for the rest of the process:
// its records are kept.

type opOpen struct {
	l  *lease
	to uint64 // journal seq the request covers through (0: until closed by id)
}

// newOpenID takes a request id for a send of l covering journal seqs
// through to (0: closed by closeID), open from now on. Taken and opened in
// one step: doneBelow never sees the id taken but not yet open.
func (c *Client) newOpenID(l *lease, to uint64) uint64 {
	c.omu.Lock()
	defer c.omu.Unlock()
	id := c.k.nextID.Add(1)
	if c.opens == nil {
		c.opens = map[uint64]opOpen{}
	}
	c.opens[id] = opOpen{l: l, to: to}
	return id
}

// closeID: id will not be sent again.
func (c *Client) closeID(id uint64) {
	c.omu.Lock()
	delete(c.opens, id)
	c.omu.Unlock()
}

// closeThrough: l committed through journal seq to; the batches it covers
// will not be sent again.
func (c *Client) closeThrough(l *lease, to uint64) {
	c.omu.Lock()
	for id, o := range c.opens {
		if o.l == l && o.to != 0 && o.to <= to {
			delete(c.opens, id)
		}
	}
	c.omu.Unlock()
}

// closeLease: l's journal is gone (released, or its loss is recorded):
// none of its requests will be sent again, not even by a replay.
func (c *Client) closeLease(l *lease) {
	c.omu.Lock()
	for id, o := range c.opens {
		if o.l == l {
			delete(c.opens, id)
		}
	}
	c.omu.Unlock()
}

// doneBelow: no request id of this client below it will be sent again.
func (c *Client) doneBelow() uint64 {
	c.omu.Lock()
	defer c.omu.Unlock()
	d := c.k.nextID.Load() + 1
	for id := range c.opens {
		d = min(d, id)
	}
	return d
}
