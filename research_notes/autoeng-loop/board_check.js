// Render check for the bench panel (benchboard.HTML): run its script against a DOM stub and one /data
// payload; exit 1 on any exception, on an empty section, or when data that is present does not reach the page.
// Usage: node board_check.js <data.json> <page.js>
const fs = require('fs');
const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
// the Findings tab reads findings.json on every request; a captured payload without it gets the file next to this check
if (!data.findings && Object.keys(data).length) { try { data.findings = JSON.parse(fs.readFileSync(require('path').join(__dirname, 'findings.json'), 'utf8')); } catch (e) {} }
const els = {};
const mk = (id) => els[id] || (els[id] = { id, innerHTML: '', textContent: '', style: {}, classList: { add() {}, remove() {}, toggle() {} },
  setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, appendChild() {}, contains: () => false, querySelector: () => mk(id + '>q'), querySelectorAll: () => [], addEventListener() {} });
global.document = { getElementById: mk, querySelector: (s) => mk(s), querySelectorAll: () => [], createElement: (t) => mk('new-' + t), addEventListener() {}, body: mk('body') };
global.window = global; global.location = { search: '?t=x', hash: '' };
global.history = { replaceState() {} };
global.localStorage = { getItem: () => null, setItem() {} };
global.fetch = async () => ({ json: async () => data, ok: true });
global.setInterval = () => 0; global.setTimeout = () => 0;
let src = fs.readFileSync(process.argv[3], 'utf8');
src += '\n;globalThis.__tick = (typeof tick === "function") ? tick : null; globalThis.__health = {productionHealth,smokeHealth,runTimestamp};';
try { eval(src); } catch (e) { console.log('EVAL ERROR', e && e.stack); process.exit(1); }
(async () => {
  try { await globalThis.__tick(); } catch (e) { console.log('TICK ERROR', e && e.stack); process.exit(1); }
  const out = id => (els[id] || {}).innerHTML || '';
  const txt = id => (els[id] || {}).textContent || '';
  const bad = [];
  const need = (ok, what) => { if (!ok) bad.push(what); };
  const H=globalThis.__health,now=Date.UTC(2026,0,1,12)/1000;
  const snapshot=(changes={})=>({ts:now,hours:24,failures:{failed:0,total:1000},...changes});
  need(H.productionHealth(snapshot(),now).healthy,'fresh observed failure rate lost its passing state');
  need(H.productionHealth(snapshot({ts:now-180*60}),now).healthy,'snapshot freshness boundary rejected');
  const stale=H.productionHealth(snapshot({ts:now-180*60-1}),now);
  need(!stale.healthy&&stale.ratePct===0,'stale zero-failure snapshot became healthy or lost its historical rate');
  const emptyRate=H.productionHealth(snapshot({failures:{failed:0,total:0}}),now);
  need(!emptyRate.healthy&&emptyRate.ratePct===null,'empty failure population became a zero-percent health pass');
  for(const changes of [{ts:null},{ts:now+1},{ts:'unknown'},{hours:null},{failures:{failed:1,total:0}},{failures:{failed:'0',total:1000}},{failures:{failed:false,total:1000}},{failures:{failed:0,total:2.5}}])
    need(!H.productionHealth(snapshot(changes),now).healthy,'unsupported snapshot evidence became healthy: '+JSON.stringify(changes));
  const smoke=(age=0,changes={})=>({run:new Date((now-age*60)*1000).toISOString().replace(/[-:]/g,'').slice(0,15)+'-fixture',pass:5,fail:0,error:0,skip:0,...changes});
  const pair=(quick=smoke(),journey=smoke(0,{pass:10}))=>({prod:quick,'prod-journey':journey});
  need(H.smokeHealth(pair(),now).healthy,'fresh complete smoke evidence rejected');
  need(H.smokeHealth(pair(smoke(45),smoke(150)),now).healthy,'per-target smoke freshness boundary rejected');
  need(!H.smokeHealth(pair(smoke(46),smoke(1)),now).healthy,'fresh journey hid stale quick smoke');
  need(!H.smokeHealth(pair(smoke(1),smoke(151)),now).healthy,'fresh quick smoke hid stale journey');
  need(H.smokeHealth(pair(smoke(1),smoke(120)),now).oldestMinutes===120,'summary age selected the newest required report');
  need(!H.smokeHealth({prod:smoke()},now).healthy,'missing required smoke target became passing');
  for(const row of [smoke(0,{skip:1}),smoke(0,{pass:0}),smoke(0,{run:''}),smoke(-1),smoke(0,{run:'20251232T120000-invalid'}),smoke(0,{pass:'5'}),smoke(0,{error:1}),smoke(0,{pass:Number.MAX_SAFE_INTEGER,error:1})])
    need(!H.smokeHealth(pair(row),now).healthy,'incomplete or invalid smoke evidence became healthy: '+JSON.stringify(row));
  const overflow=H.smokeHealth(pair(smoke(0,{pass:Number.MAX_SAFE_INTEGER}),smoke(0,{pass:Number.MAX_SAFE_INTEGER})),now);
  need(!overflow.healthy&&overflow.total===null,'unsafe aggregate probe count became a health pass');
  // every section renders something, data or a placeholder
  const SECTIONS = ['pw', 'd_syn', 'd_can', 'd_twin', 'd_dev', 'd_alerts', 'findlist', 'winlist', 'giga', 'meta_eval', 'lb', 'suite', 'sut', 'fidelity', 'runs', 'opt', 'props', 'exps'];
  for (const id of SECTIONS) need(out(id).trim().length > 0, `${id} empty`);
  // All Operations KPIs still render after moving them off the benchmark overview.
  for (const k of ['fail', 'syn', 'can', 'twin', 'dev', 'alerts']) need(txt('k_' + k).length > 0, `k_${k} unset`);
  // data that is present must reach the page
  const pw = data.prodwatch || {}, wn = data.wins || {}, gt = (data.giga || {}).targets || {}, lb = data.leaderboard || {}, dr = data.devreg || {};
  if (pw.ts) { need(/%$/.test(txt('k_fail')), 'k_fail not a percentage');
    for (const h of pw.hosts || []) need(out('pw').includes(h.ip), `host ${h.ip} missing`); }
  if (wn.ts) { for (const r of wn.rows || []) need(out('winlist').includes(`pull/${r.pr}`), `win #${r.pr} missing`);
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
  const nAlerts = Number(txt('k_alerts')) || 0;
  need((out('d_alerts').match(/data-go=/g) || []).length === nAlerts, 'an alert without a source link');
  if (nAlerts) need(txt('kc_alerts').trim().length > 0, 'open alerts card has no caption');
  for (const x of dr.continuity_worse || []) { need(out('d_alerts').includes(x.cell), `alert lacks continuity cell ${x.cell}`); need(out('d_dev').includes(x.cell), `dev details lack cell ${x.cell}`); }
  if ((dr.continuity_worse || []).length) need(out('d_dev').includes('id=dev-cont'), 'dev continuity anchor missing');
  // Findings retain their actual titles and PR links, independent of layout.
  const fd = data.findings || {};
  if ((fd.items || []).length) {
    const fl = out('findlist');
    for (const x of fd.items) { need(fl.includes(x.title.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')), `finding missing: ${x.title}`);
      for (const n of x.prs || []) need(fl.includes(`pull/${n}"`), `finding PR #${n} not linked`); }
  }
  for (const k of ['fail', 'syn', 'can', 'twin', 'dev', 'alerts']) need(!/\bundefined\b|\bnull\b|NaN/.test(txt('k_' + k) + txt('kc_' + k)), `k_${k} shows undefined/null/NaN`);
  const LBLS = (() => { try { return JSON.parse(fs.readFileSync(require('path').join(__dirname, 'labels.json'), 'utf8')); } catch (e) { return {}; } })();
  for (const t of Object.keys(gt)) need(out('giga').includes(((LBLS.giga_targets || {})[t] || {}).name || t), `giga target ${t} missing`);
  for (const t of Object.keys(gt)) for (const f of gt[t].failed || []) need(out('giga_fail').includes(f.check), `failing check ${f.check} missing`);
  for (const e of lb.entries || []) need(out('lb').includes(e.id), `leaderboard entry ${e.id} missing`);
  if (lb.now && lb.now.state) need(txt('k_twin') !== '—', 'twin KPI empty with a leaderboard present');
  for (const id of ['k_fail', 'k_syn', 'k_can', 'k_twin', 'k_dev', 'k_alerts']) console.log(id.padEnd(9), txt(id).padEnd(10), txt('kc_' + id.slice(2)).slice(0, 90));
  for (const id of SECTIONS) console.log(id.padEnd(9), String(out(id).length).padStart(6), 'chars', out(id).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 110));
  if (bad.length) { console.log('RENDER CHECK FAILED:', bad.slice(0, 20).join('; ')); process.exit(1); }
})();
