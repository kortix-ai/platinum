// IS THIS HTMLRewriter, OR SOMETHING THAT REWRITES HTML?
//
// celld has no HTMLRewriter at all (measured: typeof === "undefined"). The
// behaviours below are the ones that break real ported code, and several of
// them are security-relevant rather than cosmetic:
//
//   content without {html:true} must be ESCAPED — backwards, it is an XSS hole
//   remove() takes the children; removeAndKeepContent takes only the tags
//   every matching handler runs, in registration order
//   inside <script>, `<` is not markup
import { HTMLRewriter } from "../html-rewriter.js";
import { watchClaims } from "../../tools/crash-reporter.mjs";

let bad = 0, claims = 0;
const check = watchClaims((n, c, d = "") => { claims++; if (c) console.log(`  ok    ${n}`); else { console.log(`  FAIL  ${n}${d ? `\n          ${d}` : ""}`); bad++; } });

const res = (html) => new Response(html, { headers: { "content-type": "text/html" } });
const run = async (rw, html) => await rw.transform(res(html)).text();

// ── it is a pass-through until something matches ────────────────────────────
const untouched = "<!DOCTYPE html><html><body><p class=x>hi</p></body></html>";
check("a document with no handlers comes through unchanged",
  (await run(new HTMLRewriter(), untouched)) === untouched, await run(new HTMLRewriter(), untouched));

// ── attributes ──────────────────────────────────────────────────────────────
let out = await run(new HTMLRewriter().on("a", { element(el) { el.setAttribute("rel", "noopener"); } }),
  `<a href="/x">link</a>`);
check("setAttribute adds an attribute and keeps the existing ones",
  out === `<a href="/x" rel="noopener">link</a>`, out);
out = await run(new HTMLRewriter().on("img", { element(el) { el.removeAttribute("onerror"); } }),
  `<img src="a.png" onerror="alert(1)">`);
check("removeAttribute drops it", out === `<img src="a.png">`, out);
out = await run(new HTMLRewriter().on("input", { element(el) {
  el.setAttribute("data-has", String(el.hasAttribute("disabled")));
  el.setAttribute("data-val", JSON.stringify(el.getAttribute("disabled")));
} }), `<input disabled>`);
check("a bare attribute reads as the empty string, not null — as a browser reports it",
  out.includes('data-has="true"') && out.includes('data-val="&quot;&quot;"'), out);
out = await run(new HTMLRewriter().on("*", { element(el) { el.setAttribute("n", [...el.attributes].length.toString()); } }),
  `<p a="1" b="2"></p>`);
check("attributes is iterable as [name, value] pairs", out.includes('n="2"'), out);
out = await run(new HTMLRewriter().on("b", { element(el) { el.tagName = "strong"; } }), `<b>x</b>`);
check("setting tagName rewrites the start AND end tag", out === `<strong>x</strong>`, out);

// ── the escaping rule, which is a security boundary ─────────────────────────
out = await run(new HTMLRewriter().on("p", { element(el) { el.setInnerContent("<script>alert(1)</script>"); } }), `<p>old</p>`);
check("CONTENT IS ESCAPED BY DEFAULT — the other way round is an XSS hole",
  out === `<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>`, out);
out = await run(new HTMLRewriter().on("p", { element(el) { el.setInnerContent("<em>new</em>", { html: true }); } }), `<p>old</p>`);
check("and emitted raw with {html:true}", out === `<p><em>new</em></p>`, out);

// ── insertion ───────────────────────────────────────────────────────────────
out = await run(new HTMLRewriter().on("p", { element(el) {
  el.before("[B]"); el.after("[A]"); el.prepend("[P]"); el.append("[Ap]");
} }), `<p>mid</p>`);
check("before/prepend/append/after land in the right four places",
  out === `[B]<p>[P]mid[Ap]</p>[A]`, out);
out = await run(new HTMLRewriter().on("div", { element(el) { el.replace("<b>gone</b>", { html: true }); } }),
  `<div><span>inner</span></div>`);
check("replace swaps the element AND its children", out === `<b>gone</b>`, out);

// ── remove vs removeAndKeepContent ──────────────────────────────────────────
out = await run(new HTMLRewriter().on("div", { element(el) { el.remove(); } }), `a<div><b>x</b></div>z`);
check("remove() takes the children with it", out === "az", out);
out = await run(new HTMLRewriter().on("div", { element(el) { el.removeAndKeepContent(); } }), `a<div><b>x</b></div>z`);
check("removeAndKeepContent() takes only the tags", out === "a<b>x</b>z", out);
out = await run(new HTMLRewriter().on("p", { element(el) { el.remove(); check("removed reports true after remove()", el.removed === true); } }), `<p>x</p>`);

