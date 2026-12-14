'use client';

// /pricing's rate tables, Modal-style: one hairline table per group, names left, prices right, a per hour / per
// second switch for compute. Every number comes from lib/pricing.ts.

import { useState } from 'react';
import {
  BUILDS, CAPTCHA, COMPUTE, CREDIT_PACKS, FREE, HOURS_PER_MONTH, MODELS, NETWORK, RUNNERS, STORAGE, TIERS,
  runnerMinuteUsd, usd, type Rate,
} from '@/lib/pricing';

function Head({ eyebrow, title, lead, right }: { eyebrow: string; title: string; lead?: string; right?: React.ReactNode }) {
  return (
    <div className="pr-sec-head">
      <div>
        <span className="pt-eyebrow">{eyebrow}</span>
        <h2 className="pr-h2">{title}</h2>
        {lead && <p className="pr-lead">{lead}</p>}
      </div>
      {right}
    </div>
  );
}

function RateRows({ rates, perSecond = false }: { rates: Rate[]; perSecond?: boolean }) {
  return (
    <div className="pr-table" role="table">
      {rates.map((r) => {
        const sec = perSecond && r.perSeconds;
        return (
          <div key={r.name} className="pr-tr" role="row">
            <div role="cell">
              <div className="pr-name">{r.name}</div>
              {r.note && <div className="pr-note">{r.note}</div>}
            </div>
            <div role="cell" className="pr-price">
              <span className="tabular-nums">{usd(sec ? r.usd / r.perSeconds! : r.usd)}</span>
              <span className="pr-unit">{sec ? r.secondUnit : r.unit}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export default function Rates() {
  const [perSecond, setPerSecond] = useState(false);
  const twoByFour = 2 * COMPUTE[0].usd + 4 * COMPUTE[1].usd;

  return (
    <>
      <div className="pl-cell pr-sec">
        <Head
          eyebrow="Compute"
          title="Sandboxes, browsers and runners"
          lead={`Billed per second while a sandbox runs, sampled every 60 seconds. A 2 vCPU / 4 GiB sandbox is ${usd(twoByFour)} an hour.`}
          right={
            <div className="pr-switch" role="group" aria-label="Show compute prices">
              <button type="button" aria-pressed={!perSecond} onClick={() => setPerSecond(false)}>Per hour</button>
              <button type="button" aria-pressed={perSecond} onClick={() => setPerSecond(true)}>Per second</button>
            </div>
          }
        />
        <RateRows rates={COMPUTE} perSecond={perSecond} />
      </div>

      <div className="pl-cell pr-sec">
        <Head eyebrow="Storage" title="Disks, snapshots and volumes" lead={`A month is ${HOURS_PER_MONTH} hours; storage bills by the hour.`} />
        <RateRows rates={STORAGE} />
      </div>

      <div className="pl-cell pr-sec">
        <Head eyebrow="Network and builds" title="Data out, and template builds" />
        <RateRows rates={[...NETWORK, ...BUILDS]} />
      </div>

      <div className="pl-cell pr-sec">
        <Head eyebrow="CI Runners" title="GitHub Actions, per minute" lead="A runner bills as a sandbox of its size, per second, with no minimum: about half what a GitHub-hosted runner of the same core count costs. Below: vCPU and memory for one minute; disk and egress bill on top." />
        <div className="pr-table" role="table">
          {RUNNERS.map((r) => (
            <div key={r.label} className="pr-tr" role="row">
              <div role="cell">
                <div className="pr-name"><code>{r.label}</code></div>
                <div className="pr-note">{r.vcpu} vCPU, {r.memGb} GB memory · GitHub-hosted {r.vcpu}-core: {usd(r.githubUsd)} per minute ({(r.githubUsd / runnerMinuteUsd(r.vcpu, r.memGb)).toFixed(1)}× more)</div>
              </div>
              <div role="cell" className="pr-price">
                <span className="tabular-nums">{usd(runnerMinuteUsd(r.vcpu, r.memGb))}</span>
                <span className="pr-unit">per minute</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="pl-cell pr-sec">
        <Head eyebrow="AI Gateway" title="Models, per 1M tokens" lead="Billed per token from the same credits. Every response carries what it cost. Read the current list from GET /v1/inference/models." />
        <div className="pr-table" role="table">
          <div className="pr-tr pr-th" role="row">
            <div role="columnheader">Model</div>
            <div role="columnheader" className="pr-cols"><span>Input</span><span>Cached input</span><span>Output</span></div>
          </div>
          {MODELS.map((m) => (
            <div key={m.id} className="pr-tr" role="row">
              <div role="cell">
                <div className="pr-name">{m.name}</div>
                <div className="pr-note"><code>{m.id}</code></div>
              </div>
              <div role="cell" className="pr-cols tabular-nums">
                <span>{usd(m.input)}</span><span>{usd(m.cachedInput)}</span><span>{usd(m.output)}</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="pl-cell pr-sec">
        <Head eyebrow="Browsers" title="CAPTCHA solving" lead="A browser bills as a sandbox of its size. Solves are charged only when they work, at the price of their type." />
        <RateRows rates={CAPTCHA} />
      </div>

      <div className="pl-cell pr-sec">
        <Head eyebrow="Free" title="What costs nothing" />
        <ul className="pr-free">
          {FREE.map((f) => <li key={f}>{f}</li>)}
        </ul>
      </div>

      <div className="pl-cell pr-sec">
        <Head
          eyebrow="Credits and limits"
          title="Prepaid credits, limits that grow with you"
          lead={`Buy credits in packs of ${CREDIT_PACKS.map((p) => `$${p}`).join(', ')} or any amount from $5 to $1,000, or turn on auto top-up. Your tier rises as your organization pays, with no request needed.`}
        />
        <div className="pr-table" role="table">
          <div className="pr-tr pr-th pr-tier" role="row">
            <div role="columnheader">Tier</div><div role="columnheader">Reached with</div><div role="columnheader">Pool</div><div role="columnheader">Per sandbox</div>
          </div>
          {TIERS.map((t) => (
            <div key={t.tier} className="pr-tr pr-tier" role="row">
              <div role="cell" className="pr-name">{t.tier}</div>
              <div role="cell">{t.reached}</div>
              <div role="cell">{t.pool}</div>
              <div role="cell">{t.perSandbox}</div>
            </div>
          ))}
        </div>
        <p className="pr-note mt-4">Larger shapes or pools: <a href="/contact" className="underline">contact us</a>. Every rule is in the <a href="/docs/billing" className="underline">billing docs</a>.</p>
      </div>
    </>
  );
}
