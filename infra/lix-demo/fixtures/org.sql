-- Demo organization, owner user, membership and API key.
--
-- Everything here is inert: the only credential-shaped value is :key_hash,
-- which is the SHA-256 of a token seed.sh generates on the fly and writes to
-- .run/api-key (mode 0600). The token itself never appears in this repository.
--
-- psql -v org_id=… -v org_slug=… -v user_id=… -v user_email=… -v member_id=…
--      -v key_id=… -v key_prefix=… -v key_hash=… -f fixtures/org.sql
\set ON_ERROR_STOP on

-- The email is unique per seed run: bauth_user.email carries a UNIQUE
-- constraint, and a second run must not collide with the first run's owner.
INSERT INTO bauth_user (id, email, email_verified, name, role)
VALUES (:'user_id', :'user_email', true, 'Lix demo owner', 'user')
ON CONFLICT (id) DO NOTHING;

INSERT INTO bauth_organization (id, name, slug)
VALUES (:'org_id', 'Lix demo', :'org_slug')
ON CONFLICT (id) DO NOTHING;

INSERT INTO bauth_member (id, organization_id, user_id, role)
VALUES (:'member_id', :'org_id', :'user_id', 'owner')
ON CONFLICT (id) DO NOTHING;

-- Full-access key ('*'). This rig is localhost-only and every row it creates is
-- disposable; a narrower scope set would only hide which routes the demo uses.
INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
VALUES (:'key_id', :'org_id', :'user_id', :'key_prefix', :'key_hash', '["*"]'::jsonb, 'lix-demo')
ON CONFLICT (id) DO NOTHING;