// ── text handlers ───────────────────────────────────────────────────────────
const seen = [];
out = await run(new HTMLRewriter().on("p", { text(t) { seen.push([t.text, t.lastInTextNode]); t.replace(t.text.toUpperCase()); } }),
  `<p>hello</p>`);
check("a text handler sees the text and can replace it", out === `<p>HELLO</p>`, out);
check("and is told where the text node ends", seen[0][1] === true, JSON.stringify(seen));
out = await run(new HTMLRewriter().on("p", { text(t) { t.remove(); } }), `<p>gone</p>`);
check("text.remove() empties the element without removing it", out === `<p></p>`, out);

// `removed` on TEXT and COMMENT, not only on elements. It was a static false on
// both: mutationApi returned it as a getter and every node SPREAD that object,
// which evaluates the getter and freezes it. Third instance of that trap here —
// element.removed and R2's bodyUsed were the others.
{
  let textRemoved = null, textBefore = null, commentRemoved = null;
  await run(new HTMLRewriter().on("p", { text(t) { textBefore = t.removed; t.remove(); textRemoved = t.removed; } }), `<p>x</p>`);
  check("text.removed is false before remove() and TRUE after",
    textBefore === false && textRemoved === true, `${textBefore} -> ${textRemoved}`);
  await run(new HTMLRewriter().on("div", { comments(c) { c.remove(); commentRemoved = c.removed; } }), `<div><!--x--></div>`);
  check("comment.removed reports the same, rather than a value frozen at construction",
    commentRemoved === true, String(commentRemoved));
}

// ── comments ────────────────────────────────────────────────────────────────
out = await run(new HTMLRewriter().on("div", { comments(c) { c.text = "kept"; } }), `<div><!-- secret --></div>`);
check("a comment's text can be rewritten", out === `<div><!--kept--></div>`, out);
out = await run(new HTMLRewriter().on("div", { comments(c) { c.remove(); } }), `<div><!--x-->y</div>`);
check("and a comment can be removed", out === `<div>y</div>`, out);

// ── selectors ───────────────────────────────────────────────────────────────
const tag = (sel, html) => run(new HTMLRewriter().on(sel, { element(el) { el.setAttribute("hit", "1"); } }), html);
check("#id matches", (await tag("#a", `<p id="a"></p><p id="b"></p>`)) === `<p id="a" hit="1"></p><p id="b"></p>`);
check(".class matches, including one class among several",
  (await tag(".x", `<p class="a x b"></p>`)).includes('hit="1"'));
check("[attr] matches on presence", (await tag("[data-k]", `<p data-k=""></p>`)).includes('hit="1"'));
check("[attr=v] matches on value", (await tag(`[type="text"]`, `<input type="text"><input type="tel">`)).split("hit").length === 2);
check("[attr^=v] matches a prefix", (await tag(`a[href^="/in"]`, `<a href="/internal"></a><a href="/x"></a>`)).split("hit").length === 2);
check("[attr*=v] matches a substring", (await tag(`a[href*="mid"]`, `<a href="/a-mid-b"></a>`)).includes("hit"));
// The other three operators. The README claimed all six worked and only three
// were ever exercised — found by test/mutate-conditions.mjs, where disabling
// each of these comparisons broke nothing.
check('[attr~=v] matches one word of a space-separated list, not a substring',
  (await tag(`p[rel~="next"]`, `<p rel="prev next last"></p><p rel="nextish"></p>`)).split("hit").length === 2,
  await tag(`p[rel~="next"]`, `<p rel="prev next last"></p><p rel="nextish"></p>`));
check('[attr$=v] matches a suffix',
  (await tag(`a[href$=".pdf"]`, `<a href="/a.pdf"></a><a href="/a.pdf.txt"></a>`)).split("hit").length === 2,
  await tag(`a[href$=".pdf"]`, `<a href="/a.pdf"></a><a href="/a.pdf.txt"></a>`));
check('[attr|=v] matches the value or a value-hyphen prefix, which is what it is for',
  (await tag(`p[lang|="en"]`, `<p lang="en"></p><p lang="en-GB"></p><p lang="english"></p>`)).split("hit").length === 3,
  await tag(`p[lang|="en"]`, `<p lang="en"></p><p lang="en-GB"></p><p lang="english"></p>`));
check("a descendant selector matches at any depth",
  (await tag("div p", `<div><section><p></p></section></div><p></p>`)).split("hit").length === 2);
check("a child selector matches only the direct child",
  (await tag("div > p", `<div><p></p></div><div><section><p></p></section></div>`)).split("hit").length === 2);
