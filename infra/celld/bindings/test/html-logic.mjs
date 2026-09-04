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
// EXPECTED_PASSES is read by test/all.sh. A suite's own tail line catches a
// section that ran and produced nothing; it cannot catch an exit partway
// through, because that skips the tail. This is the other half, and the shell
// suites already declared it — the .mjs ones did not.
// EXPECTED_PASSES=67

import { HTMLRewriter } from "../html-rewriter.js";
import { matches, parseSelector } from "../html-selector.js";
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
// AN ATTRIBUTE VALUE CANNOT BREAK OUT OF ITS ATTRIBUTE.
//
// setAttribute takes a value from the handler — which in real code means from a
// request, a KV read, a database row. Re-serializing it without escaping the
// quote ends the attribute early and everything after it is parsed as markup:
// a stored-XSS hole opened by a rewriter the page owner added for something
// else entirely.
//
// This is asserted here because nothing asserted it. Deleting the quote from
// escapeHtml used to be caught only by the bare-attribute claim above, and only
// by accident: that claim round-trips JSON.stringify("") through the document,
// so its expected text happens to contain &quot;&quot;. Rewrite it to compare
// getAttribute directly — a reasonable edit, since attributes are what it is
// about — and the hole opens with every suite still green.
out = await run(new HTMLRewriter().on("a", { element(el) { el.setAttribute("title", '" onmouseover="alert(1)'); } }),
  `<a href="/x">link</a>`);
check("AN ATTRIBUTE VALUE IS ESCAPED, so it cannot close the quote and inject markup",
  out.includes("&quot; onmouseover=&quot;alert(1)") && !out.includes('onmouseover="alert'), out);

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

// ── the selector walk, where greedy is not the same as correct ──────────────
// Matching ran right to left and, for a descendant combinator, took the FIRST
// ancestor that matched. That is optimal while everything to the left is also a
// descendant — an inner match leaves more stack — but a `>` further left turns
// the choice into a commitment it can never take back:
//
//   div > section p   against   <div><section><section><p>
//
// The OUTER section's parent is the div and the p is its descendant, so this
// matches in CSS and on Cloudflare. The walk took the inner section, found a
// section where it wanted a div, and returned false. The handler never fired:
// no error, no warning, the page went out unmodified.
//
// Both directions are claimed. A matcher that says yes to everything would pass
// the positive half on its own.
{
  const cases = [
    // selector,             document,                                                       fires
    ["div > section p",  "<div><section><section><p>x</p></section></section></div>",     1], // the bug
    ["div > section p",  "<main><section><section><p>x</p></section></section></main>",   0],
    ["div section p",    "<div><section><section><p>x</p></section></section></div>",     1],
    ["div > p",          "<div><p>x</p></div>",                                           1],
    ["div > p",          "<div><span><p>x</p></span></div>",                              0],
    ["a > b > c",        "<a><b><c>x</c></b></a>",                                        1],
    // the inner b's parent is a b, not an a — a chain of `>` has no slack
    ["a > b > c",        "<a><b><b><c>x</c></b></b></a>",                                 0],
    ["ul > li a",        "<ul><li><ul><li><a>x</a></li></ul></li></ul>",                  1],
    ["main div > p",     "<main><div><div><p>x</p></div></div></main>",                   1],
    ["main div > p",     "<main><div><section><p>x</p></section></div></main>",           0],
    ["section > div > p","<section><div><span><div><p>x</p></div></span></div></section>",0],
    ["p",                "<div><p>x</p></div>",                                           1],
  ];
  const wrong = [];
  for (const [sel, html, want] of cases) {
    let fired = 0;
    await new HTMLRewriter().on(sel, { element() { fired++; } }).transform(new Response(html)).text();
    if (fired !== want) wrong.push(`${sel} on ${html}: fired ${fired}, expected ${want}`);
  }
  check(`the descendant walk backtracks: all ${cases.length} selector/document pairs match as CSS says`,
    wrong.length === 0, wrong.join("\n          "));

  // Backtracking must not be bought with exponential time — a hostile page is
  // just a deeply nested one, and a rewriter that stalls on it is a DoS.
  const deep = "<div>".repeat(400) + "<p>x</p>" + "</div>".repeat(400);
  const t0 = Date.now();
  let n = 0;
  await new HTMLRewriter().on("div div div > p", { element() { n++; } }).transform(new Response(deep)).text();
  const ms = Date.now() - t0;
  check("and a 4-part selector on a 400-deep document stays fast, rather than exploring every path",
    n === 1 && ms < 2000, `fired ${n} in ${ms}ms`);
}

