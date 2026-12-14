// ROADMAP — what Platinum ships, what is in early access and what is planned. The repository README's Products
// section is the same list in prose, so change both together. Early access = shipped behind a config switch
// (apps/api/src/config.ts); Planned = not built yet, and no dates.

type Product = { t: string; d: string; href?: string };

export const PRODUCT_STAGES: { stage: string; line: string; items: Product[] }[] = [
  {
    stage: 'Available',
    line: 'Shipped, for everyone.',
    items: [
      { t: 'Sandboxes',  href: '/docs/sandboxes', d: 'A micro-VM per agent with its own kernel. Snapshot, fork, or stop and resume with memory kept.' },
      { t: 'Volumes',    href: '/docs/volumes',   d: 'Versioned file systems that outlive every sandbox. Each one is also an S3 bucket.' },
      { t: 'Browsers',   href: '/docs/browsers',  d: 'Chromium in its own micro-VM over CDP. Profiles stay signed in; watch and take over live.' },
      { t: 'CI Runners', href: '/docs/runners',   d: 'GitHub Actions jobs, each in a fresh sandbox. Change one runs-on: line.' },
      { t: 'Inference',  href: '/docs/inference', d: 'Open models over an OpenAI-compatible API, billed per token.' },
    ],
  },
  {
    stage: 'Early access',
    line: 'Shipped behind a switch, turned on per organization.',
    items: [
      { t: 'Managed PI',        d: 'Hosted PI coding agents. Sessions over REST, their messages and files on your volumes.' },
      { t: 'Apps',              d: 'Long-running services on a stable URL, deployed from an image or a build.' },
      { t: 'Workers',           d: 'Serverless Workers on Platinum hosts, each one booting from a folder.' },
      { t: 'Schedules',         d: 'Cron that starts a sandbox, runs a command and stops it again.' },
      { t: 'SDK compatibility', d: 'Keep the sandbox or browser SDK you already use. Change its base URL.' },
      { t: 'PTXP',              d: 'Your dev machine on Platinum. Private beta.' },
    ],
  },
  {
    stage: 'Planned',
    line: 'Not built yet.',
    items: [
      { t: 'Managed GPU',            d: 'GPU machines and GPU sandboxes, scheduled next to everything else.' },
      { t: 'Inference on your GPUs', d: 'Serve open models on your own GPUs, behind the same Inference API.' },
      { t: 'Hybrid inference',       d: 'Split each model’s traffic between your GPUs and API providers.' },
      { t: 'Managed PI Cloud',       d: 'Managed PI for every organization, on by default.' },
    ],
  },
];

// `stages`: the landing's Roadmap shows only Early access and Planned; Available is the Products tabs above it.
export default function Products({ stages }: { stages?: string[] }) {
  return (
    <div className="flex flex-col gap-10">
      {PRODUCT_STAGES.filter((s) => !stages || stages.includes(s.stage)).map((s) => (
        <div key={s.stage}>
          <div className="flex items-baseline gap-3 mb-4">
            <span className="pt-label" style={{ color: 'var(--pt-100)' }}>{s.stage}</span>
            <span className="text-[12px]" style={{ color: 'var(--pt-400)' }}>{s.line}</span>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-3" style={{ borderTop: '1px solid var(--pt-800)', borderLeft: '1px solid var(--pt-800)' }}>
            {s.items.map((p) => {
              const body = (
                <>
                  <div className="text-[15px] mb-2" style={{ color: s.stage === 'Planned' ? 'var(--pt-300)' : 'var(--pt-100)' }}>
                    {p.t}{p.href && <span aria-hidden style={{ marginLeft: 6, color: 'var(--pt-400)' }}>→</span>}
                  </div>
                  <div className="text-[13px] leading-relaxed" style={{ color: 'var(--pt-400)' }}>{p.d}</div>
                </>
              );
              const cls = 'block p-5 pt-frame-r pt-frame-b';
              return p.href
                ? <a key={p.t} href={p.href} className={cls} style={{ background: 'var(--pt-950)' }}>{body}</a>
                : <div key={p.t} className={cls} style={{ background: 'var(--pt-950)' }}>{body}</div>;
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
