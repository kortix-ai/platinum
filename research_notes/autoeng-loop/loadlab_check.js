// Render check for the Load Lab page (loadlab_panel.HTML): run its script against a DOM stub and
// fixture API answers (a running run and a finished one); exit 1 on runtime errors or missing chart data.
// Usage: node loadlab_check.js <fixtures.json> <page.js>
const fs = require('fs');
const fx = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const els = {};
const mkEl = (id) => ({ id, innerHTML: '', textContent: '', value: '', selectedOptions: [], disabled: false, clientWidth: 640, offsetWidth: 120,
  style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, getAttribute() { return null; },
  appendChild() {}, addEventListener() {}, scrollIntoView() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 150 }),
  contains: () => false, querySelector: () => mkEl(id + '>q'), querySelectorAll: () => [] });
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
try { eval(src + '\n;globalThis.__ll = {tick, select, renderLive, compare, normEvent};'); } catch (e) { console.log('EVAL ERROR', e && e.stack); process.exit(1); }
(async () => {
  const L = globalThis.__ll;
  try {
    for (const [event, expected] of [
      [{type: 'dynamic_case', result: {status: 'fail'}}, false],
      [{type: 'dynamic_case', result: {status: 'error'}}, false],
      [{type: 'dynamic_case', result: {status: 'pass'}}, true],
      [{type: 'dynamic_case', result: {}}, null],
      [{type: 'generator', status: 'failed'}, false],
      [{type: 'generator', errors: {refused: 1}}, false],
    ]) {
      if (L.normEvent(event).ok !== expected) throw new Error('Producer failure classification lost: ' + JSON.stringify(event));
    }
    await L.tick();
    for (const id of fx.check_runs) {
      await L.select(id);
      console.log('run', id, 'load chart', byId('c_load').innerHTML.includes('<path') ? 'drawn' : 'EMPTY');
      const need = ['c_load', 'c_shed', 'c_lat', 'c_lag', 'c_db'].filter(c => !byId(c).innerHTML.includes('<svg'));
      if (need.length || !byId('c_load').innerHTML.includes('<path')) {
        console.log('MISSING CHART DATA', need); process.exit(1); }
      // host_access false: the note replaces the host charts; an unmeasured host must never draw as an idle one
      const d = fx.routes[`source/${fx.source}/runs/${id}`] || {}, hosts = byId('c_hosts').innerHTML;
      if (d.host_access === false && hosts.includes('<svg')) { console.log('UNMEASURED HOST DRAWN AS DATA', id); process.exit(1); }
      const slow = ((d.summary || {}).load || {}).slow || [];
      console.log('  host_access', d.host_access, 'slow', slow.length, 'peaks.hosts', Object.keys(((d.summary || {}).peaks || {}).hosts || {}).length);
    }
    console.log('targets', byId('targets').innerHTML.length, 'gens', byId('addgen').innerHTML.length, 'wfs', byId('wfs').innerHTML.length,
      'checks', byId('cks').innerHTML.length, 'hist', byId('hist').innerHTML.length, 'start', JSON.stringify(byId('start').textContent));
  } catch (e) { console.log('TICK ERROR', e && e.stack); process.exit(1); }
})();
