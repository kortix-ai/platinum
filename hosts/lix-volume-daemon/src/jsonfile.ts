import { open, mkdir, rename, readFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Writes JSON durably: temp file -> fsync(file) -> rename -> fsync(dir).
 * A crash therefore leaves either the old file or the new one, never a partial.
 */
export async function writeJsonDurable(path: string, value: unknown): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  const handle = await open(tmp, "w");
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, path);
  const dirHandle = await open(dir, "r");
  try {
    await dirHandle.sync();
  } catch {
    // Directory fsync is not supported on every platform/filesystem; the rename
    // itself is atomic, so this only weakens ordering, never correctness of content.
  } finally {
    await dirHandle.close();
  }
}

export async function readJsonIfExists<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
