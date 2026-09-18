// Source-level guards for infra/scripts/juicefs-meta-backup.sh — same technique
// as installCacheNodeSh.guards.test.ts, and for a comparable reason: the script
// runs as root on a compute host with the JuiceFS object credentials and the
// metadata password file in its environment, and nothing in the TypeScript test
// suite would otherwise notice if a future edit put one of them somewhere
// world-readable.
//
// The specific regression these pin down actually happened while this file was
// being written. The first draft signed SigV4 with
// `openssl dgst -mac HMAC -macopt "key:AWS4$PT_JUICEFS_S3_SECRET_KEY"`, which
// places the object-storage secret in argv — readable by any user on the box
// through /proc/<pid>/cmdline for the duration of every upload. The signing was
// moved into python3, which reads the secret from its own root-only
// environment. `assertions below` exist so it cannot drift back.
//
// Run: `bun test src/juicefsMetaBackupSh.guards.test.ts`
import { test, expect, describe } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..', '..', '..');
const SCRIPT_PATH = join(REPO, 'infra', 'scripts', 'juicefs-meta-backup.sh');
const SRC = readFileSync(SCRIPT_PATH, 'utf8');

/** Shell source with `#` comment lines removed, so prose cannot satisfy a guard. */
const CODE = SRC.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const codeLines = CODE.split('\n');

/** Every non-comment line that names `variable`. */
const linesNaming = (variable: string) => codeLines.filter((l) => l.includes(variable));

