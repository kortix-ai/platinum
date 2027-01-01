package metad

import (
	"bufio"
	"errors"
	"log"
	"net/http"
)

// serveReach streams volume vol's reach (Reach: every chunk its head, its
// retained snapshots, its children's fork stamps and its history after the
// floor name), one sha256 hex per line, then "end". A volume metad does not
// have answers 404; the block sweep then counts nothing for it.
func (s *Server) serveReach(w http.ResponseWriter, vol string) {
	bw := bufio.NewWriterSize(w, 256<<10)
	started := false
	var werr error
	_, err := Reach(s.kv, s.cfg.Prefix, vol, nil, func(sha string) {
		if werr != nil {
			return
		}
		if !started {
			w.Header().Set("Content-Type", "text/plain")
			started = true
		}
		if _, werr = bw.WriteString(sha); werr == nil {
			werr = bw.WriteByte('\n')
		}
	})
	if errors.Is(err, errNoVolume) && !started {
		http.Error(w, "no such volume", 404)
		return
	}
	if err == nil {
		err = werr
	}
	if err != nil {
		// no "end": the reader sees a cut reach and aborts
		log.Printf("metad reach %s: %v", vol, err)
		if !started {
			http.Error(w, err.Error(), 503)
		}
		bw.Flush()
		return
	}
	bw.WriteString("end\n")
	bw.Flush()
}
