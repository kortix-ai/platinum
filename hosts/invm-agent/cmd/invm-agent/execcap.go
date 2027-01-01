package main

// exec with a reply cap (req.MaxOutputBytes), for an org the control plane
// allows more than 16 MiB of output (apps/api/src/config.ts
// orgExecOutputMaxBytes, up to 256 MiB). Without the field exec captures and
// answers exactly as it always has.
//
// With it:
//   - the cap is min(max_output_bytes, execOutputCeilingBytes);
//   - both streams together keep at most the cap: past it the command still
//     runs to its end and its pipes are still drained (closing them would kill
//     it with SIGPIPE), but the bytes are dropped;
//   - the bytes are kept in chunks, never one buffer that doubles as it grows;
//   - the reply is written straight from the chunks, JSON-escaped on the way
//     out, the same bytes json.Marshal would write (execcap_test.go holds it to
//     that), without building the strings or the encoded reply in memory. A
//     171 MiB reply used to take ~4x its size here (buffer growth, the string
//     copy, json.Marshal's buffer and its copy); now it is the capture;
//   - a reply over the cap is not sent: a small one says so instead
//     (output_too_large, output_bytes), which the control plane answers as 413.

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"sync/atomic"
	"unicode/utf8"
)

// execOutputCeilingBytes is the most any exec reply holds, whatever it asks
// for. The control plane's EXEC_REPLY_CEILING_BYTES and the host agent's
// maxLargeReplyBytes hold the same number.
const execOutputCeilingBytes = 256 * 1024 * 1024

// execChunkBytes is one capture chunk. A variable so a test can make chunk
// boundaries fall everywhere.
var execChunkBytes = 1024 * 1024

// execCapture is one capped exec's shared count of both streams.
type execCapture struct {
	limit int64
	total atomic.Int64 // bytes the command wrote to both streams
	over  atomic.Bool
}

// writeCapped keeps p unless the streams together are past the limit. Called
// with o.mu held.
func (o *execOut) writeCapped(p []byte) {
	if o.capture.total.Add(int64(len(p))) > o.capture.limit {
		o.capture.over.Store(true)
	}
	if o.capture.over.Load() {
		o.chunks = nil // nothing kept is sent once over; free it now
		return
	}
	for len(p) > 0 {
		if len(o.chunks) == 0 || len(o.chunks[len(o.chunks)-1]) == cap(o.chunks[len(o.chunks)-1]) {
			o.newChunk()
		}
		last := o.chunks[len(o.chunks)-1]
		k := copy(last[len(last):cap(last)], p)
		o.chunks[len(o.chunks)-1] = last[:len(last)+k]
		p = p[k:]
	}
}

// newChunk starts the next chunk. A UTF-8 sequence the full chunk ends in the
// middle of moves to the new one, so no rune spans two chunks and escaping
// chunk by chunk writes what escaping the whole would.
func (o *execOut) newChunk() {
	next := make([]byte, 0, execChunkBytes)
	if n := len(o.chunks); n > 0 {
		last := o.chunks[n-1]
		if t := incompleteRuneTail(last); t > 0 {
			next = append(next, last[len(last)-t:]...)
			o.chunks[n-1] = last[:len(last)-t]
		}
	}
	o.chunks = append(o.chunks, next)
}

// incompleteRuneTail is how many bytes at the end of b start a UTF-8 sequence
// that b does not finish (0 when none). A sequence that can never be valid is
// complete: decoding takes it one byte at a time wherever it is cut.
func incompleteRuneTail(b []byte) int {
	for i := 1; i <= utf8.UTFMax-1 && i <= len(b); i++ {
		c := b[len(b)-i]
		if c < utf8.RuneSelf {
			return 0
		}
		if utf8.RuneStart(c) {
			if utf8.FullRune(b[len(b)-i:]) {
				return 0
			}
			return i
		}
	}
	return 0
}

// sealChunks returns what was captured, and nothing once the cap was passed.
func (o *execOut) sealChunks() [][]byte {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.sealed = true
	c := o.chunks
	o.chunks = nil
	if o.capture.over.Load() {
		return nil
	}
	return c
}

// jsonSink is where an escaped string goes: the connection, or a counter.
type jsonSink interface {
	Write([]byte) (int, error)
	WriteString(string) (int, error)
	WriteByte(byte) error
}

type countSink struct{ n int64 }

func (s *countSink) Write(p []byte) (int, error)       { s.n += int64(len(p)); return len(p), nil }
func (s *countSink) WriteString(p string) (int, error) { s.n += int64(len(p)); return len(p), nil }
func (s *countSink) WriteByte(byte) error              { s.n++; return nil }

const jsonHex = "0123456789abcdef"

// invalidUTF8 is what this build's json.Marshal writes for one invalid UTF-8
// byte: the six characters \ufffd up to Go 1.26 (the toolchain go.mod pins),
// the rune itself from Go 1.27. Asked once, so the capped reply stays the
// bytes an uncapped one is whatever toolchain builds the agent.
var invalidUTF8 = func() string {
	b, _ := json.Marshal("\xff")
	return string(b[1 : len(b)-1])
}()

// htmlSafe is encoding/json's htmlSafeSet: printable ASCII except " \ < > &.
func htmlSafe(b byte) bool {
	return b >= 0x20 && b < utf8.RuneSelf && b != '"' && b != '\\' && b != '<' && b != '>' && b != '&'
}

