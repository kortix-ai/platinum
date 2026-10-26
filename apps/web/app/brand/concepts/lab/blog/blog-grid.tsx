'use client';

import { useState } from 'react';
import { PostCard } from '../_parts/post-card';
import { POSTS, TAGS, type Tag } from '../_parts/posts';

export default function BlogGrid() {
  const [tag, setTag] = useState<Tag | 'ALL'>('ALL');
  const shown = tag === 'ALL' ? POSTS : POSTS.filter((p) => p.tag === tag);
  return (
    <div className="blog-body">
      <div className="chips" role="tablist" aria-label="Filter posts">
        {(['ALL', ...TAGS] as const).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tag === t} className="chip" data-on={tag === t ? '1' : undefined} onClick={() => setTag(t)}>
            {t}<span className="c">{t === 'ALL' ? POSTS.length : POSTS.filter((p) => p.tag === t).length}</span>
          </button>
        ))}
      </div>
      {shown.length ? (
        <div className="post-grid">{shown.map((p) => <PostCard key={p.slug} p={p} />)}</div>
      ) : (
        <div className="frame" style={{ padding: 40, minHeight: 240, display: 'grid', placeItems: 'center' }}>
          <span className="meta">No case studies yet. They start with the first customer who agrees to one.</span>
        </div>
      )}
    </div>
  );
}
