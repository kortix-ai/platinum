package main

// A read_file payload sent gzip-encoded (/v1/vsock-rpc-stream), when the
// control plane asks for it with `X-Pt-Payload-Encoding: gzip`.
//
// Why: every byte of a file read crosses this host's NIC and the control
// plane's, and on 1 GbE hosts that is the whole cost of a large read. Prod
// us-east 2026-12-26: the guest's vsock leg reads 1.7-2.8 GB/s and the control
// plane relays ~105 MB/s on one stream at ~30% of a core, but a 179 MB read
// (128 MiB of base64) took 1.6-1.9 s: the OVH host's NIC is 1000 Mb/s. Huffman
// coding (no LZ matching) packs text 6-7 bits a byte (base64: 0.752, source
// code: 0.64) at 150-300 MB/s a stream and passes random bytes through as
// stored blocks (0.8 GB/s), so it is never slower than the link it saves.
//
// The wire is the plain one with the payload encoded: the 4-byte length and
// JSON ack exactly as the guest sent them, then ONE gzip member holding the
// payload. The member is only sent for an ok ack with a payload of 1 byte to
// maxReadFileBytes (the answer carries `X-Pt-Payload-Encoding: gzip`); any
// other answer is the plain wire, so the control plane needs the response
// header, never a guess. An old host ignores the request header and answers
// plain, which is why the control plane reads the response header.
//
// Exactness: the payload length is read from the ack the way the control
// plane's planRead reads it (`returned` when present, nothing when `eof` says
// the window is empty, else `size`). The guest's bytes are copied through a
// limit of that length; a guest that sends fewer bytes (the file shrank) or
// fails part way aborts the HTTP response before the gzip trailer, so the
// control plane reads a cut body and the client's decoder fails: never a
// valid gzip member of the wrong length.

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/klauspost/compress/gzip"
)

// payloadEncodingHeader is both the control plane's ask and this host's answer.
const payloadEncodingHeader = "X-Pt-Payload-Encoding"

// maxReadFileAckBytes bounds the guest's read_file ack (the control plane's MAX_STREAM_RPC_ACK_BYTES).
const maxReadFileAckBytes = 64 * 1024

// wantsPayloadGzip: the control plane asked for a gzip-encoded payload.
func wantsPayloadGzip(h http.Header) bool {
	return strings.EqualFold(strings.TrimSpace(h.Get(payloadEncodingHeader)), "gzip")
}

type readFileAck struct {
	OK       bool   `json:"ok"`
	Size     int64  `json:"size"`
	Returned *int64 `json:"returned"`
	EOF      bool   `json:"eof"`
}

// readReadFileFrame reads the guest's framed read_file ack. It returns the
// bytes it took from conn (the frame exactly as received, or as much of it as
// arrived) and the payload length that follows (0 for a failed ack). An error
// means the ack is missing or malformed: the bytes taken are still returned,
// so the caller can relay them on the plain wire as if it had never looked.
func readReadFileFrame(conn io.Reader) ([]byte, int64, error) {
	var prefix [4]byte
	if n, err := io.ReadFull(conn, prefix[:]); err != nil {
		return prefix[:n], 0, fmt.Errorf("read ack length: %w", err)
	}
	n := binary.BigEndian.Uint32(prefix[:])
	if n == 0 || n > maxReadFileAckBytes {
		return prefix[:], 0, fmt.Errorf("invalid ack length %d", n)
	}
	frame := make([]byte, 4+int(n))
	copy(frame, prefix[:])
	if got, err := io.ReadFull(conn, frame[4:]); err != nil {
		return frame[:4+got], 0, fmt.Errorf("read ack: %w", err)
	}
	var ack readFileAck
	if err := json.Unmarshal(frame[4:], &ack); err != nil {
		return frame, 0, fmt.Errorf("parse ack: %w", err)
	}
	if !ack.OK {
		return frame, 0, nil
	}
	var payload int64
	switch {
	case ack.Returned != nil:
		payload = *ack.Returned
	case ack.EOF:
		payload = 0
	default:
		payload = ack.Size
	}
	if payload < 0 {
		return frame, 0, fmt.Errorf("invalid payload length %d", payload)
	}
	return frame, payload, nil
}

// relayReadFileGzip answers a read_file whose payload the control plane asked
// to have gzip-encoded. It writes the status itself; a non-nil error after
// that means the body was cut and the caller must abort the response. An ack
// it cannot read is not encoded: the bytes taken and the rest go on the plain
// wire, so the control plane meets the same short or malformed reply, and
// answers the same way, as when it did not ask.
func relayReadFileGzip(w http.ResponseWriter, conn io.Reader, sandboxID string, maxPayload int64) error {
	frame, payload, err := readReadFileFrame(conn)
	encode := err == nil && payload > 0 && payload <= maxPayload
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Pt-Sandbox", sandboxID)
	if encode {
		w.Header().Set(payloadEncodingHeader, "gzip")
	}
	w.WriteHeader(http.StatusOK)
	if _, err := w.Write(frame); err != nil {
		return fmt.Errorf("write ack: %w", err)
	}
	flusher, _ := w.(http.Flusher)
	if !encode {
		// The plain wire: whatever follows the ack, under the handler's own cap.
		_, err := io.Copy(w, io.LimitReader(conn, maxPayload+4+maxWriteFileHeaderBytes))
		if flusher != nil {
			flusher.Flush()
		}
		if err != nil && err != io.EOF {
			return fmt.Errorf("copy payload: %w", err)
		}
		return nil
	}
	gz, err := gzip.NewWriterLevel(w, gzip.HuffmanOnly)
	if err != nil {
		return fmt.Errorf("gzip writer: %w", err)
	}
	copied, err := io.Copy(gz, io.LimitReader(conn, payload))
	if err != nil {
		return fmt.Errorf("copy payload (%d/%d): %w", copied, payload, err)
	}
	if copied != payload {
		return fmt.Errorf("guest sent %d of %d payload bytes", copied, payload)
	}
	if err := gz.Close(); err != nil {
		return fmt.Errorf("gzip close: %w", err)
	}
	if flusher != nil {
		flusher.Flush()
	}
	return nil
}
