import postgres from 'postgres';

class ResetRefusal extends Error {}

type ResetEnvironment = {
  TEST_DATABASE_TEMPLATE_URL?: string;
  TEST_SLOT_DATABASE_URL?: string;
  DATABASE_URL?: string;
};

// Pure guard: no connection is opened until both explicit URLs pass every check.
export function testDatabaseResetPlan(env: ResetEnvironment) {
  if (!env.TEST_DATABASE_TEMPLATE_URL || !env.DATABASE_URL) {
    throw new ResetRefusal('TEST_DATABASE_TEMPLATE_URL and DATABASE_URL are both required.');
  }
  let template: URL;
  let target: URL;
  try {
    template = new URL(env.TEST_DATABASE_TEMPLATE_URL);
    target = new URL(env.DATABASE_URL);
    for (const url of [template, target]) {
      if (!['postgres:', 'postgresql:'].includes(url.protocol)
        || !url.hostname || !url.username || url.hash
        || /[%/,]/.test(url.hostname)) throw new Error();
      decodeURIComponent(url.username);
      decodeURIComponent(url.password);
      // Startup parameters such as database/user can override the guarded path
      // or identity. Only these non-routing URL options are supported.
      for (const key of url.searchParams.keys()) {
        if (!['sslmode', 'connect_timeout', 'application_name'].includes(key)) throw new Error();
      }
    }
  } catch {
    throw new ResetRefusal('Explicit PostgreSQL host/user URLs with supported connection options are required.');
  }
  const templateDatabase = template.pathname.slice(1);
  const slotDatabase = target.pathname.slice(1);
  if (templateDatabase.length > 60
    || !/^platinum_test(?:_[a-z0-9]+)*$/.test(templateDatabase)
    || /_w[0-9]+$/.test(templateDatabase)) {
    throw new ResetRefusal('Template must be a bounded platinum_test namespace, not a worker database.');
  }
  if (![1, 2, 3, 4].some((slot) => slotDatabase === `${templateDatabase}_w${slot}`)) {
    throw new ResetRefusal('Target must be exactly the template database plus _w1 through _w4.');
  }
  if (env.TEST_SLOT_DATABASE_URL !== undefined) {
    // A fixed target or a token in a query/user field can alias several leases
    // onto one database. Only the database path may vary with the slot.
    let pattern: URL;
    try {
      pattern = new URL(env.TEST_SLOT_DATABASE_URL);
    } catch {
      throw new ResetRefusal('Slot URL must use the template database plus _w{slot}.');
    }
    if (pattern.pathname !== `/${templateDatabase}_w%7Bslot%7D`) {
      throw new ResetRefusal('Slot URL must use the template database plus _w{slot}.');
    }
    pattern.pathname = target.pathname;
    if (pattern.href !== target.href) {
      throw new ResetRefusal('Only the slot database path may vary between worker leases.');
    }
  }
  template.pathname = '/postgres';
  target.pathname = '/postgres';
  if (template.href !== target.href) {
    throw new ResetRefusal('Template and target must have identical cluster, authentication and connection options.');
  }
  return { adminUrl: template, templateDatabase, slotDatabase };
}

export async function resetTestDatabase(env: ResetEnvironment = process.env): Promise<void> {
  const { adminUrl, templateDatabase, slotDatabase } = testDatabaseResetPlan(env);
  // Never connect to the database being dropped. Explicit options also avoid
  // libpq-style PGHOST/PGUSER/PGPASSWORD environment fallbacks.
  const sql = postgres(adminUrl.href, {
    host: adminUrl.hostname,
    port: Number(adminUrl.port || 5432),
    username: decodeURIComponent(adminUrl.username),
    password: () => decodeURIComponent(adminUrl.password),
    database: 'postgres',
    max: 1,
    prepare: false,
    onnotice: () => {},
  });
  try {
    const databases = await sql<{ datname: string; owned: boolean }[]>`
      SELECT datname, pg_get_userbyid(datdba) = current_user AS owned
      FROM pg_database WHERE datname IN (${templateDatabase}, ${slotDatabase})`;
    if (!databases.some((db) => db.datname === templateDatabase && db.owned)
      || databases.some((db) => !db.owned)) {
      throw new ResetRefusal('Template must exist and both databases must belong to the connected role.');
    }
    await sql`DROP DATABASE IF EXISTS ${sql(slotDatabase)} WITH (FORCE)`;
    await sql`CREATE DATABASE ${sql(slotDatabase)} WITH TEMPLATE ${sql(templateDatabase)}`;
  } finally {
    await sql.end();
  }
}

if (import.meta.main) {
  try {
    await resetTestDatabase();
  } catch (error) {
    // Connection/Postgres errors may contain credentials or server-provided
    // detail. Emit only our fixed guard messages or the bounded SQLSTATE.
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    const reason = error instanceof ResetRefusal ? error.message
      : `Database reset failed${typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code) ? ` (SQLSTATE ${code})` : ''}.`;
    console.error(`[test-database-reset] ${reason}`);
    process.exitCode = 1;
  }
}
