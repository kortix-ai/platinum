#!/bin/bash
# Dev only: the giga operator joins the giga eval org as a plain member and works in it.
set -eo pipefail
set -a; . /etc/platinum.env; set +a
psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
INSERT INTO bauth_member (id, organization_id, user_id, role)
  SELECT 'mem_giga_eval_dev_operator', 'org_01KRKAWTMAQWXCZ9YPVC0APQWN', 'user_giga_eval_dev_operator', 'member'
  WHERE NOT EXISTS (SELECT 1 FROM bauth_member WHERE organization_id = 'org_01KRKAWTMAQWXCZ9YPVC0APQWN'
                                                AND user_id = 'user_giga_eval_dev_operator');
UPDATE bauth_session SET active_organization_id = 'org_01KRKAWTMAQWXCZ9YPVC0APQWN', updated_at = now()
 WHERE user_id = 'user_giga_eval_dev_operator';
COMMIT;
SQL
psql "$DATABASE_URL" -X -q -A -F' | ' -c "SELECT m.organization_id, m.role, s.active_organization_id FROM bauth_member m JOIN bauth_session s ON s.user_id = m.user_id WHERE m.user_id = 'user_giga_eval_dev_operator'"
