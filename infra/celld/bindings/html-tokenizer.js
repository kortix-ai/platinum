// A STREAMING HTML TOKENIZER, because HTMLRewriter is a streaming API.
//
// Buffering the whole document would be simpler and would change the semantics
// that matter: HTMLRewriter exists so a 50 MB page can be rewritten in constant
// memory, and a `text` handler is supposed to see chunks with
// `lastInTextNode` telling it where a text node actually ends.
//
// So this consumes chunks and emits complete tokens, holding back any partial
// tag at the end of a chunk until the rest arrives. The one place that is
// subtle: RAW TEXT ELEMENTS. Inside <script> and <style>, `<` does not start a
// tag — `if (a<b)` is script, not markup — so the tokenizer switches to
// scanning for the matching close tag and nothing else.
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "plaintext"]);

// Elements that never have a closing tag; an end-tag handler must not wait for one.
export const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link",
  "meta", "param", "source", "track", "wbr",
]);

/** Parse the inside of a start tag into ordered attributes, preserving the raw source. */
function parseAttributes(src) {
  const attrs = [];
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i++;
    // AUDIT-EQUIVALENT: trailing whitespace exits through the empty-name guard
    // below anyway (name is "", i++ walks past the end, the outer while stops).
    // Kept because reading "stop at the end of the source" here is clearer than
    // discovering it three lines later.
    if (i >= src.length) break;
    const nameStart = i;
    while (i < src.length && !/[\s=/>]/.test(src[i])) i++;
    const name = src.slice(nameStart, i);
    if (!name) { i++; continue; }
    while (i < src.length && /\s/.test(src[i])) i++;
    let value = "";
    if (src[i] === "=") {
      i++;
      while (i < src.length && /\s/.test(src[i])) i++;
      const q = src[i];
      if (q === '"' || q === "'") {
        i++;
        const end = src.indexOf(q, i);
        value = end === -1 ? src.slice(i) : src.slice(i, end);
        i = end === -1 ? src.length : end + 1;
      } else {
        const vs = i;
        while (i < src.length && !/[\s>]/.test(src[i])) i++;
        value = src.slice(vs, i);
      }
    } else {
      // A bare attribute. Its value is the empty string, not null — that is
      // what getAttribute returns for `<input disabled>` in a browser.
      value = "";
    }
    attrs.push({ name: name.toLowerCase(), value });
  }
  return attrs;
}

export class Tokenizer {
  constructor() {
    this.buffer = "";
    this.rawTag = null; // inside <script>/<style>: the tag we are waiting to close
  }

  /**
   * Feed a chunk; returns the tokens that are now complete.
   * `final` releases whatever is left, which is how a truncated document still
   * produces its trailing text instead of vanishing.
   */
  push(chunk, final = false) {
    this.buffer += chunk;
    const tokens = [];

    for (;;) {
      if (this.rawTag) {
        // Only the matching close tag ends raw text. Case-insensitive, because
        // </SCRIPT> closes <script>.
        const re = new RegExp(`</${this.rawTag}(\\s*>|\\s[^>]*>)`, "i");
        const m = re.exec(this.buffer);
        if (!m) {
          if (final) { if (this.buffer) tokens.push({ type: "text", text: this.buffer }); this.buffer = ""; }
          break;
        }
        if (m.index > 0) tokens.push({ type: "text", text: this.buffer.slice(0, m.index) });
        tokens.push({ type: "endTag", name: this.rawTag, raw: m[0] });
        this.buffer = this.buffer.slice(m.index + m[0].length);
        this.rawTag = null;
        continue;
      }

      const lt = this.buffer.indexOf("<");
      if (lt === -1) {
        // No markup ahead. Emit the text, but only on `final` — a chunk that
        // ends mid-word must not be split into a text token whose successor
        // arrives later as a separate node.
        if (final && this.buffer) { tokens.push({ type: "text", text: this.buffer }); this.buffer = ""; }
        break;
      }
      if (lt > 0) { tokens.push({ type: "text", text: this.buffer.slice(0, lt) }); this.buffer = this.buffer.slice(lt); continue; }

      // At a '<'. Comment, doctype, end tag or start tag.
      if (this.buffer.startsWith("<!--")) {
        const end = this.buffer.indexOf("-->", 4);
        // `terminated` because a comment the document never closed must not
        // come back out with a `-->` the input did not have. With no handlers
        // at all this rewriter is a pass-through, and a pass-through that adds
        // three bytes is not one.
        if (end === -1) { if (final) { tokens.push({ type: "comment", text: this.buffer.slice(4), terminated: false }); this.buffer = ""; } break; }
        tokens.push({ type: "comment", text: this.buffer.slice(4, end), terminated: true });
        this.buffer = this.buffer.slice(end + 3);
        continue;
      }
      if (/^<!doctype/i.test(this.buffer)) {
        const end = this.buffer.indexOf(">");
        // Every other branch here releases what it is holding when the document
        // ends. This one did not, and the buffer was dropped: a response cut off
        // inside its doctype — `<!DOCTYPE htm` — produced an EMPTY body. Six
        // truncated bytes deleted the page, silently. An unterminated doctype is
        // not a doctype, so it comes out as the text it is, the same way an
        // unterminated tag does.
        if (end === -1) { if (final) { tokens.push({ type: "text", text: this.buffer }); this.buffer = ""; } break; }
        tokens.push({ type: "doctype", raw: this.buffer.slice(0, end + 1) });
        this.buffer = this.buffer.slice(end + 1);
        continue;
      }
      const end = this.buffer.indexOf(">");
      if (end === -1) {
        // An unterminated tag. Held back until the rest of it arrives — this is
        // the whole reason the tokenizer is stateful.
        if (final) { tokens.push({ type: "text", text: this.buffer }); this.buffer = ""; }
        break;
      }
      const raw = this.buffer.slice(0, end + 1);
      this.buffer = this.buffer.slice(end + 1);

      if (raw.startsWith("</")) {
        const name = /^<\/\s*([^\s>/]+)/.exec(raw)?.[1]?.toLowerCase() ?? "";
        tokens.push({ type: "endTag", name, raw });
        continue;
      }
      const nameMatch = /^<\s*([^\s>/]+)/.exec(raw);
      const name = nameMatch?.[1]?.toLowerCase() ?? "";
      const inner = raw.slice(1 + (nameMatch?.[1]?.length ?? 0), raw.endsWith("/>") ? -2 : -1);
      const selfClosing = raw.endsWith("/>") || VOID_ELEMENTS.has(name);
      tokens.push({ type: "startTag", name, attrs: parseAttributes(inner), selfClosing, raw });
      if (!selfClosing && RAW_TEXT.has(name)) this.rawTag = name;
    }

    return tokens;
  }
}
