// The /install.sh stage that authorizes an operator's deploy key on a new host.
//
// PT_HOST_DEPLOY_PUBKEY is the PUBLIC half of the key the operator's host-roll
// automation SSHes in with (as `ubuntu`). Set, a one-command host is rollable the
// moment it registers. Unset, the stage is empty: a host never trusts a key its
// operator did not configure.
//
// The value is interpolated into a root shell script, so only a single OpenSSH
// public key line is accepted; anything else is refused and no stage is emitted.

const PUBKEY_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com) ([A-Za-z0-9+/]+={0,3})(?: ([A-Za-z0-9._@:+-]{1,64}))?$/;

export function parseHostDeployKey(raw: string | undefined): { key: string; marker: string } | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  const m = PUBKEY_RE.exec(v);
  if (!m) return null;
  return { key: v, marker: `${m[1]} ${m[2]}` };
}

export function hostDeployKeyStage(raw: string | undefined): string {
  if (!(raw ?? '').trim()) return '';
  const k = parseHostDeployKey(raw);
  if (!k) {
    console.warn('[install] PT_HOST_DEPLOY_PUBKEY is not a single OpenSSH public key line; new hosts will not authorize a deploy key');
    return '';
  }
  return `# Authorize the operator's deploy key (PT_HOST_DEPLOY_PUBKEY, public half only)
# so this host is rollable by the operator's host-roll automation the moment it
# registers. Idempotent; skipped if there's no ubuntu user (the account the roll
# SSHes in as).
if id -u ubuntu >/dev/null 2>&1; then
  install -d -m 0700 -o ubuntu -g ubuntu /home/ubuntu/.ssh
  touch /home/ubuntu/.ssh/authorized_keys
  grep -qF '${k.marker}' /home/ubuntu/.ssh/authorized_keys \\
    || echo '${k.key}' >> /home/ubuntu/.ssh/authorized_keys
  chown ubuntu:ubuntu /home/ubuntu/.ssh/authorized_keys
  chmod 0600 /home/ubuntu/.ssh/authorized_keys
fi

`;
}