check("* matches every element", (await tag("*", `<a></a><b></b>`)).split("hit").length === 3);
let threw = null;
try { new HTMLRewriter().on("p + span", {}); } catch (e) { threw = String(e.message); }
check("an unsupported selector is REFUSED where it is written, not silently ignored",
  /unsupported selector/.test(threw ?? ""), String(threw));

// ── every matching handler runs, in order ───────────────────────────────────
const order = [];
out = await run(new HTMLRewriter()
  .on("p", { element() { order.push(1); } })
  .on("p", { element(el) { order.push(2); el.setAttribute("z", "1"); } }), `<p></p>`);
check("EVERY matching handler runs, in registration order — not just the first",
  order.join(",") === "1,2" && out.includes('z="1"'), `${order.join(",")} ${out}`);

// ── raw text elements ───────────────────────────────────────────────────────
// A tag INSIDE a script string must not match a selector. Asserting only that
// `if (a<b)` survives is too weak: an untouched element is re-emitted from its
// source, so even a mis-tokenized script round-trips byte-identically and the
// claim passes while the bug is live. Verified by mutation — this version fails
// when <script> is dropped from the raw-text set, the earlier one did not.
const script = `<script>var s = "<p>fake</p>"; if (a<b) { x(); }</script><p>real</p>`;
out = await run(new HTMLRewriter().on("p", { element(el) { el.setAttribute("k", "1"); } }), script);
check("INSIDE <script>, `<` IS NOT MARKUP — a <p> in a JS string is not an element",
  out === `<script>var s = "<p>fake</p>"; if (a<b) { x(); }</script><p k="1">real</p>`, out);
out = await run(new HTMLRewriter().on("style", { element(el) { el.setAttribute("s", "1"); } }),
  `<style>a > b { color: red }</style>`);
check("and the same inside <style>", out === `<style s="1">a > b { color: red }</style>`, out);

// ── void elements ───────────────────────────────────────────────────────────
out = await run(new HTMLRewriter().on("br", { element(el) { el.after("!"); } }), `a<br>b`);
check("a void element needs no end tag and after() still lands", out === "a<br>!b", out);
out = await run(new HTMLRewriter().on("p", { element(el) { el.onEndTag((end) => end.before("[end]")); } }), `<p>x</p>`);
check("onEndTag fires at the matching close tag", out === `<p>x[end]</p>`, out);

// ── document handlers ───────────────────────────────────────────────────────
let doctype = null;
out = await run(new HTMLRewriter().onDocument({ doctype(d) { doctype = d.name; }, end(end) { end.append("<!--fin-->", { html: true }); } }),
  `<!DOCTYPE html><p>x</p>`);
check("onDocument sees the doctype", doctype === "html", String(doctype));
check("and end.append writes at the very end of the document", out.endsWith("<!--fin-->"), out);

// ── streaming, which is the entire reason this exists ───────────────────────
// A tag split across chunk boundaries must not be torn in half.
const chunks = [`<p cla`, `ss="x">he`, `llo</p`, `>`];
const stream = new ReadableStream({ start(c) { for (const s of chunks) c.enqueue(new TextEncoder().encode(s)); c.close(); } });
out = await new HTMLRewriter().on("p.x", { element(el) { el.setAttribute("ok", "1"); } })
  .transform(new Response(stream)).text();
check("A TAG SPLIT ACROSS CHUNKS IS REASSEMBLED, and still matches its selector",
  out === `<p class="x" ok="1">hello</p>`, out);

// The tag test above is pure ASCII, so it passes whether or not the decoder is
// told the bytes are a stream. A CHARACTER split across chunks is what separates
// them: `é` is two bytes and the globe is four, and a decoder called without
// {stream:true} turns the leading half of either into U+FFFD and never recovers.
// A socket hands over whatever bytes have arrived, so the split lands mid
// character on real traffic and nowhere in a test that feeds one buffer. Every
// offset is tried rather than a lucky one, because correct means split-invariant.
{
  const src = `<p class="x">héllo \u{1F30D} wörld</p>`;
  const bytes = new TextEncoder().encode(src);
  const want = `<p class="x" data-seen="1">héllo \u{1F30D} wörld</p>`;
  const torn = [];
  for (let i = 1; i < bytes.length; i++) {
    const st = new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, i)); c.enqueue(bytes.slice(i)); c.close(); } });
    const got = await new HTMLRewriter().on("p", { element(e) { e.setAttribute("data-seen", "1"); } })
      .transform(new Response(st)).text();
    if (got !== want) torn.push(i);
  }
  check(`a multi-byte character survives a split at any of the ${bytes.length - 1} byte offsets`,
    torn.length === 0, `corrupted at byte offset(s) ${torn.join(",")}`);

  // And the text handler, which is handed the decoded string rather than the output.
  const st = new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, 15)); c.enqueue(bytes.slice(15)); c.close(); } });
  const seen = [];
  await new HTMLRewriter().on("p", { text(t) { seen.push(t.text); } }).transform(new Response(st)).text();
  check("and a text handler is handed the character, not a replacement char",
    seen.join("") === `héllo \u{1F30D} wörld`, JSON.stringify(seen.join("")));
}

