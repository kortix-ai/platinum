// Guest exec frames for the large-reply tests, built in memory (never a
// fixture on disk). The largest read measured: a file is read with
// `[ -f p ] || exit 2; base64 < p` (GNU base64, 76-column lines), and the
// largest test file is itself base64 text (178,956,972 bytes), so one exec
// returns 241,748,892 bytes of stdout: 3,139,596 lines of 76 + "\n",
// 244,888,488 bytes once each "\n" is escaped, a 244,888,525-byte frame.

const enc = (t: string) => new TextEncoder().encode(t);

/** The guest's frame for `base64 < f` with `stdoutBytes` of output: full 76-column lines, then a partial one. */
export function base64TextReply(stdoutBytes: number): Uint8Array {
  const pre = enc('{"ok":true,"stdout":"');
  const post = enc('","exit_code":0}');
  const lines = Math.floor(stdoutBytes / 77);
  const tail = stdoutBytes - lines * 77;               // the last line's characters, no newline
  const body = lines * 78 + tail;                        // each "\n" is two bytes, escaped
  const out = new Uint8Array(pre.length + body + post.length);
  out.set(pre);
  const o = pre.length;
  for (let i = 0; i < 76; i++) out[o + i] = 65 + (i % 26);
  out[o + 76] = 0x5c; out[o + 77] = 0x6e;               // \n
  for (let filled = 78; filled < lines * 78;) {         // double the filled run
    const n = Math.min(filled, lines * 78 - filled);
    out.copyWithin(o + filled, o, o + n);
    filled += n;
  }
  out.fill(0x51, o + lines * 78, o + body);
  out.set(post, o + body);
  return out;
}

/** A reply whose frame is exactly `frameBytes`. */
export function base64TextFrame(frameBytes: number): Uint8Array {
  const body = frameBytes - 37;                          // the frame less its fixed JSON
  const lines = Math.floor(body / 78);
  return base64TextReply(lines * 77 + (body - lines * 78));
}