describe('the object-storage secret never becomes an argument', () => {
  test('PT_JUICEFS_S3_SECRET_KEY appears only as a presence check and a python os.environ read', () => {
    const lines = linesNaming('PT_JUICEFS_S3_SECRET_KEY');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const presenceCheck = /^\s*:\s*"\$\{PT_JUICEFS_S3_SECRET_KEY:\?\}"\s*$/.test(line);
      const environRead = /os\.environ\[["']PT_JUICEFS_S3_SECRET_KEY["']\]/.test(line);
      expect(presenceCheck || environRead,
        `the secret is used in an unexpected shape, check it cannot reach argv: ${line.trim()}`).toBe(true);
    }
  });

  test('no keyed hashing tool is invoked at all — the openssl -macopt leak cannot return', () => {
    // `openssl dgst -macopt key:...` and `openssl dgst -hmac ...` both take the
    // key as an argument. There is no safe spelling, so the whole tool is
    // banned from this script rather than pattern-matched.
    expect(CODE).not.toContain('openssl');
    expect(CODE).not.toMatch(/-macopt|-hmac\b/);
  });

  test('curl is only ever run with its configuration on stdin', () => {
    const curlLines = codeLines.filter((l) => /(^|[\s|(])curl\b/.test(l));
    expect(curlLines.length).toBeGreaterThan(0);
    for (const line of curlLines) {
      expect(line.trim(), `curl must read its config from stdin: ${line.trim()}`).toMatch(/curl -K -\s*$/);
    }
  });

  test('the python signer is a single-quoted literal, so no shell value can be interpolated into argv', () => {
    const at = CODE.indexOf("python3 -c '");
    expect(at).toBeGreaterThan(-1);
    const end = CODE.indexOf("\n' | curl -K -", at);
    expect(end).toBeGreaterThan(at);
    const program = CODE.slice(at, end);
    // A single-quoted shell string cannot expand anything; assert the absence
    // of any expansion syntax anyway so a future rewrite to double quotes is
    // caught by this test and not by an incident.
    expect(program).not.toContain('${');
    expect(program).not.toMatch(/\$[A-Za-z_]/);
  });

  test('no credential is ever placed in an object key, a log line, or the dump filename', () => {
    // The published key is built from non-secret parts only.
    expect(CODE).toMatch(/object_base="\$\{backup_prefix\}\/\$\{PT_JUICEFS_FILESYSTEM_NAME\}\/\$\{stamp\}-\$\{host_tag\}"/);
    for (const secretish of ['PT_JUICEFS_S3_ACCESS_KEY', 'PT_JUICEFS_S3_SECRET_KEY', 'META_PASSWORD']) {
      expect(CODE).not.toMatch(new RegExp(`(object_base|dump_key|sidecar_key|say)[^\\n]*${secretish}`));
    }
  });

  test('anything JuiceFS prints is routed through the root-only redactor', () => {
    expect(CODE).toContain('juicefs-safe-log.sh');
    // And the redactor failing must not be allowed to look like success.
    expect(CODE).toContain('refusing to publish this dump');
  });
});

describe('it is read-only against the live filesystem', () => {
  test('the only juicefs subcommand is dump', () => {
    const subcommands = [...CODE.matchAll(/juicefs_bin"?\s+([a-z-]+)/g)].map((m) => m[1]);
    expect(subcommands.length).toBeGreaterThan(0);
    expect([...new Set(subcommands)]).toEqual(['dump']);
  });

  test('format, load, config, gc and fsck never appear as a juicefs invocation', () => {
    // `juicefs format` on an existing filesystem is the one command that can
    // destroy this filesystem's identity; `load` writes metadata; `gc --delete`
    // removes objects. None belongs in a backup job.
    for (const forbidden of ['format', 'load', 'config', 'gc', 'fsck', 'destroy']) {
      expect(CODE).not.toMatch(new RegExp(`juicefs_bin"?\\s+${forbidden}\\b`));
    }
  });

  test('--keep-secret-key is never passed, so the dump itself carries no credential', () => {
    expect(CODE).not.toContain('--keep-secret-key');
  });
});

describe('it cannot write the backup into the data it is backing up', () => {
  test('the backup prefix and the object-data prefix are refused if either contains the other', () => {
    expect(CODE).toContain('must not sit inside the object-data prefix');
    expect(CODE).toContain('must not sit inside the metadata backup prefix');
  });

  test('the CAS/template bucket is refused by name and by env', () => {
    expect(CODE).toContain('platinum-local-storage');
    expect(CODE).toContain('PT_S3_BUCKET');
    expect(CODE).toContain('PT_VOLUME_S3_BUCKET');
  });

  test('retention keeps a count floor, so a filesystem whose backups stopped keeps its last dump', () => {
    expect(CODE).toContain('PT_JUICEFS_META_BACKUP_RETENTION_MIN');
    expect(CODE).toMatch(/-gt "\$PT_JUICEFS_META_BACKUP_RETENTION_MIN"/);
  });
});

describe('a published dump has been proven readable', () => {
  test('the artifact is integrity-tested and shape-checked before anything is uploaded', () => {
    expect(CODE).toContain('gzip -t "$dump_file"');
    expect(CODE).toContain('Setting');
  });

  test('the stored object is read back and re-hashed', () => {
    expect(CODE).toContain('stored_sha=');
    expect(CODE).toContain('does not match the checksum that was uploaded');
  });

  test('a SHA-256 sidecar is published beside every dump', () => {
    expect(CODE).toContain('sidecar_key');
    expect(CODE).toContain('.sha256');
  });
});

describe('the unit, timer and installer hooks exist and agree', () => {
  const unit = (name: string) => readFileSync(join(REPO, 'infra', 'systemd', name), 'utf8');

  test('the service runs this script and is hardened like its siblings', () => {
    const service = unit('platinum-juicefs-meta-backup.service');
    expect(service).toContain('ExecStart=/opt/platinum/infra/scripts/juicefs-meta-backup.sh');
    expect(service).toContain('EnvironmentFile=-/etc/platinum/juicefs.env');
    expect(service).toContain('User=root');
    expect(service).toMatch(/^ProtectSystem=strict$/m);
    expect(service).toMatch(/^NoNewPrivileges=yes$/m);
    // The OnFailure target must exist or the reference silently no-ops.
    expect(service).toContain('OnFailure=platinum-juicefs-meta-backup-alert.service');
    expect(existsSync(join(REPO, 'infra', 'systemd', 'platinum-juicefs-meta-backup-alert.service'))).toBe(true);
  });

  test('the alert unit calls the helper at the path compute hosts actually have', () => {
    // /usr/local/libexec/platinum-onfailure-alert is the CACHE NODE layout.
    // A compute host has the script under /opt/platinum, which is what the
    // host-agent and edge-proxy alert units use.
    const alert = unit('platinum-juicefs-meta-backup-alert.service');
    expect(alert).toContain('/opt/platinum/infra/scripts/onfailure-alert.sh platinum-juicefs-meta-backup');
    expect(alert).not.toContain('/usr/local/libexec/');
  });

  test('the timer interval leaves headroom under the configured staleness ceiling', () => {
    const timer = unit('platinum-juicefs-meta-backup.timer');
    expect(timer).toContain('OnUnitActiveSec=6h');
    // Persistent so a host that was off through an interval takes its dump on
    // boot rather than waiting out the next full period.
    expect(timer).toContain('Persistent=true');
  });

  test('both install paths ship the script, the units and the root ownership', () => {
    const fresh = readFileSync(join(REPO, 'infra', 'scripts', 'host-install.sh'), 'utf8');
    const roll = readFileSync(join(REPO, 'infra', 'deploy-hosts.sh'), 'utf8');
    const owner = readFileSync(join(REPO, 'infra', 'scripts', 'own-root-juicefs-scripts.sh'), 'utf8');
    for (const source of [fresh, roll]) {
      expect(source).toContain('platinum-juicefs-meta-backup.service');
      expect(source).toContain('platinum-juicefs-meta-backup.timer');
      expect(source).toContain('platinum-juicefs-meta-backup-alert.service');
    }
    expect(fresh).toContain('infra/scripts/juicefs-meta-backup.sh');
    // The unit ExecStarts the script as root out of the synced tree; rsync
    // reproduces the deploy user's ownership, so it must be in the shared
    // root-ownership list or the roll leaves a user-writable root command.
    expect(owner).toContain('juicefs-meta-backup.sh');
  });

  test('a disable roll stops the backup timer before the credentials are retracted', () => {
    const roll = readFileSync(join(REPO, 'infra', 'deploy-hosts.sh'), 'utf8');
    const stopAt = roll.indexOf('systemctl stop platinum-juicefs-meta-backup.timer');
    const retractAt = roll.indexOf('apply-host-juicefs-env.sh \\"$juicefs_retraction\\"');
    expect(stopAt).toBeGreaterThan(-1);
    if (retractAt > -1) expect(stopAt).toBeLessThan(retractAt);
  });
});
