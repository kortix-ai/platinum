#!/bin/sh
# Idempotent only within the fixed disposable rig. This covers a retained
# JuiceFS metadata volume created before the app-rig database was introduced.
# It never touches a control-plane database outside this container.
set -eu

: "${CP_DB_USER:?}"
: "${CP_DB_PASSWORD:?}"

if ! psql --username "$POSTGRES_USER" --dbname postgres --tuples-only --no-align \
  -c "SELECT 1 FROM pg_roles WHERE rolname = '$CP_DB_USER'" | grep -qx 1; then
  # start.sh generates a hex password and a fixed role name. Keep it in this
  # container environment rather than a host command argument or log.
  psql --username "$POSTGRES_USER" --dbname postgres --set ON_ERROR_STOP=1 \
    -c "CREATE ROLE $CP_DB_USER LOGIN PASSWORD '$CP_DB_PASSWORD' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
fi

if ! psql --username "$POSTGRES_USER" --dbname postgres --tuples-only --no-align \
  -c "SELECT 1 FROM pg_database WHERE datname = 'platinum_rig'" | grep -qx 1; then
  psql --username "$POSTGRES_USER" --dbname postgres --set ON_ERROR_STOP=1 \
    -c "CREATE DATABASE platinum_rig OWNER $CP_DB_USER"
fi

psql --username "$POSTGRES_USER" --dbname postgres --set ON_ERROR_STOP=1 <<SQL
REVOKE ALL ON DATABASE platinum_rig FROM PUBLIC;
SQL
psql --username "$POSTGRES_USER" --dbname platinum_rig --set ON_ERROR_STOP=1 <<SQL
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO ${CP_DB_USER};
SQL
