import { expect, test } from 'bun:test';

// A merge-job wait (afterJob) on a sub_path mount is answered as soon as the job
// is final, with the head's commit and no image, instead of the "still being
// derived" 503: a restore's reopen waits behind that mount's last commit, which
// waits on this answer (prod 2026-10-30: 6-70 s resumes on Kortix sub_path mounts).
test('a finished merge-job wait does not wait for the sub_path image', async () => {
  const src = await Bun.file(new URL('./hostApi.ts', import.meta.url)).text();
  const fn = src.slice(src.indexOf('export async function hostMountHead'), src.indexOf('\n}\n', src.indexOf('export async function hostMountHead')));
  const derive = fn.indexOf('ensureSubimage(');
  const early = fn.indexOf('if (jobFinal) return jobOutcome();');
  const busy = fn.indexOf("'the sub_path image of the head is still being derived'");
  expect(derive).toBeGreaterThan(-1);
  expect(early).toBeGreaterThan(derive);
  expect(busy).toBeGreaterThan(early);
  expect(fn.slice(fn.indexOf('const jobOutcome'), derive)).toContain("imageSha: ''");
});
