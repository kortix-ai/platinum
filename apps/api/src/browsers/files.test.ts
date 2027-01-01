// browsers/files.ts on its own: the name rule, the multipart reader, and that every place that
// names the downloads and uploads folders or the caps names the same ones (the API, the guest's CDP
// proxy and filter, the boot policy). The guest steps run for real in guest/files.e2e.test.ts.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { afterAll, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

class BrowserError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
mock.module('./service', () => ({ BrowserError, runningBrowserSandbox: async () => ({}), browserSealed: async () => false }));
const files = await import('./files');
const { DOWNLOADS_POLICY_FILE, downloadsPolicy, expandedSupervisor, BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR } = await import('./image');
const filter = require('./guest/cdp-filter.cjs');
const dir = mkdtempSync(join(tmpdir(), 'pt-files-unit-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('a file name is one name the guest and the restricted filter agree on, or refused', () => {
  for (const ok of ['a.pdf', 'résumé (1).pdf', 'x y', 'a..b', 'a.', '-', 'statement.download', 'é'.repeat(127)]) expect(files.fileName(ok)).toBe(ok);
  for (const bad of ['', '.', '..', '.bashrc', '../x', 'a/b', '/etc/passwd', 'a\nb', 'a\u0000b', 'a\u007fb', 'x.crdownload', 'é'.repeat(128), 'a'.repeat(256), 7, null]) {
    expect(files.fileName(bad)).toBeNull();
  }
  // The filter takes exactly the uploads the API could have written.
  const set = (n: string) => !!filter.CHECKS.get('DOM.setFileInputFiles')({ files: [`${filter.UPLOAD_DIR}/${n}`] });
  for (const n of ['a.pdf', 'résumé (1).pdf', 'é'.repeat(127)]) expect(set(n)).toBe(true);
  for (const n of ['.bashrc', '..', 'a/b', 'a\nb', 'é'.repeat(128)]) expect(set(n)).toBe(false);
});

test('the folders and the caps are the same everywhere', () => {
  expect(filter.DOWNLOAD_DIR).toBe(files.DOWNLOAD_DIR);
  expect(filter.UPLOAD_DIR).toBe(files.UPLOAD_DIR);
  expect(downloadsPolicy().DownloadDirectory).toBe(files.DOWNLOAD_DIR);
  const proxy = readFileSync(join(import.meta.dir, 'guest', 'cdp-proxy.cjs'), 'utf8');
  expect(proxy).toContain(`process.env.PT_CDP_DOWNLOAD_DIR ?? '${files.DOWNLOAD_DIR}'`);
  expect(proxy).toContain(`'${files.DOWNLOAD_FILE_MAX},${files.DOWNLOAD_TOTAL_MAX},${files.DOWNLOAD_FILES_MAX},${files.DOWNLOAD_STALL_MS}'`);
  expect(proxy).toContain("path.join(path.dirname(DL), '.pt-running.json')");
  // Both templates write the downloads policy at boot, before Chromium starts.
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR].map(expandedSupervisor)) {
    const lines = sup.split('\n');
    const w = lines.findIndex((l) => l.includes(DOWNLOADS_POLICY_FILE));
    expect(w).toBeGreaterThan(-1);
    expect(JSON.parse(/echo '([^']+)'/.exec(lines[w])![1])).toEqual({ DownloadDirectory: files.DOWNLOAD_DIR, PromptForDownloadLocation: false });
    expect(w).toBeLessThan(lines.findIndex((l) => l.includes('/usr/bin/chromium') && !l.includes('warm-profile')));
  }
});

test('multipart: the one file part as a byte range, its filename, and what is refused', async () => {
  expect(files.multipartBoundary('multipart/form-data; boundary=----x1')).toBe('----x1');
  expect(files.multipartBoundary('multipart/form-data; boundary="a b"')).toBe('a b');
  expect(files.multipartBoundary('application/octet-stream')).toBeNull();
  const body = (parts: string[], b = 'BND') => parts.map((p) => `--${b}\r\n${p}\r\n`).join('') + `--${b}--\r\n`;
  const at = async (text: string | Uint8Array) => {
    const p = join(dir, 'spool');
    writeFileSync(p, text);
    return files.multipartFile(p, Buffer.byteLength(typeof text === 'string' ? text : Buffer.from(text)), 'BND');
  };
  const one = body(['Content-Disposition: form-data; name="file"; filename="cv.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF bytes\r\n--BNDish']);
  const r = await at(one) as { start: number; end: number; filename: string };
  expect(one.slice(r.start, r.end)).toBe('%PDF bytes\r\n--BNDish');
  expect(r.filename).toBe('cv.pdf');
  expect((await at(body([`Content-Disposition: form-data; name="file"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf\r\n\r\nx`])) as any).filename).toBe('résumé.pdf');
  expect((await at(body(['Content-Disposition: form-data; name="file"; filename="a\\"b.txt"\r\n\r\nx'])) as any).filename).toBe('a"b.txt');
  expect(await at(body(['Content-Disposition: form-data; name="a"; filename="a"\r\n\r\n1', 'Content-Disposition: form-data; name="b"; filename="b"\r\n\r\n2'])))
    .toEqual({ error: 'send one file per upload: the body has more than one part' });
  expect(await at('preamble\r\n' + one)).toEqual({ error: 'the body must start with --BND' });
  expect(await at('--BND\r\nContent-Disposition: form-data; name="f"; filename="x"\r\n\r\nno end')).toEqual({ error: 'the body has no closing delimiter' });
  // A delimiter split across the reader's 1 MiB chunks is still found.
  const big = 'z'.repeat(2 ** 20 - 20);
  const r2 = await at(body([`Content-Disposition: form-data; name="f"; filename="big.bin"\r\n\r\n${big}`])) as { start: number; end: number };
  expect(r2.end - r2.start).toBe(big.length);
});