// ── the response itself ─────────────────────────────────────────────────────
const original = new Response("<p>x</p>", { status: 201, headers: { "x-k": "v", "content-type": "text/html" } });
const transformed = new HTMLRewriter().transform(original);
check("status and headers are preserved", transformed.status === 201 && transformed.headers.get("x-k") === "v");

// ── selectors it will not pretend to understand ─────────────────────────────
// The selector engine covers a subset. The failure mode that matters is not
// "unsupported" — it is a selector that is quietly parsed as something else and
// then matches the wrong elements, or nothing, with no way to tell which. So
// on() refuses at the point of registration, before a single byte is rewritten.
const rejects = (sel) => { try { new HTMLRewriter().on(sel, {}); return null; } catch (e) { return String(e.message); } };
check("an attribute selector outside the supported subset is refused, naming the selector",
  rejects("[a!=b]")?.includes("[a!=b]") === true, String(rejects("[a!=b]")));
check("and so is an operator with no value", rejects("[href$]") !== null, String(rejects("[href$]")));
check("an empty selector is refused rather than matching everything",
  rejects("")?.includes("empty selector") === true, String(rejects("")));
check("as is one that is nothing but a combinator",
  rejects(">")?.includes("empty selector") === true, String(rejects(">")));
check("a selector it DOES support still registers", rejects("div.card > a[href^=\"/x\"]") === null, String(rejects('div.card > a[href^="/x"]')));

// ── a document that stops in the middle ─────────────────────────────────────
// An origin dies, a connection drops, a proxy times out: the body arrives cut
// off at an arbitrary byte. The tokenizer holds a partial tag back on purpose,
// so the question is what it does with what it is still holding when the stream
// ends — and the answer has to be "emit it", because the alternative is losing
// page content with no error anywhere.
//
// Stated as one property rather than a handful of cases: with NO handlers this
// rewriter is a pass-through, so its output must equal its input for EVERY
// prefix of a document. Exhaustive, because the interesting cuts are the ones
// nobody thinks to write down.
{
  const doc = `<!DOCTYPE html><div id="a" class="x">hi <b>bold</b><!--note--><script>if (a<b) x();</script><img src="s"></div>`;
  const differed = [];
  for (let i = 1; i <= doc.length; i++) {
    const prefix = doc.slice(0, i);
    const out = await new HTMLRewriter().transform(new Response(prefix)).text();
    if (out !== prefix) differed.push(i);
  }
  check(`with no handlers, output is byte-identical to input at all ${doc.length} truncation points`,
    differed.length === 0, `differed at ${JSON.stringify(differed.slice(0, 8))}${differed.length > 8 ? ` (+${differed.length - 8})` : ""}`);

  // The two that were wrong, named so a regression is diagnosable rather than
  // "some prefix differs".
  const cutDoctype = await new HTMLRewriter().transform(new Response("<!DOCTYPE htm")).text();
  check("a body cut off inside its doctype comes out as text, not as an EMPTY response",
    cutDoctype === "<!DOCTYPE htm", JSON.stringify(cutDoctype));
  const cutComment = await new HTMLRewriter().transform(new Response("<p><!--note")).text();
  check("and an unterminated comment does not acquire a --> the input never had",
    cutComment === "<p><!--note", JSON.stringify(cutComment));
  const wholeComment = await new HTMLRewriter().transform(new Response("<p><!--note-->")).text();
  check("while a comment that WAS closed keeps its terminator",
    wholeComment === "<p><!--note-->", JSON.stringify(wholeComment));

  // Handlers still see the truncated tail as content, rather than it being
  // dropped before they run.
  const seen = [];
  await new HTMLRewriter().on("p", { text(t) { seen.push(t.text); } })
    .transform(new Response("<p>tail with no close")).text();
  check("a handler is given the trailing text of a document that never closed its tag",
    seen.join("") === "tail with no close", JSON.stringify(seen));
  const rawTail = await new HTMLRewriter().transform(new Response("<script>var a = 1;")).text();
  check("and raw-text content is released too, rather than held forever waiting for </script>",
    rawTail === "<script>var a = 1;", JSON.stringify(rawTail));
}

console.log(bad ? `\n  ${bad} failure(s) of ${claims}` : `\n  HTMLRewriter, streaming and 1:1: ${claims} claims`);
process.exit(bad ? 1 : 0);
