// The served /install.sh replaces $INSTALL_DIR/infra. A control plane that
// infra/compose set up in the same directory keeps its secrets in there, and the
// documented backups put database dumps beside them: the installer stops before it
// touches either.

/** The exit status the installer stops with when a control plane's files are in its way. */
export const CONTROL_PLANE_FILES_EXIT = 6;

/**
 * The bash block, after INSTALL_DIR is set and before anything is changed. It goes by
 * the files a person's install makes, none of which the repository has: a host whose
 * directory is a checkout, or was synced from one, installs again as before.
 */
export const controlPlaneFilesBlock = `PT_CP_FILES="\$(find "\$INSTALL_DIR/infra/compose/" -maxdepth 1 \\( -name .env -o -name '.env.*' -o -name '*.env' -o -name '*.backup' -o -name '*.dump' -o -name 'docker-compose.override.y*ml' \\) 2>/dev/null | sort || true)"
if [ -n "\$PT_CP_FILES" ]; then
  cat >&2 <<PT_CP_FILES_EOF
[install] STOPPED, nothing was changed: a Platinum control plane is installed in \$INSTALL_DIR.
[install] A sandbox host needs that directory for its own files, and installing it would delete these:
\$(printf '%s\\n' "\$PT_CP_FILES" | sed 's/^/[install]   /')
[install] Move the control plane, then run the same install command again. Its database and settings are kept:
  cd \$INSTALL_DIR/infra/compose && sudo docker compose down
  cd / && sudo mv -T \$INSTALL_DIR \$INSTALL_DIR-control-plane
  cd \$INSTALL_DIR-control-plane/infra/compose && sudo docker compose up -d
PT_CP_FILES_EOF
  exit ${CONTROL_PLANE_FILES_EXIT}
fi`;
