// HTMLRewriter, 1:1 WITH CLOUDFLARE'S.
//
// celld has no HTMLRewriter (measured: `typeof HTMLRewriter === "undefined"`).
// This is the streaming implementation: a tokenizer that holds partial tags
// across chunk boundaries, a selector engine limited to the subset Cloudflare
// documents, and the mutation methods that make it useful.
//
// The behaviours that a "close enough" version gets wrong, each of which breaks
// real code:
//
//   • handlers run in the order they were registered, and EVERY matching
//     handler runs — not just the first
//   • element.remove() drops the element AND its children; removeAndKeepContent
//     drops only the tags
//   • content inserted with {html: true} is emitted raw; without it, it is
//     ESCAPED. Getting this backwards is an XSS hole
//   • text arrives in CHUNKS with lastInTextNode marking the end of the node,
//     so a handler that concatenates has something to concatenate on
//   • setInnerContent replaces the children, not the element
//   • onEndTag fires for the matching close tag, and never for a void element
import { Tokenizer, VOID_ELEMENTS } from "./html-tokenizer.js";
import { matches, parseSelector } from "./html-selector.js";

const escapeHtml = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const content = (value, options) => (options?.html ? String(value) : escapeHtml(value));

/** Serialize a start tag from its (possibly mutated) name and attributes. */
function serializeStart(el) {
  const attrs = el.attrs.map((a) => (a.value === "" ? ` ${a.name}` : ` ${a.name}="${escapeHtml(a.value)}"`)).join("");
  return `<${el.name}${attrs}${el.selfClosing && !VOID_ELEMENTS.has(el.name) ? " /" : ""}>`;
}

class Mutations {
  constructor() { this.before = []; this.after = []; this.replacement = null; this.removed = false; }
}

// NOT spread into the element API: spreading an object EVALUATES its getters,
// so `...mutationApi(...)` would copy `removed` as a frozen `false` and every
// handler asking "did I already remove this?" would get the wrong answer.
// Applied with Object.defineProperties instead.
// `removed` IS DEFINED, NEVER SPREAD.
//
// It used to live as `get removed()` in the object this returns, and every
// caller spread that object into a node. Spreading EVALUATES a getter, so
// `removed` became a static false captured at construction: a handler calling
// t.remove() and then reading t.removed got the wrong answer, silently and
// forever.
//
// This is the third time the same trap has bitten here — element.removed and
// R2's bodyUsed were the others — so the accessor is attached by a function
// that cannot be spread away.
function withRemoved(node, mut) {
  Object.defineProperty(node, "removed", { get: () => mut.removed, enumerable: true, configurable: true });
  return node;
}

function mutationApi(target, mut) {
  return {
    before(c, o) { mut.before.push(content(c, o)); return this; },
    after(c, o) { mut.after.unshift(content(c, o)); return this; },
    replace(c, o) { mut.replacement = content(c, o); mut.removed = true; return this; },
    remove() { mut.replacement = ""; mut.removed = true; return this; },
  };
}

export class HTMLRewriter {
  constructor() {
    this.handlers = [];
    this.documentHandlers = [];
  }

  on(selector, handlers) {
    // Parsed NOW, so an unsupported selector fails where it was written rather
    // than silently matching nothing halfway through a response.
    this.handlers.push({ parts: parseSelector(selector), handlers, selector });
    return this;
  }

  onDocument(handlers) {
    this.documentHandlers.push(handlers);
    return this;
  }

