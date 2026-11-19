#!/bin/bash
# Dev only: a dedicated platform-admin identity for giga-eval, with one 90-day session.
# The token is written to /root/.giga-op.tmp (600) and never printed.
set -eo pipefail
umask 077
set -a; . /etc/platinum.env; set +a
TOK=$(openssl rand -hex 32)
OPUSER=user_giga_eval_dev_operator
SID="sess_giga_eval_dev_operator_$(date -u +%Y%m%d)"
psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 <<SQL
BEGIN;
INSERT INTO bauth_user (id, email, email_verified, name, role)
  VALUES ('$OPUSER', 'giga-eval-dev-operator@dev.invalid', true, 'giga-eval-dev-operator', 'admin')
  ON CONFLICT (id) DO UPDATE SET role = 'admin', banned = false, updated_at = now();
DELETE FROM bauth_session WHERE user_id = '$OPUSER';
INSERT INTO bauth_session (id, user_id, token, expires_at, user_agent)
  VALUES ('$SID', '$OPUSER', '$TOK', now() + interval '90 days', 'giga-eval-dev-operator');
COMMIT;
SQL
printf %s "$TOK" > /root/.giga-op.tmp
psql "$DATABASE_URL" -X -q -A -F' | ' -c "SELECT u.id, u.role, s.id AS session, s.expires_at::timestamp(0) FROM bauth_user u JOIN bauth_session s ON s.user_id = u.id WHERE u.id = '$OPUSER'"
