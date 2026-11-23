// A minimal Prometheus text-format registry (exposition format 0.0.4):
// counters, gauges and histograms with labels. Enough for /metrics without a
// client library; prom-client would bring a default registry, process
// collectors and a dependency for what is a few dozen lines here.
//
// In-process metrics (counters and histograms fed by hooks) are this
// instance's: scrape every instance and sum. Gauges set at scrape time from
// Postgres describe the whole deployment and read the same on every instance.

type Labels = Record<string, string>;
const key = (l: Labels) => JSON.stringify(Object.entries(l).sort(([a], [b]) => a.localeCompare(b)));

// Label values escape backslash, double quote and newline; HELP escapes
// backslash and newline (the format's two escaping rules).
const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const fmtLabels = (l: Labels) => {
  const parts = Object.entries(l).map(([k, v]) => `${k}="${esc(v)}"`);
  return parts.length ? `{${parts.join(',')}}` : '';
};
const num = (n: number) => Number.isNaN(n) ? 'NaN' : n === Infinity ? '+Inf' : n === -Infinity ? '-Inf' : String(n);

interface Metric { name: string; render(): string[] }

function header(name: string, help: string, type: string) {
  return [`# HELP ${name} ${help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')}`, `# TYPE ${name} ${type}`];
}

export class Counter implements Metric {
  private v = new Map<string, { l: Labels; n: number }>();
  constructor(readonly name: string, readonly help: string) {}
  inc(l: Labels = {}, by = 1) {
    const k = key(l);
    const cur = this.v.get(k) ?? { l, n: 0 };
    cur.n += by;
    this.v.set(k, cur);
  }
  get(l: Labels = {}) { return this.v.get(key(l))?.n ?? 0; }
  reset() { this.v.clear(); }
  render() {
    return [...header(this.name, this.help, 'counter'), ...[...this.v.values()].map(({ l, n }) => `${this.name}${fmtLabels(l)} ${num(n)}`)];
  }
}

/** Set at scrape time; `set()` replaces every series (a gauge is a snapshot). */
export class Gauge implements Metric {
  private v = new Map<string, { l: Labels; n: number }>();
  constructor(readonly name: string, readonly help: string, private readonly type: 'gauge' | 'counter' = 'gauge') {}
  set(n: number, l: Labels = {}) { this.v.set(key(l), { l, n }); }
  clear() { this.v.clear(); }
  render() {
    return [...header(this.name, this.help, this.type), ...[...this.v.values()].map(({ l, n }) => `${this.name}${fmtLabels(l)} ${num(n)}`)];
  }
}

export class Histogram implements Metric {
  private v = new Map<string, { l: Labels; counts: number[]; sum: number; count: number }>();
  constructor(readonly name: string, readonly help: string, readonly buckets: number[]) {
    this.buckets = [...buckets].sort((a, b) => a - b);
  }
  observe(x: number, l: Labels = {}) {
    const k = key(l);
    const cur = this.v.get(k) ?? { l, counts: this.buckets.map(() => 0), sum: 0, count: 0 };
    // Stored per bucket, made cumulative when rendered.
    const i = this.buckets.findIndex(b => x <= b);
    if (i >= 0) cur.counts[i]!++;
    cur.sum += x;
    cur.count++;
    this.v.set(k, cur);
  }
  count(l: Labels = {}) { return this.v.get(key(l))?.count ?? 0; }
  reset() { this.v.clear(); }
  render() {
    const out = header(this.name, this.help, 'histogram');
    for (const { l, counts, sum, count } of this.v.values()) {
      let acc = 0;
      this.buckets.forEach((b, i) => { acc += counts[i]!; out.push(`${this.name}_bucket${fmtLabels({ ...l, le: num(b) })} ${acc}`); });
      out.push(`${this.name}_bucket${fmtLabels({ ...l, le: '+Inf' })} ${count}`);
      out.push(`${this.name}_sum${fmtLabels(l)} ${num(sum)}`);
      out.push(`${this.name}_count${fmtLabels(l)} ${count}`);
    }
    return out;
  }
}

export class Registry {
  private metrics: Metric[] = [];
  add<M extends Metric>(m: M): M { this.metrics.push(m); return m; }
  render(): string { return this.metrics.map(m => m.render().join('\n')).join('\n') + '\n'; }
}

export const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
