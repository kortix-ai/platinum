// The Kortix repo's live star count for the landing's About badge. Read from the public GitHub API at render and
// cached for an hour (Next's fetch cache), so a page view never waits on GitHub and the number is at most an hour
// old. If GitHub does not answer, the badge falls back to the last figure we checked by hand, never a made-up one.

export const KORTIX_REPO = 'kortix-ai/suna';
/** Checked by hand on 2026-11-23: 20,789 stars. Used only when the API call fails. */
const FALLBACK = 20_789;

export async function kortixStars(): Promise<number> {
  try {
    const r = await fetch(`https://api.github.com/repos/${KORTIX_REPO}`, {
      headers: { Accept: 'application/vnd.github+json' },
      next: { revalidate: 3600 },
    });
    if (!r.ok) return FALLBACK;
    const d = (await r.json()) as { stargazers_count?: number };
    return typeof d.stargazers_count === 'number' ? d.stargazers_count : FALLBACK;
  } catch {
    return FALLBACK;
  }
}

/** 20789 → "20.8k", 1234 → "1.2k", 999 → "999". */
export function formatStars(n: number): string {
  if (n < 1000) return String(n);
  const k = Math.round(n / 100) / 10;   // as GitHub shows it
  return `${k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)}k`;
}
