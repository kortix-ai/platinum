// Render check for the Load Lab page (loadlab_panel.HTML): run its script against a DOM stub and
// fixture API answers (a running run and a finished one); exit 1 on any exception or empty render.
// Usage: node loadlab_check.js <fixtures.json> <page.js>
const fs = require('fs');
const fx = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const els = {};
const mkEl = (id) => ({ id, innerHTML: '', textContent: '', value: '', disabled: false, clientWidth: 640, offsetWidth: 120,
  style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, getAttribute() { return null; },
  appendChild() {}, addEventListener() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 150 }),
  querySelector: () => mkEl(id + '>q'), querySelectorAll: () => [] });
const byId = (id) => els[id] || (els[id] = mkEl(id));
global.document = { getElementById: byId, querySelector: (s) => mkEl(s), querySelectorAll: () => [], createElement: (t) => mkEl('new-' + t), body: mkEl('body') };
global.window = global; global.location = { search: '' };
global.localStorage = { getItem: () => null, setItem() {} };
global.confirm = () => true; global.alert = () => {};
global.setInterval = () => 0; global.setTimeout = () => 0;
global.fetch = async (url) => {
  const p = String(url).replace('/loadlab/api/', '');
  const path = p.split('?')[0];
  let body = fx.routes[path];
  if (body === undefined) { const m = path.match(/^runs\/([^/]+)(?:\/(series|events))?$/); if (m) body = fx.routes[`runs/${m[1]}${m[2] ? '/' + m[2] : ''}`]; }
  const ok = body !== undefined;
  return { ok, status: ok ? 200 : 404, text: async () => JSON.stringify(ok ? body : { error: 'not found' }) };
};
let src = fs.readFileSync(process.argv[3], 'utf8');
// Plain language: a workflow/load code (W5, C2, W1×C0, mix) or a grade glyph (✓ ~ ✗) may only appear
// (the load code `mix` counts when used like one: "mix 2x", "C2 + mix") as the small muted id after its plain name (<span class=cid>); anywhere else it is an untranslated code.
const plainText = (html) => String(html || '').replace(/<span class=cid>[^<]*<\/span>/g, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const rawCodes = (html) => { const t = plainText(html); const hits = [];
  for (const re of [/\b[WC]\d{1,2}\b/g, /\bmix\s*[×x]?\s*\d|\+\s*mix\b|\bmix\s*\+/g, /(^|\s)[✓✗~](?=\s|$)/g]) { const m = t.match(re); if (m) hits.push(...m.map(s => s.trim())); }
  return hits; };
try { eval(src + '\n;globalThis.__ll = {tick, select, renderLive, compare};'); } catch (e) { console.log('EVAL ERROR', e && e.stack); process.exit(1); }
(async () => {
  const L = globalThis.__ll;
  try {
    await L.tick();
    for (const id of fx.check_runs) {
      await L.select(id);
      const live = byId('live').innerHTML;
      const charts = (live.match(/class=ch /g) || []).length;
      console.log('run', id, 'live', live.length, 'chars', charts, 'chart slots', 'load', byId('c_load').innerHTML.includes('<path') ? 'drawn' : 'EMPTY',
        'board', byId('board').innerHTML.length, 'events', byId('evlog').innerHTML.length);
      const need = ['c_load', 'c_shed', 'c_lat', 'c_lag', 'c_db'].filter(c => !byId(c).innerHTML.includes('<svg'));
      if (live.length < 500 || need.length || !byId('c_load').innerHTML.includes('<path') || byId('board').innerHTML.length < 200) {
        console.log('EMPTY RENDER', need); process.exit(1); }
      // host_access false: the note replaces the host charts; an unmeasured host must never draw as an idle one
      const d = fx.routes[`source/${fx.source}/runs/${id}`] || {}, hosts = byId('c_hosts').innerHTML;
      if (d.host_access === false && (!hosts.includes('no host access') || hosts.includes('<svg'))) { console.log('HOST NOTE MISSING', id); process.exit(1); }
      if (d.host_access !== false && !hosts.includes('id=c_h0')) { console.log('HOST CHARTS MISSING', id); process.exit(1); }
      // the result leads with a plain paragraph, and nothing on the page shows a bare code or grade glyph
      const sumHtml = (live.match(/<p class=summary id=llsum>([\s\S]*?)<\/p>/) || [])[1] || '';
      if (plainText(sumHtml).trim().length < 60) { console.log('NO PLAIN SUMMARY', id, JSON.stringify(plainText(sumHtml))); process.exit(1); }
      if (live.indexOf('id=llsum') > live.indexOf('id=c_load')) { console.log('SUMMARY NOT ABOVE THE CHARTS', id); process.exit(1); }
      for (const el of ['live', 'board', 'c_hosts', 'evlog']) { const r = rawCodes(byId(el).innerHTML); if (r.length) { console.log('RAW CODES in', el, id, [...new Set(r)].slice(0, 6)); process.exit(1); } }
      for (const w of Object.keys(((d.summary || {}).grades) || {})) if (!byId('board').innerHTML.includes('<span class=cid>' + w + '</span>')) { console.log('GRADED TASK NOT NAMED', id, w); process.exit(1); }
      console.log('  summary:', plainText(sumHtml).replace(/\s+/g, ' ').trim().slice(0, 260));
      const slow = ((d.summary || {}).load || {}).slow || [];
      if (slow.some(x => x.client_wait) && !live.includes('client back-off')) { console.log('CLIENT WAIT NOT MARKED', id); process.exit(1); }
      if (slow.some(x => !x.client_wait) && !live.includes('slow response')) { console.log('SLOW RESPONSE NOT MARKED', id); process.exit(1); }
      console.log('  host_access', d.host_access, 'slow', slow.length, 'peaks.hosts', Object.keys(((d.summary || {}).peaks || {}).hosts || {}).length);
    }
    console.log('targets', byId('targets').innerHTML.length, 'gens', byId('addgen').innerHTML.length, 'wfs', byId('wfs').innerHTML.length,
      'checks', byId('cks').innerHTML.length, 'hist', byId('hist').innerHTML.length, 'start', JSON.stringify(byId('start').textContent));
    if (!byId('hist').innerHTML.includes('<table')) { console.log('NO HISTORY'); process.exit(1); }
    for (const el of ['hist', 'targets', 'addgen', 'gens', 'wfs', 'cks', 'presets', 'why']) { const r = rawCodes(byId(el).innerHTML || byId(el).textContent); if (r.length) { console.log('RAW CODES in', el, [...new Set(r)].slice(0, 6)); process.exit(1); } }
  } catch (e) { console.log('TICK ERROR', e && e.stack); process.exit(1); }
})();
