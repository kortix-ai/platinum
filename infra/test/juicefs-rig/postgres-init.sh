#!/bin/sh
set -eu

# This runs only during fresh PostgreSQL volume initialization. Password input
# travels on stdin rather than process argv; psql is not run with echo/query
# logging, so generated credentials are absent from container logs.
psql --username "$POSTGRES_USER" --dbname postgres --set ON_ERROR_STOP=1 <<SQL
CREATE ROLE ${JFS_DB_USER} LOGIN PASSWORD '${JFS_DB_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE DATABASE juicefs_dev OWNER ${JFS_DB_USER};
REVOKE ALL ON DATABASE juicefs_dev FROM PUBLIC;
CREATE ROLE ${CP_DB_USER} LOGIN PASSWORD '${CP_DB_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE DATABASE platinum_rig OWNER ${CP_DB_USER};
REVOKE ALL ON DATABASE platinum_rig FROM PUBLIC;
SQL

psql --username "$POSTGRES_USER" --dbname juicefs_dev --set ON_ERROR_STOP=1 <<SQL
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO ${JFS_DB_USER};
SQL

psql --username "$POSTGRES_USER" --dbname platinum_rig --set ON_ERROR_STOP=1 <<SQL
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO ${CP_DB_USER};
SQL
