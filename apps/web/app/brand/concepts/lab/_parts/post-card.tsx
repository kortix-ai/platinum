import Plate from '../../../_kit/plate';
import type { Post } from './posts';

export function PostCard({ p, animate = false }: { p: Post; animate?: boolean }) {
  return (
    <a href={`/brand/concepts/lab/blog#${p.slug}`} id={p.slug} className="post" style={{ ['--accent' as string]: p.accent }}>
      <div className="plate">
        <Plate gen={p.gen} seed={p.seed} accent={p.accent} animate={animate} cover={{ title: p.cover, sub: p.sub, boxed: p.boxed }} />
      </div>
      <div className="m">
        <span className="tag">{p.tag}</span>
        <span className="meta">{p.date}</span>
      </div>
      <div className="t">{p.title}</div>
    </a>
  );
}
