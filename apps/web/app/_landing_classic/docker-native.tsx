// RUNTIME — Docker-native section (Daytona-style "everything Docker gives
// you" answer, scoped to what we actually ship — every claim maps to docs:
// cli.md `pt template build --image/--repo`, declarative-builder.md).
// Server component: the snippet arrives Shiki-highlighted from page.tsx.

const POINTS: { t: string; d: string }[] = [
  {
    t: 'Any image is a template',
    d: 'Point at any OCI ref — python:3.12-slim, your private registry build — and it boots as a microVM sandbox.',
  },
  {
    t: 'Dockerfile builds',
    d: 'Hand us a git repo and its Dockerfile; the template builds from source.',
  },
  {
    t: 'Declarative builder',
    d: 'Define images as a chain of steps in the SDK — content-hashed, so an identical spec is a cache hit, not a rebuild.',
  },
  {
    t: 'Any language, any stack',
    d: 'If it runs in a container, it runs here — with snapshot, fork, and per-second billing on top.',
  },
];

export default function DockerNative({ html }: { html: string }) {
  return (
    <div style={{ maxWidth: 880 }}>
      <div className="grid sm:grid-cols-2">
        {POINTS.map((p, i) => (
          <div key={p.t} className={'pt-frame p-6' + (i % 2 === 1 ? ' sm:-ml-px' : '') + (i > 1 ? ' -mt-px' : '')}>
            <div className="text-[10px] tabular-nums mb-3" style={{ color: 'var(--pt-600)' }}>{String(i + 1).padStart(2, '0')}</div>
            <div className="text-[15px] mb-2" style={{ color: 'var(--pt-100)', fontWeight: 500 }}>{p.t}</div>
            <div className="text-[13.5px] leading-relaxed" style={{ color: 'var(--pt-300)' }}>{p.d}</div>
          </div>
        ))}
      </div>
      <div className="pt-frame" style={{ marginTop: -1 }}>
        <div className="px-6 py-3 pt-frame-b flex items-baseline justify-between">
          <span className="pt-label" style={{ fontSize: 10 }}>image → sandbox</span>
          <span className="text-[10.5px]" style={{ color: 'var(--pt-600)' }}>docs/cli.md</span>
        </div>
        <pre className="pt-code">
          <code dangerouslySetInnerHTML={{ __html: html }} />
        </pre>
      </div>
      {/* base-image ecosystem strip — factories from docs/declarative-builder.md */}
      <div className="pt-frame" style={{ marginTop: -1 }}>
        <div className="px-6 py-3 pt-frame-b flex items-baseline justify-between">
          <span className="pt-label" style={{ fontSize: 10 }}>base images</span>
          <span className="text-[10.5px]" style={{ color: 'var(--pt-500)' }}>pin a version or a sha256 digest</span>
        </div>
        <div className="px-6 py-4 flex flex-wrap gap-2">
          {['python', 'node', 'bun', 'ubuntu', 'debian', 'alpine', 'any OCI ref'].map((b) => (
            <span key={b} className="px-3 py-1.5 text-[12px]" style={{ border: '1px solid var(--pt-800)', color: 'var(--pt-200)', fontFamily: 'var(--font-mono)' }}>
              {b}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
