package metad

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"strconv"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Events frames are built by hand: the tailer encodes every event of the
// volume once for all subscribers, and encoding/json's reflection was a
// visible share of metad's CPU per created file. The output is the JSON
// encoding/json produces for wire2.Events (same field names, omitempty
// rules, base64 for bytes, and its string escaping via a fallback for any
// string that is not plain ASCII), so clients decode it unchanged.

func appendJSONStr(b []byte, s string) []byte {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c >= 0x80 || c == '"' || c == '\\' || c == '<' || c == '>' || c == '&' {
			js, _ := json.Marshal(s) // escaping and invalid UTF-8 exactly as encoding/json
			return append(b, js...)
		}
	}
	b = append(b, '"')
	b = append(b, s...)
	return append(b, '"')
}

func appendU(b []byte, key string, v uint64) []byte {
	b = append(b, key...)
	return strconv.AppendUint(b, v, 10)
}

func appendI(b []byte, key string, v int64) []byte {
	b = append(b, key...)
	return strconv.AppendInt(b, v, 10)
}

func appendInodeJSON(b []byte, in *wire2.Inode) []byte {
	b = appendU(b, `{"ino":`, in.Ino)
	b = append(b, `,"y":`...)
	b = appendJSONStr(b, in.Type)
	b = appendU(b, `,"m":`, uint64(in.Mode))
	b = appendU(b, `,"u":`, uint64(in.Uid))
	b = appendU(b, `,"g":`, uint64(in.Gid))
	b = appendI(b, `,"s":`, in.Size)
	b = appendI(b, `,"mt":`, in.Mtime)
	b = appendI(b, `,"ct":`, in.Ctime)
	b = appendU(b, `,"nl":`, uint64(in.Nlink))
	b = appendU(b, `,"v":`, in.Ver)
	b = appendI(b, `,"nc":`, int64(in.NChunks))
	if in.Target != "" {
		b = append(b, `,"t":`...)
		b = appendJSONStr(b, in.Target)
	}
	if len(in.Inline) > 0 {
		b = append(b, `,"il":"`...)
		b = base64.StdEncoding.AppendEncode(b, in.Inline)
		b = append(b, '"')
	}
	if in.C1 != "" {
		b = append(b, `,"c1":`...)
		b = appendJSONStr(b, in.C1)
	}
	if in.LR != "" {
		b = append(b, `,"lr":`...)
		b = appendJSONStr(b, in.LR)
	}
	return append(b, '}')
}

func appendEventJSON(b []byte, e *wire2.Event) []byte {
	b = append(b, `{"st":`...)
	b = appendJSONStr(b, e.Stamp)
	b = append(b, `,"k":`...)
	b = appendJSONStr(b, e.Kind)
	b = append(b, `,"by":`...)
	b = appendJSONStr(b, e.By)
	if e.Epoch != "" {
		b = append(b, `,"ep":`...)
		b = appendJSONStr(b, e.Epoch)
	}
	if e.Parent != 0 {
		b = appendU(b, `,"p":`, e.Parent)
	}
	if e.Name != "" {
		b = append(b, `,"n":`...)
		b = appendJSONStr(b, e.Name)
	}
	if e.Parent2 != 0 {
		b = appendU(b, `,"p2":`, e.Parent2)
	}
	if e.Name2 != "" {
		b = append(b, `,"n2":`...)
		b = appendJSONStr(b, e.Name2)
	}
	if e.Ino != 0 {
		b = appendU(b, `,"ino":`, e.Ino)
	}
	if e.Ino2 != 0 {
		b = appendU(b, `,"ino2":`, e.Ino2)
	}
	if e.Flags != 0 {
		b = appendU(b, `,"f":`, uint64(e.Flags))
	}
	if e.Inode != nil {
		b = append(b, `,"in":`...)
		b = appendInodeJSON(b, e.Inode)
	}
	if e.Prev != 0 {
		b = appendU(b, `,"pv":`, e.Prev)
	}
	if e.Overwrote != "" {
		b = append(b, `,"ow":`...)
		b = appendJSONStr(b, e.Overwrote)
	}
	if e.WallNs != 0 {
		b = appendI(b, `,"w":`, e.WallNs)
	}
	if e.Batch {
		b = append(b, `,"lb":true`...)
	}
	return append(b, '}')
}

// eventsFrame: the complete FEvents frame (length prefix included), as
// wire.WriteFrame(w, wire2.FEvents, wire2.Events{evs, head}) writes it.
func eventsFrame(evs []wire2.Event, head string) []byte {
	b := make([]byte, 9, 9+64+len(evs)*256)
	b = append(b, `{"es":`...)
	if evs == nil {
		b = append(b, "null"...)
	} else {
		b = append(b, '[')
		for i := range evs {
			if i > 0 {
				b = append(b, ',')
			}
			b = appendEventJSON(b, &evs[i])
		}
		b = append(b, ']')
	}
	b = append(b, `,"head":`...)
	b = appendJSONStr(b, head)
	b = append(b, '}')
	js := len(b) - 9
	binary.BigEndian.PutUint32(b[0:4], uint32(1+4+js))
	b[4] = wire2.FEvents
	binary.BigEndian.PutUint32(b[5:9], uint32(js))
	return b
}
