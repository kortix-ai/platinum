// The publish prewarm's scheduling bounds, without a database.
//
// prewarmFreshTemplates() (templatePrewarm.ts) asks Postgres which (host, new
// template) pairs are eligible, then pickPublishPrewarms() decides what to
// queue THIS cycle. That choice is where "warm every new template on every
// host" stops being a storm: one materialize per host at a time, the newest
// template first (the one a wave is about to hit), and a region-wide budget of
// in-flight publish prewarms. The SQL side is pinned against a real server in
// templatePrewarm.publish.int.test.ts.
import { expect, test } from 'bun:test';
import { pickPublishPrewarms, type PublishCandidate, PUBLISH_MAX_INFLIGHT, PUBLISH_PER_HOST_PER_HOUR, PUBLISH_MAX_DISK_PCT } from './templatePrewarm';

const at = (min: number) => new Date(Date.UTC(2026, 9, 18, 12, min));
const cand = (host: string, tpl: string, createdMin: number, dir: string | null = `org_x__${tpl}`): PublishCandidate => ({
  host_id: host, template_id: tpl, rootfs_path: `/var/platinum/data/templates/${dir}/rootfs.ext4`,
  manifest_s3_key: `templates/${tpl}/manifest.json`, manifest_s3_bucket: null, total_size_bytes: 2 ** 31,
  dir: dir as string, created_at: at(createdMin),
});

test('one materialize per host per cycle, whatever the candidate list holds', () => {
  const rows = [cand('h1', 'a', 1), cand('h1', 'b', 2), cand('h2', 'a', 1), cand('h2', 'b', 2), cand('h3', 'a', 1)];
  const picks = pickPublishPrewarms(rows, 100);
  expect(picks.map((p) => p.host_id).sort()).toEqual(['h1', 'h2', 'h3']);
});

test('the newest template goes first: it is the one a wave is about to hit', () => {
  const rows = [cand('h1', 'old', 1), cand('h1', 'new', 9), cand('h2', 'old', 1), cand('h2', 'new', 9)];
  const picks = pickPublishPrewarms(rows, 100);
  expect(picks.map((p) => `${p.host_id}:${p.template_id}`)).toEqual(['h1:new', 'h2:new']);
});

test('the region-wide budget caps a fan-out, and a spent budget queues nothing', () => {
  const rows = Array.from({ length: 20 }, (_, i) => cand(`h${i}`, 'a', 1));
  expect(pickPublishPrewarms(rows, 3)).toHaveLength(3);
  expect(pickPublishPrewarms(rows, 0)).toEqual([]);
  expect(pickPublishPrewarms(rows, -2)).toEqual([]);
});

test('a candidate with no template dir is never queued (it would match any null-named presence entry)', () => {
  const rows = [cand('h1', 'a', 5, null), cand('h1', 'b', 1)];
  expect(pickPublishPrewarms(rows, 10).map((p) => p.template_id)).toEqual(['b']);
});

test('created_at arrives as a Date or as a timestamp string; both order the same', () => {
  const rows = [{ ...cand('h1', 'a', 1), created_at: at(1).toISOString() }, cand('h1', 'b', 7)];
  expect(pickPublishPrewarms(rows, 10).map((p) => p.template_id)).toEqual(['b']);
});

test('the bounds stay where the PR and the flag description say they are', () => {
  // Raising any of these changes the disk and S3 cost the flag was approved
  // with (config.ts flags.template_publish_prewarm). Change both together.
  expect(PUBLISH_MAX_INFLIGHT).toBe(8);
  expect(PUBLISH_PER_HOST_PER_HOUR).toBe(6);
  expect(PUBLISH_MAX_DISK_PCT).toBe(75);
});
