// How Platinum prices compute. Sources: docs/billing.md (what is billed per state,
// limits, zero balance); apps/api/src/config.ts pricing defaults (9 µ$/vCPU·s,
// 3 µ$/GiB·s, 72 µ$/GB·h, archived 36 µ$/GB·h); app/_landing/economics.tsx for
// competitor list rates (observed 2026-07-23) and the comparison basis. The fleet
// numbers are computed from those rates.

import { Call, Code, H2, Short } from './prose';

const FLEET: [string, string, string, string][] = [
  ['Platinum', '$0.1087', '$1,631', '—'],
  ['E2B', '$0.1656', '$2,484', '−34%'],
  ['Daytona', '$0.1661', '$2,492', '−35%'],
  ['Cloudflare Containers', '$0.1825', '$2,738', '−40%'],
  ['Modal (Sandbox)', '$0.2380', '$3,570', '−54%'],
  ['AWS Lambda MicroVMs', '$0.2533', '$3,799', '−57%'],
  ['Vercel Sandbox', '$0.3408', '$5,112', '−68%'],
];

export default function Pricing() {
  return (
    <>
      <p>
        Platinum prices a sandbox the way a computer costs money: the processor time it holds, the memory it holds, and the disk it keeps.
        There is no per-sandbox fee, no per-create fee and no minimum size, and compute stops the moment a sandbox stops.
      </p>
      <Short items={[
        '9 µ$ per vCPU-second, 3 µ$ per GiB-second, 72 µ$ per GB-hour of disk.',
        'A stopped sandbox pays only for its disk; an archived one pays half that.',
        'A 1,000-box agent fleet costs about $1,631 a month, 34% less than the next cheapest cloud we compare.',
      ]} />

      <H2 id="units">Three units</H2>
      <div className="tbl"><table>
        <thead><tr><th>Unit</th><th>Rate</th><th>Per hour or month</th></tr></thead>
        <tbody>
          <tr><td>vCPU</td><td className="num">9 µ$ / vCPU·s</td><td className="num">$0.0324 / vCPU·h</td></tr>
          <tr><td>Memory</td><td className="num">3 µ$ / GiB·s</td><td className="num">$0.0108 / GiB·h</td></tr>
          <tr><td>Disk</td><td className="num">72 µ$ / GB·h</td><td className="num">≈ $0.0526 / GB·month</td></tr>
          <tr><td>Archived disk</td><td className="num">36 µ$ / GB·h</td><td className="num">≈ $0.0263 / GB·month</td></tr>
        </tbody>
      </table></div>
      <p>
        Usage is sampled every 60 seconds and priced at those rates. Archived disk costs half because it has left the host’s NVMe for
        object storage. Everything draws down one prepaid balance, on one bill with inference.
      </p>

      <H2 id="states">What each state costs</H2>
      <p>
        A running sandbox pays for CPU, memory and disk. A stopped one pays only for disk: 10 GB kept for a month is about $0.52, or $0.26
        archived. The lever on idle cost is <code>auto_stop_minutes</code>; stopping saves memory where it can, so the next start resumes
        rather than boots.
      </p>
      <Code label="Terminal" lang="bash">{`
pt api POST /v1/sandboxes -d '{"template": "pt-base", "auto_stop_minutes": 10}'
pt api /v1/billing/usage --query "group=sandbox"   # spend per sandbox
`}</Code>

      <H2 id="fleet">A worked fleet</H2>
      <p>
        1,000 sandboxes, each 2 vCPU, 4 GiB and a 10 GB disk, each running 30 minutes a day for 30 days: 15,000 sandbox-hours.
      </p>
      <Code label="One running hour" lang="text">{`
  2 vCPU × $0.0324            = $0.0648
  4 GiB  × $0.0108            = $0.0432
 10 GB   × $0.0526 / 730 h    = $0.0007
 ──────────────────────────────────────
                                $0.1087 per hour  →  $1,631 a month
`}</Code>
      <p>The same fleet on each provider’s published per-unit list rates, on one basis:</p>
      <div className="tbl"><table>
        <thead><tr><th>Provider</th><th>Per box-hour</th><th>Fleet / month</th><th>Platinum saves</th></tr></thead>
        <tbody>
          {FLEET.map(([n, h, m, x]) => (
            <tr key={n} className={n === 'Platinum' ? 'me' : undefined}><td>{n}</td><td className="num">{h}</td><td className="num">{m}</td><td className="num">{x}</td></tr>
          ))}
        </tbody>
      </table></div>
      <p>
        Compute and disk are billed per running hour for everyone; disk is prorated after each free allowance. Active-CPU billers are shown at
        full utilization, an unpublished storage overage is modelled as zero, and base fees, egress and free credits are excluded. Rates
        observed on each pricing page on 2026-07-23.
      </p>

      <H2 id="limits">Limits and a zero balance</H2>
      <p>
        An alert (<code>usage_alert_usd</code>) only warns. A limit (<code>usage_limit_usd</code>, or <code>limit_usd</code> per member)
        warns at 50, 80 and 90% and blocks spend-increasing calls at 100% with <code>402</code>; reads, stops and deletes stay open. At a
        zero balance, running sandboxes get 60 minutes of grace and are then stopped, never deleted.
      </p>

      <H2 id="better">Where it can still improve</H2>
      <ul>
        <li><strong>Idle CPU.</strong> A running box pays for its vCPUs while its agent waits on a model. Pricing closer to real use is the biggest open question.</li>
        <li><strong>Automatic archiving.</strong> Boxes stopped for days could drop to the archived rate without anyone asking.</li>
        <li><strong>Bytes stored once.</strong> Chunk-level deduplication for volumes, behind a flag today, would bill a fleet for unique data only.</li>
      </ul>
      <Call title="Check it yourself">
        Every usage row is visible per sandbox (<code>GET /v1/sandboxes/:id/usage</code>) and per organization, so any number here can be
        checked against your own bill.
      </Call>
    </>
  );
}
