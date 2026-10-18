// Render check for the bench panel (benchboard.HTML): run its script against a DOM stub and one /data
// payload; exit 1 on any exception, on an empty section, or when data that is present does not reach the page.
// Usage: node board_check.js <data.json> <page.js>
const fs = require('fs');
const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
// the Findings tab reads findings.json on every request; a captured payload without it gets the file next to this check
if (!data.findings && Object.keys(data).length) { try { data.findings = JSON.parse(fs.readFileSync(require('path').join(__dirname, 'findings.json'), 'utf8')); } catch (e) {} }
const els = {};
const mk = (id) => els[id] || (els[id] = { id, innerHTML: '', textContent: '', style: {}, classList: { add() {}, remove() {}, toggle() {} },
  setAttribute() {}, getAttribute() { return null; }, appendChild() {}, querySelector: () => mk(id + '>q'), querySelectorAll: () => [], addEventListener() {} });
global.document = { getElementById: mk, querySelector: (s) => mk(s), querySelectorAll: () => [], createElement: (t) => mk('new-' + t), addEventListener() {}, body: mk('body') };
global.window = global; global.location = { search: '?t=x', hash: '' };
global.history = { replaceState() {} };
global.localStorage = { getItem: () => null, setItem() {} };
global.fetch = async () => ({ json: async () => data, ok: true });
// Plain language: a workflow/load code (W5, C2, W1×C0, mix) or a grade glyph (✓ ~ ✗) may only appear
// (the load code `mix` counts when used like one: "mix 2x", "C2 + mix") as the small muted id after its plain name (<span class=cid>); anywhere else it is an untranslated code.
const plainText = (html) => String(html || '').replace(/<span class=cid>[^<]*<\/span>/g, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const rawCodes = (html) => { const t = plainText(html); const hits = [];
  for (const re of [/\b[WC]\d{1,2}\b/g, /\bmix\s*[×x]?\s*\d|\+\s*mix\b|\bmix\s*\+/g, /(^|\s)[✓✗~](?=\s|$)/g]) { const m = t.match(re); if (m) hits.push(...m.map(s => s.trim())); }
  return hits; };
global.setInterval = () => 0; global.setTimeout = () => 0;
let src = fs.readFileSync(process.argv[3], 'utf8');
src += '\n;globalThis.__tick = (typeof tick === "function") ? tick : null;';
try { eval(src); } catch (e) { console.log('EVAL ERROR', e && e.stack); process.exit(1); }
(async () => {
  try { await globalThis.__tick(); } catch (e) { console.log('TICK ERROR', e && e.stack); process.exit(1); }
  const out = id => (els[id] || {}).innerHTML || '';
  const txt = id => (els[id] || {}).textContent || '';
  const bad = [];
  const need = (ok, what) => { if (!ok) bad.push(what); };
  // every section renders something, data or a placeholder
  const SECTIONS = ['pw', 'd_syn', 'd_can', 'd_twin', 'd_dev', 'd_alerts', 'findlist', 'winlist', 'giga', 'lb', 'suite', 'sut', 'fidelity', 'runs', 'opt', 'props', 'exps'];
  for (const id of SECTIONS) need(out(id).length > 20, `${id} empty`);
  // the six overview numbers are always set; open alerts is always a count
  for (const k of ['fail', 'syn', 'can', 'twin', 'dev', 'alerts']) need(txt('k_' + k).length > 0, `k_${k} unset`);
  need(/^(\d+|Nothing)$/.test(txt('k_alerts')), 'k_alerts not a count');
  // data that is present must reach the page
  const pw = data.prodwatch || {}, wn = data.wins || {}, gt = (data.giga || {}).targets || {}, lb = data.leaderboard || {}, dr = data.devreg || {};
  if (pw.ts) { need(/%$/.test(txt('k_fail')), 'k_fail not a percentage'); need(out('pw').includes('<table'), 'prod hosts table missing');
    for (const h of pw.hosts || []) need(out('pw').includes(h.ip), `host ${h.ip} missing`); }
  if (wn.ts) { need(out('winlist').includes('<table'), 'wins table missing'); for (const r of wn.rows || []) need(out('winlist').includes(`#${r.pr}<`), `win #${r.pr} missing`);
    if (Object.keys(wn.hosts || {}).length) need(txt('k_can') !== '—', 'canary KPI empty with hosts present'); }
  // the canary card comes from ship.py's wins.canary: its build, its hosts, since, gate; never a PR row's text
  const cn = wn.canary;
  if (cn && cn.hosts && cn.hosts.length && cn.state !== 'rolled') {
    const cap = txt('kc_can');
    need(cap.includes(String(cn.build).slice(0, 9)), 'canary caption lacks the build');
    for (const ip of cn.hosts) need(cap.includes(ip), `canary caption lacks host ${ip}`);
    if (cn.gate_ts) need(cap.includes(new Date(cn.gate_ts * 1000).toISOString().slice(5, 16).replace('T', ' ')), 'canary caption lacks the gate time');
    if (cn.verdict === 'BLOCKED') for (const w of cn.why || []) need(out('d_can').includes(w.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')), `gate reason missing: ${w}`);
  }
  // every open alert links to its source; the Dev continuity alert carries its cells and why
  const nAlerts = txt('k_alerts') === 'Nothing' ? 0 : (+txt('k_alerts') || 0);
  need((out('d_alerts').match(/data-go=/g) || []).length === nAlerts, 'an alert without a source link');
  if (nAlerts) need(txt('kc_alerts').trim().length > 0, 'open alerts card has no caption');
  for (const x of dr.continuity_worse || []) { need(out('d_alerts').includes(x.cell), `alert lacks continuity cell ${x.cell}`); need(out('d_dev').includes(x.cell), `dev details lack cell ${x.cell}`); }
  if ((dr.continuity_worse || []).length) need(out('d_dev').includes('id=dev-cont'), 'dev continuity anchor missing');
  // Findings: one row per item with its status and PR links; header counts every status present
  const fd = data.findings || {};
  if ((fd.items || []).length) {
    const fl = out('findlist');
    const nRows = ((fl.split('<tbody>')[1] || '').match(/<tr>/g) || []).length;
    need(nRows === fd.items.length, `findings rows ${nRows} != ${fd.items.length}`);
    for (const x of fd.items) { need(fl.includes(x.title.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')), `finding missing: ${x.title}`);
      for (const n of x.prs || []) need(fl.includes(`pull/${n}"`), `finding PR #${n} not linked`); }
    const cnt = {}; for (const x of fd.items) cnt[x.status] = (cnt[x.status] || 0) + 1;
    for (const [k, n] of Object.entries(cnt)) need(txt('fd_s').includes(`${n} ${k}`), `findings header lacks "${n} ${k}"`);
  }
  // plain language: no bare workflow/load code or grade glyph anywhere, and no bare check id
  for (const id of SECTIONS.concat(['findlist', 'giga_fail', 'giga_cat', 'giga_sk', 'lbhow'])) { const r = rawCodes(out(id)); need(!r.length, `${id} shows raw codes: ${[...new Set(r)].slice(0, 5).join(' ')}`); }
  const ckIds = [].concat(...Object.values(gt).map(t => (t.failed || []).map(f => f.check)), ...['newly_failing', 'newly_passing', 'flaky', 'known'].map(k => (dr[k] || []).map(x => x.check)));
  for (const c of new Set(ckIds)) for (const id of ['giga_fail', 'd_syn', 'd_dev']) need(!plainText(out(id)).includes(c), `${id} shows check id ${c} without its meaning`);
  for (const k of ['fail', 'syn', 'can', 'twin', 'dev', 'alerts']) need(!/\bundefined\b|\bnull\b|NaN/.test(txt('k_' + k) + txt('kc_' + k)), `k_${k} shows undefined/null/NaN`);
  if (gt.prod || gt['prod-journey']) need(/^\d+ of \d+ passed$/.test(txt('k_syn')), 'prod self-test KPI not "N of M passed"');
  const LBLS = (() => { try { return JSON.parse(fs.readFileSync(require('path').join(__dirname, 'labels.json'), 'utf8')); } catch (e) { return {}; } })();
  for (const t of Object.keys(gt)) need(out('giga').includes(((LBLS.giga_targets || {})[t] || {}).name || t), `giga target ${t} missing`);
  for (const t of Object.keys(gt)) for (const f of gt[t].failed || []) need(out('giga_fail').includes(f.check), `failing check ${f.check} missing`);
  for (const e of lb.entries || []) need(out('lb').includes(e.id), `leaderboard entry ${e.id} missing`);
  if (lb.now && lb.now.state) need(txt('k_twin') !== '—', 'twin KPI empty with a leaderboard present');
  if (dr.ts) need(/^(\d+ broke|Nothing broke)$/.test(txt('k_dev')), 'dev regression KPI not a count in words');
  if ((data.suite || {}).latest) need(out('suite').includes('<table'), 'suite table missing');
  if (((data.twin || {}).rows || []).length) need(out('fidelity').includes('<table'), 'fidelity table missing');
  if ((data.runs || []).length) need(out('runs').includes('<table'), 'runs table missing');
  for (const id of ['k_fail', 'k_syn', 'k_can', 'k_twin', 'k_dev', 'k_alerts']) console.log(id.padEnd(9), txt(id).padEnd(10), txt('kc_' + id.slice(2)).slice(0, 90));
  for (const id of SECTIONS) console.log(id.padEnd(9), String(out(id).length).padStart(6), 'chars', out(id).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 110));
  if (bad.length) { console.log('RENDER CHECK FAILED:', bad.slice(0, 20).join('; ')); process.exit(1); }
})();
