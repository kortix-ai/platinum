// Copyright 2016 the Go-FUSE Authors. All rights reserved.
// Use of this source code is governed by a BSD-style
// license that can be found in the LICENSE file.

package fuse

const useSingleReader = false

func (r *fuseFD) write(req *request) Status {
	if req.outPayloadSize() == 0 {
		return ToStatus(r.writeReply(req, 2))
	}

	if req.readResult != nil {
		defer func() {
			req.readResult.Done()
			req.readResult = nil
		}()
		if ws, ok := req.readResult.(withSlice); ok {
			return r.writeWithSlice(req, ws)
		}

		// splice only what can be spliced (a file descriptor): for bytes
		// in memory trySplice took a pipe, grew it, wrote the header into
		// it and drained it again before falling back, three syscalls per
		// READ, and a 1 MiB READ failed the grow (pipe-max-size) and logged
		if r.server.canSplice && !r.server.opts.DisableSplice && spliceable(req.readResult) {
			err := r.trySplice(req, req.readResult)
			if err == nil {
				return OK
			}
			if err != errRecoverSplice {
				r.server.opts.Logger.Println("trySplice:", err)
			}
		}

		req.outPayload, req.status = req.readResult.Bytes(req.outPayload)
		req.serializeHeader(len(req.outPayload))
	}

	return ToStatus(r.writeReply(req, 3))
}