test('an upload over one transport write splits into parts no larger than one write, covering every byte once', async () => {
  const { partRanges, uploadFileMax, UPLOAD_FILE_MAX } = await import('./files');
  // A transport write smaller than the upload cap, so uploads split (the default write is 128 MiB, over the cap).
  const one = 16 * 2 ** 20 - 4096;
  expect(uploadFileMax()).toBe(UPLOAD_FILE_MAX);
  expect(UPLOAD_FILE_MAX).toBeGreaterThan(one);
  for (const size of [1, one - 1, one, one + 1, 2 * one, 50 * 2 ** 20, UPLOAD_FILE_MAX]) {
    const r = partRanges(size, one);
    expect(r.length).toBe(Math.ceil(size / one));
    expect(r[0]!.start).toBe(0);
    expect(r.at(-1)!.end).toBe(size);
    for (let i = 0; i < r.length; i++) {
      expect(r[i]!.end - r[i]!.start).toBeGreaterThan(0);
      expect(r[i]!.end - r[i]!.start).toBeLessThanOrEqual(one);
      if (i > 0) expect(r[i]!.start).toBe(r[i - 1]!.end);
    }
  }
  expect(partRanges(0, one)).toEqual([]);
  expect(() => partRanges(10, 0)).toThrow();
});

test('the join step: parts in order replace the file whole, then are removed; a failed join keeps the old file and removes the parts', async () => {
  const { joinPartsCmd } = await import('./files');
  const dir = mkdtempSync(join(tmpdir(), 'pt-join-'));
  try {
    const dest = join(dir, 'up loaded "x".bin');
    writeFileSync(dest, 'OLD');
    const parts = ['a', 'b', 'c'].map((p, i) => { const f = join(dir, `t-${i}`); writeFileSync(f, p.repeat(3 + i)); return f; });
    const run = (argv: string[]) => {
      const r = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'pipe' });
      return JSON.parse(r.stdout.toString().trim().split('\n').pop()!);
    };
    expect(run(joinPartsCmd(dest, join(dir, 't-all'), parts))).toEqual({ ok: true });
    expect(readFileSync(dest, 'utf8')).toBe('aaabbbbccccc');
    expect((Bun.spawnSync(['stat', '-c', '%a', dest]).stdout.toString().trim())).toBe('644');
    for (const p of [...parts, join(dir, "t-all")]) expect(await Bun.file(p).exists()).toBe(false);

    writeFileSync(dest, 'KEEP');
    const more = [join(dir, 'u-0'), join(dir, 'u-missing')];
    writeFileSync(more[0]!, 'zz');
    const failed = run(joinPartsCmd(dest, join(dir, 'u-all'), more));
    expect(failed.ok).toBe(false);
    expect(failed.code).toBe('join_failed');
    expect(readFileSync(dest, 'utf8')).toBe('KEEP');
    expect(await Bun.file(more[0]!).exists()).toBe(false);
    expect(await Bun.file(join(dir, 'u-all')).exists()).toBe(false);

    // A browser's first upload larger than one write: no upload has made its directory yet.
    const fresh = join(dir, 'uploads', 'big.bin');
    const first = [join(dir, 'v-0'), join(dir, 'v-1')];
    writeFileSync(first[0]!, 'one');
    writeFileSync(first[1]!, 'two');
    expect(run(joinPartsCmd(fresh, join(dir, 'v-all'), first))).toEqual({ ok: true });
    expect(readFileSync(fresh, 'utf8')).toBe('onetwo');
    expect(Bun.spawnSync(['stat', '-c', '%a', join(dir, 'uploads')]).stdout.toString().trim()).toBe('755');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the join appends part by part (removing each), and names the failing step and the free space', async () => {
  const { joinPartsCmd } = await import('./files');
  const dir = mkdtempSync(join(tmpdir(), 'pt-join-peak-'));
  try {
    const parts = [0, 1, 2, 3].map((i) => { const f = join(dir, `p-${i}`); writeFileSync(f, String(i).repeat(1000)); return f; });
    const argv = joinPartsCmd(join(dir, 'out.bin'), join(dir, 'tmp.bin'), parts);
    const r = Bun.spawnSync(argv, { stdout: 'pipe' });
    expect(JSON.parse(r.stdout.toString().trim())).toEqual({ ok: true });
    expect(readFileSync(join(dir, 'out.bin'), 'utf8')).toBe('0'.repeat(1000) + '1'.repeat(1000) + '2'.repeat(1000) + '3'.repeat(1000));
    for (const p of parts) expect(await Bun.file(p).exists()).toBe(false);
    // A missing middle part: the answer names the step and the free space; nothing is left behind.
    const more = [0, 1].map((i) => { const f = join(dir, `q-${i}`); writeFileSync(f, 'x'); return f; });
    const bad = Bun.spawnSync(joinPartsCmd(join(dir, 'out.bin'), join(dir, 'tmp2.bin'), [more[0]!, join(dir, 'missing'), more[1]!]), { stdout: 'pipe' });
    const a = JSON.parse(bad.stdout.toString().trim());
    expect(a.ok).toBe(false);
    expect(a.code).toBe('join_failed');
    expect(a.error).toMatch(/^append part 1 \(\d+ KB free\)$/);
    expect(await Bun.file(join(dir, 'tmp2.bin')).exists()).toBe(false);
    expect(await Bun.file(more[1]!).exists()).toBe(false);
    expect(readFileSync(join(dir, 'out.bin'), 'utf8').length).toBe(4000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
