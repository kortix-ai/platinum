// The inline image spec on POST /v1/sandboxes holds entrypoint and ready_cmd to
// the template routes' 16 KiB bound (templateSpecSteps.ts templateCmd).
import { test, expect } from 'bun:test';
import { templateCmd } from './templateSpecSteps';

test('templateCmd admits 16384 characters and refuses 16385', () => {
  expect(templateCmd.safeParse('x'.repeat(16384)).success).toBe(true);
  expect(templateCmd.safeParse('x'.repeat(16385)).success).toBe(false);
});

test('sandboxes.ts ImageSpecZ uses templateCmd for entrypoint and ready_cmd', async () => {
  const src = await Bun.file(new URL('./sandboxes.ts', import.meta.url)).text();
  const spec = src.slice(src.indexOf('const ImageSpecZ = z.object({'), src.indexOf('});', src.indexOf('const ImageSpecZ = z.object({')));
  expect(spec).toMatch(/entrypoint:\s+templateCmd\.optional\(\)/);
  expect(spec).toMatch(/ready_cmd:\s+templateCmd\.optional\(\)/);
});
