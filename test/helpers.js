import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { createPool, createServer } from '../api/server.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgresql:///steadfast_api_test?host=/var/run/postgresql';

export const TEST_SESSION_SECRET =
  process.env.SESSION_SECRET || 'steadfast-test-session-secret';

export async function ensureTestDatabase() {
  const admin = new pg.Client({
    connectionString:
      process.env.TEST_ADMIN_DATABASE_URL ||
      'postgresql:///postgres?host=/var/run/postgresql',
  });
  await admin.connect();
  const dbName = TEST_DATABASE_URL.includes(':///')
    ? TEST_DATABASE_URL.split(':///')[1].split('?')[0]
    : new URL(TEST_DATABASE_URL).pathname.replace(/^\//, '');
  const exists = await admin.query('select 1 from pg_database where datname = $1', [
    dbName,
  ]);
  if (!exists.rowCount) {
    await admin.query(`create database ${dbName}`);
  }
  await admin.end();

  const sql = await readFile(
    resolve(process.cwd(), 'db/neon/0001_init_schema.sql'),
    'utf8'
  );
  const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await client.connect();
  await client.query(sql);
  await client.end();
}

export async function resetTables(pool) {
  await pool.query(`
    truncate table
      local_id_map,
      activity_goals,
      activity_people,
      reviews,
      follow_ups,
      activities,
      goals,
      people,
      household_invites,
      household_members,
      households,
      users
    restart identity cascade
  `);
}

export async function withServer(fn) {
  await ensureTestDatabase();
  const pool = createPool(TEST_DATABASE_URL);
  await resetTables(pool);
  const server = createServer({ pool, sessionSecret: TEST_SESSION_SECRET });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const api = {
    base,
    pool,
    cookie: '',
    async request(path, { method = 'GET', body, cookie } = {}) {
      const headers = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const useCookie = cookie !== undefined ? cookie : api.cookie;
      if (useCookie) headers.Cookie = useCookie;
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.getSetCookie?.() || [];
      if (setCookie.length) {
        api.cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
      }
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text };
      }
      return { status: res.status, json, headers: res.headers, cookie: api.cookie };
    },
  };

  try {
    await fn(api);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
    await pool.end();
  }
}

export async function signup(api, email, password = 'password123', displayName = 'Tester') {
  api.cookie = '';
  return api.request('/api/auth/signup', {
    method: 'POST',
    body: { email, password, displayName },
  });
}
