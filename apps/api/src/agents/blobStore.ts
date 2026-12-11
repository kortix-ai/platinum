// Where the control plane keeps a session's blobs once its journal sent them:
// the deployment's object storage (PT_S3_*), under
// <prefix>/agent-blobs/<org>/<session>/<sha256>; with no bucket configured
// (development, tests), a local directory. Content-addressed and written once.

import { mkdirSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeClient, s3Cfg } from '../s3';

export interface AgentBlobStore {
  put(key: string, bytes: Uint8Array, mimeType: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  remove(key: string): Promise<void>;
}

export function agentBlobKey(orgId: string, sessionId: string, blob: string): string {
  const hex = blob.replace(/^sha256:/, '');
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`not a blob id: ${blob}`);
  const prefix = s3Cfg()?.prefix;
  return `${prefix ? `${prefix}/` : ''}agent-blobs/${orgId}/${sessionId}/${hex}`;
}

class S3Blobs implements AgentBlobStore {
  private readonly client = makeClient(s3Cfg()!);
  async put(key: string, bytes: Uint8Array, mimeType: string) { await this.client.write(key, bytes, { type: mimeType }); }
  async get(key: string) {
    const f = this.client.file(key);
    if (!(await f.exists())) return null;
    return new Uint8Array(await f.arrayBuffer());
  }
  async remove(key: string) { await this.client.delete(key); }
}

class DirBlobs implements AgentBlobStore {
  constructor(private readonly dir: string) {}
  private path(key: string) { return join(this.dir, key.replace(/\//g, '__')); }
  async put(key: string, bytes: Uint8Array) {
    mkdirSync(this.dir, { recursive: true });
    await writeFile(this.path(key), bytes);
  }
  async get(key: string) {
    try { return new Uint8Array(await readFile(this.path(key))); } catch { return null; }
  }
  async remove(key: string) { await rm(this.path(key), { force: true }); }
}

let store: AgentBlobStore | null = null;

export function agentBlobStore(): AgentBlobStore {
  return (store ??= s3Cfg() ? new S3Blobs() : new DirBlobs(process.env.PT_AGENTS_BLOB_DIR ?? join(process.cwd(), '.agents-blobs')));
}

/** Tests point the store at a directory of their own. */
export function setAgentBlobStoreForTests(s: AgentBlobStore | null) { store = s; }