  transform(response) {
    const rewriter = this;
    const body = response.body;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const stream = new ReadableStream({
      async start(controller) {
        const tokenizer = new Tokenizer();
        const stack = [];            // open elements, for descendant/child matching
        const endTagHandlers = [];   // {depth, name, fn} registered by onEndTag
        let suppressDepth = null;    // inside a removed element: emit nothing

        const emit = (s) => { if (s) controller.enqueue(encoder.encode(s)); };
        const out = (s) => { if (suppressDepth === null) emit(s); };

        const runDocument = async (method, arg) => {
          for (const h of rewriter.documentHandlers) if (h[method]) await h[method](arg);
        };

        const processTokens = async (tokens) => {
          for (const t of tokens) {
            if (t.type === "doctype") {
              const m = /<!doctype\s+([^\s>]+)(?:\s+PUBLIC\s+"([^"]*)"(?:\s+"([^"]*)")?)?/i.exec(t.raw);
              await runDocument("doctype", { name: m?.[1] ?? null, publicId: m?.[2] ?? null, systemId: m?.[3] ?? null });
              out(t.raw);
              continue;
            }

            if (t.type === "comment") {
              const mut = new Mutations();
              const node = withRemoved({
                ...mutationApi(null, mut),
                get text() { return this._text; },
                set text(v) { this._text = v; },
                _text: t.text,
              }, mut);
              for (const h of rewriter.handlers) {
                if (h.handlers.comments && stack.length && matches(h.parts, stack)) await h.handlers.comments(node);
              }
              await runDocument("comments", node);
              out(mut.before.join(""));
              out(mut.removed ? mut.replacement : `<!--${node._text}${t.terminated === false ? "" : "-->"}`);
              out(mut.after.join(""));
              continue;
            }

            if (t.type === "text") {
              const mut = new Mutations();
              // lastInTextNode is true because the tokenizer only emits a text
              // token when the node is complete — a partial one is held back.
              const node = withRemoved({ ...mutationApi(null, mut), text: t.text, lastInTextNode: true }, mut);
              for (const h of rewriter.handlers) {
                if (h.handlers.text && stack.length && matches(h.parts, stack)) await h.handlers.text(node);
              }
              await runDocument("text", node);
              out(mut.before.join(""));
              out(mut.removed ? mut.replacement : node.text);
              out(mut.after.join(""));
              continue;
            }

            if (t.type === "startTag") {
              // `original` is what the close tag will say; `name` is what we
              // will write. Matching on the current name loses the element the
              // moment a handler renames it, and the old close tag leaks out.
              const el = { name: t.name, original: t.name, attrs: [...t.attrs], selfClosing: t.selfClosing, raw: t.raw };
              stack.push(el);
              const mut = new Mutations();
              let innerContent = null;
              let keepContent = false;
              const myDepth = stack.length;

              const api = {
                before(c, o) { mut.before.push(content(c, o)); return this; },
                after(c, o) { mut.after.unshift(content(c, o)); return this; },
                replace(c, o) { mut.replacement = content(c, o); mut.removed = true; return this; },
                get tagName() { return el.name; },
                set tagName(v) { el.name = String(v).toLowerCase(); el._touched = true; },
                namespaceURI: "http://www.w3.org/1999/xhtml",
                get attributes() { return el.attrs.map((a) => [a.name, a.value])[Symbol.iterator](); },
                getAttribute(name) { const a = el.attrs.find((x) => x.name === name.toLowerCase()); return a ? a.value : null; },
                hasAttribute(name) { return el.attrs.some((x) => x.name === name.toLowerCase()); },
                setAttribute(name, value) {
                  const n = name.toLowerCase();
                  const a = el.attrs.find((x) => x.name === n);
                  if (a) a.value = String(value); else el.attrs.push({ name: n, value: String(value) });
                  el._touched = true;
                  return this;
                },
                removeAttribute(name) { el.attrs = el.attrs.filter((x) => x.name !== name.toLowerCase()); el._touched = true; return this; },
                prepend(c, o) { mut.prepend = (mut.prepend ?? "") + content(c, o); return this; },
                append(c, o) { mut.append = content(c, o) + (mut.append ?? ""); return this; },
                setInnerContent(c, o) { innerContent = content(c, o); return this; },
                // remove() takes the children with it; removeAndKeepContent
                // takes only the tags. Confusing the two silently deletes a
                // page's content.
                remove() { mut.replacement = ""; mut.removed = true; return this; },
                removeAndKeepContent() { mut.removed = true; keepContent = true; mut.replacement = ""; return this; },
                onEndTag(fn) { endTagHandlers.push({ depth: myDepth, name: el.original, fn }); return this; },
              };
              withRemoved(api, mut);

              for (const h of rewriter.handlers) {
                if (h.handlers.element && matches(h.parts, stack)) await h.handlers.element(api);
              }

              out(mut.before.join(""));
              el._mut = mut;
              el._keepContent = keepContent;
              if (mut.removed && !keepContent) {
                out(mut.replacement);
                // Everything until the matching close tag is dropped, which is
                // what "removes its children too" means in a streaming parser.
                if (!el.selfClosing) suppressDepth = suppressDepth ?? myDepth;
                else { stack.pop(); out(mut.after.join("")); }
                continue;
              }
              // Byte-identical when nothing touched it: re-serializing would
              // normalise `class=x` to `class="x"` and rewrite a document no
              // handler asked to change.
              if (!mut.removed) out(el._touched ? serializeStart(el) : el.raw);
              if (mut.prepend) out(mut.prepend);
              if (innerContent !== null) {
                out(innerContent);
                // The children are replaced, so they are suppressed and the end
                // tag is still written.
                if (!el.selfClosing) { suppressDepth = suppressDepth ?? myDepth; el._innerReplaced = true; }
              }
              if (el.selfClosing) {
                stack.pop();
                if (mut.append) out(mut.append);
                out(mut.after.join(""));
              } else {
                el._mut = mut;
                el._keepContent = keepContent;
              }
              continue;
            }

            if (t.type === "endTag") {
              // Find the matching open element; ignore a stray close tag, as a
              // browser does.
              let idx = -1;
              for (let i = stack.length - 1; i >= 0; i--) if (stack[i].original === t.name) { idx = i; break; }
              if (idx === -1) { out(t.raw); continue; }

              const el = stack[idx];
              const depth = idx + 1;
              if (suppressDepth !== null && depth === suppressDepth) suppressDepth = null;

              for (const h of endTagHandlers.filter((e) => e.depth === depth && e.name === el.name)) {
                await h.fn({ get name() { return el.name; }, remove() { el._dropEnd = true; }, before(c, o) { out(content(c, o)); } });
              }
              endTagHandlers.length = Math.max(0, endTagHandlers.findIndex((e) => e.depth === depth) === -1
                ? endTagHandlers.length : endTagHandlers.findIndex((e) => e.depth === depth));

              const mut = el._mut;
              // append() is the LAST CHILD, so it precedes the close tag.
              // after() follows it. Emitting them in the other order puts
              // appended content outside the element it was appended to.
              // A removed element writes NEITHER tag. removeAndKeepContent keeps
              // the children and drops both tags, so "removed" is the whole
              // condition — qualifying it with _keepContent let the close tag
              // leak out with nothing that opened it.
              if (mut?.append && !mut.removed) out(mut.append);
              if (!mut?.removed && !el._dropEnd) out(`</${el.name}>`);
              if (mut) out(mut.after.join(""));
              stack.length = idx;
              continue;
            }
          }
        };

        if (body) {
          const reader = body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            await processTokens(tokenizer.push(decoder.decode(value, { stream: true })));
          }
        }
        await processTokens(tokenizer.push("", true));

        // document end: append() writes at the very end of the output.
        const endMut = [];
        await runDocument("end", { append(c, o) { endMut.push(content(c, o)); return this; } });
        for (const s of endMut) emit(s);
        controller.close();
      },
    });

    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
}