// ── the matcher's own vocabulary ────────────────────────────────────────────
// Each operator is one line of a switch, and a wrong line matches the wrong
// elements forever without ever raising anything. The class check is the one
// with a trap in it: `.btn` must not match class="btn-primary", which is what a
// substring test would do.
{
  const fires = async (sel, html) => {
    let n = 0;
    await new HTMLRewriter().on(sel, { element() { n++; } }).transform(new Response(html)).text();
    return n;
  };
  const el = (attrs) => `<p ${attrs}>x</p>`;
  const cases = [
    [".btn",            `<p class="btn go">x</p>`,      1],
    [".btn",            `<p class="btn-primary">x</p>`, 0], // substring, not a class
    [".a.b",            `<p class="a b c">x</p>`,       1],
    [".a.b",            `<p class="a c">x</p>`,         0], // EVERY class, not any
    ["p[data-x]",       el(`data-x="1"`),               1],
    ["p[data-x]",       el(`data-y="1"`),               0], // absent attribute
    [`p[href="/a"]`,    el(`href="/a"`),                1],
    [`p[href="/a"]`,    el(`href="/ab"`),               0],
    [`p[rel~="me"]`,    el(`rel="nofollow me"`),        1],
    [`p[rel~="me"]`,    el(`rel="menu"`),               0],
    [`p[href^="/a"]`,   el(`href="/abc"`),              1],
    [`p[href^="/a"]`,   el(`href="/bac"`),              0],
    [`p[src$=".png"]`,  el(`src="a/b.png"`),            1],
    [`p[src$=".png"]`,  el(`src="a.png.txt"`),          0],
    [`p[href*="ab"]`,   el(`href="/xabx"`),             1],
    [`p[href*="ab"]`,   el(`href="/xaxb"`),             0],
    [`p[lang|="en"]`,   el(`lang="en"`),                1],
    [`p[lang|="en"]`,   el(`lang="en-GB"`),             1],
    [`p[lang|="en"]`,   el(`lang="english"`),           0], // the hyphen is required
  ];
  const wrong = [];
  for (const [sel, html, want] of cases) {
    const n = await fires(sel, html);
    if (n !== want) wrong.push(`${sel} on ${html}: ${n} != ${want}`);
  }
  check(`every attribute operator and the class check agree with CSS, across ${cases.length} pairs`,
    wrong.length === 0, wrong.join("\n          "));
  check("matches() on an empty stack is false rather than a crash on stack[-1]",
    matches(parseSelector("p"), []) === false);
}

// ── tag syntax the parser has to survive ────────────────────────────────────
// Real pages are not well formed. None of these should lose the element, and
// none should invent an attribute.
{
  const attrsOf = async (html) => {
    let got = null;
    await new HTMLRewriter().on("p", { element(e) { got = [...e.attributes].map(([k, v]) => `${k}=${v}`); } })
      .transform(new Response(html)).text();
    return got;
  };
  check("trailing whitespace inside a tag does not produce a phantom attribute",
    JSON.stringify(await attrsOf(`<p class="x"   >y</p>`)) === JSON.stringify(["class=x"]),
    JSON.stringify(await attrsOf(`<p class="x"   >y</p>`)));
  check("a stray = or / inside a tag is skipped rather than becoming an attribute",
    JSON.stringify(await attrsOf(`<p / = class="x">y</p>`)) === JSON.stringify(["class=x"]),
    JSON.stringify(await attrsOf(`<p / = class="x">y</p>`)));
  // Text with a bare `>` and no `<` at all. The scan for markup has to notice
  // there is no `<` BEFORE looking for a `>`, or `1 > 0 && x` becomes a start
  // tag named `1` and the text is gone.
  // Checked through onDocument rather than through the output: a start tag is
  // re-emitted from its RAW source, so a document read wrongly still comes back
  // byte-identical. What changes is the token stream — "if 1 >" becomes an open
  // element named `if`, left on the stack, matching selectors and swallowing the
  // text node. The bytes hide it; the handler does not.
  const gtSeen = [];
  const gt = await new HTMLRewriter().onDocument({ text(t) { gtSeen.push(t.text); } })
    .transform(new Response(`if 1 > 0 then x`)).text();
  check("a bare > in top-level text is text, not the end of a tag that never started",
    gt === `if 1 > 0 then x` && gtSeen.join("") === `if 1 > 0 then x`,
    `${JSON.stringify(gt)} / handler saw ${JSON.stringify(gtSeen)}`);
  let inside = null;
  await new HTMLRewriter().on("p", { text(t) { inside = (inside ?? "") + t.text; } })
    .transform(new Response(`<p>a > b</p>`)).text();
  check("and inside an element a handler sees it as part of the text node",
    inside === "a > b", JSON.stringify(inside));
  const stray = await new HTMLRewriter().transform(new Response(`<p>a</p></div>b`)).text();
  check("a close tag with nothing open is passed through, the way a browser ignores it",
    stray === `<p>a</p></div>b`, JSON.stringify(stray));
  let renamed = null;
  const upd = await new HTMLRewriter().on("p", { element(e) { e.setAttribute("class", "new"); e.setAttribute("id", "added"); renamed = e.getAttribute("class"); } })
    .transform(new Response(`<p class="old">x</p>`)).text();
  check("setAttribute REPLACES an existing attribute and APPENDS a new one, in place",
    upd === `<p class="new" id="added">x</p>` && renamed === "new", upd);
  const voidAppend = await new HTMLRewriter().on("img", { element(e) { e.append("<b>after</b>", { html: true }); } })
    .transform(new Response(`<img src="s">`)).text();
  check("append on a void element emits right after the tag, since no close tag is coming",
    voidAppend === `<img src="s"><b>after</b>`, JSON.stringify(voidAppend));
}

console.log(bad ? `\n  ${bad} failure(s) of ${claims}` : `\n  HTMLRewriter, streaming and 1:1: ${claims} claims`);
process.exit(bad ? 1 : 0);