// writeJSONStringBody escapes src as json.Marshal escapes a string's contents
// (encoding/json appendString with escapeHTML): <, >, & and control bytes as
// \u00XX (\b \f \n \r \t short), invalid UTF-8 as �, U+2028/U+2029 escaped.
func writeJSONStringBody(dst jsonSink, src []byte) {
	start := 0
	for i := 0; i < len(src); {
		if b := src[i]; b < utf8.RuneSelf {
			if htmlSafe(b) {
				i++
				continue
			}
			_, _ = dst.Write(src[start:i])
			switch b {
			case '\\', '"':
				_ = dst.WriteByte('\\')
				_ = dst.WriteByte(b)
			case '\b':
				_, _ = dst.WriteString(`\b`)
			case '\f':
				_, _ = dst.WriteString(`\f`)
			case '\n':
				_, _ = dst.WriteString(`\n`)
			case '\r':
				_, _ = dst.WriteString(`\r`)
			case '\t':
				_, _ = dst.WriteString(`\t`)
			default:
				_, _ = dst.WriteString(`\u00`)
				_ = dst.WriteByte(jsonHex[b>>4])
				_ = dst.WriteByte(jsonHex[b&0xF])
			}
			i++
			start = i
			continue
		}
		c, size := utf8.DecodeRune(src[i:])
		if c == utf8.RuneError && size == 1 {
			_, _ = dst.Write(src[start:i])
			_, _ = dst.WriteString(invalidUTF8)
			i += size
			start = i
			continue
		}
		if c == '\u2028' || c == '\u2029' {
			_, _ = dst.Write(src[start:i])
			_, _ = dst.WriteString(`\u202`)
			_ = dst.WriteByte(jsonHex[c&0xF])
			i += size
			start = i
			continue
		}
		i += size
	}
	_, _ = dst.Write(src[start:])
}

func writeJSONString(dst jsonSink, chunks [][]byte) {
	_ = dst.WriteByte('"')
	for _, c := range chunks {
		writeJSONStringBody(dst, c)
	}
	_ = dst.WriteByte('"')
}

func jsonStringLen(chunks [][]byte) int64 {
	var c countSink
	writeJSONString(&c, chunks)
	return c.n
}

func chunksLen(chunks [][]byte) (n int64) {
	for _, c := range chunks {
		n += int64(len(c))
	}
	return n
}

// The reply is marshalled with these in place of the outputs, then written with
// the outputs escaped where they stand. NUL keeps them from matching anything
// else in a reply (its other strings are "timeout" or nothing).
const (
	stdoutMark = "\x00pt-exec-stdout\x00"
	stderrMark = "\x00pt-exec-stderr\x00"
)

// writeExecReply writes exec's framed reply for out with these outputs: the
// bytes writeJSON(c, out-with-the-outputs-as-strings) would, or, when that
// would pass limit, a small output_too_large reply instead.
func writeExecReply(w io.Writer, d execDone, stdout, stderr [][]byte, overBytes int64, limit int64) error {
	tooLarge := func(n int64) error {
		out := d.reply("", "")
		out.OK, out.Error, out.OutputTooLarge, out.OutputBytes = false, "output_too_large", true, n
		return writeFrame(w, out)
	}
	if overBytes > 0 {
		return tooLarge(overBytes)
	}
	skel := d.reply("", "")
	if chunksLen(stdout) > 0 {
		skel.Stdout = stdoutMark
	}
	if chunksLen(stderr) > 0 {
		skel.Stderr = stderrMark
	}
	b, err := json.Marshal(skel)
	if err != nil {
		return err
	}
	type part struct {
		mark   []byte
		chunks [][]byte
	}
	var parts []part
	for _, p := range []struct {
		set    bool
		mark   string
		chunks [][]byte
	}{{skel.Stdout != "", stdoutMark, stdout}, {skel.Stderr != "", stderrMark, stderr}} {
		if p.set {
			m, _ := json.Marshal(p.mark)
			parts = append(parts, part{m, p.chunks})
		}
	}
	total := int64(len(b))
	for _, p := range parts {
		total += jsonStringLen(p.chunks) - int64(len(p.mark))
	}
	if total > limit {
		return tooLarge(total)
	}
	bw := bufio.NewWriterSize(w, 64*1024)
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(total))
	_, _ = bw.Write(hdr[:])
	rest := b
	for _, p := range parts {
		i := bytes.Index(rest, p.mark)
		_, _ = bw.Write(rest[:i])
		writeJSONString(bw, p.chunks)
		rest = rest[i+len(p.mark):]
	}
	_, _ = bw.Write(rest)
	return bw.Flush()
}

// writeFrame is writeJSON for any writer: [u32 BE length][JSON].
func writeFrame(w io.Writer, v any) error {
	b, _ := json.Marshal(v)
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(b)))
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	_, err := w.Write(b)
	return err
}

// handleExecCapped runs exec with a reply cap and writes its reply.
func handleExecCapped(c net.Conn, r req) error {
	limit := r.MaxOutputBytes
	if limit > execOutputCeilingBytes {
		limit = execOutputCeilingBytes
	}
	capture := &execCapture{limit: limit}
	d := runExec(r.Cmd, r.TimeoutMs, capture)
	if d.early != nil {
		return writeJSON(c, *d.early)
	}
	stdout, stderr := d.so.sealChunks(), d.se.sealChunks()
	var over int64
	if capture.over.Load() {
		over = capture.total.Load()
	}
	return writeExecReply(c, d, stdout, stderr, over, limit)
}
