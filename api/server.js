/*
 * Steadfast Path A API + production static host.
 *
 * Serves only allowlisted frontend files. Database credentials and session
 * secrets are read from the environment and never shipped to the browser.
 *
 * Bind: 0.0.0.0:$PORT
 */

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  SESSION_COOKIE,
  SESSION_MAX_AGE,
  hashPassword,
  randomInviteCode,
  readSession,
  signSession,
  verifyPassword,
} from './crypto.js';
import {
  clearCookieHeader,
  cookieHeader,
  parseCookies,
  readJson,
  sendJson,
  sendText,
  wantsSecureCookie,
} from './http.js';
import {
  eventFromRow,
  followUpFromRow,
  goalFromRow,
  loadMemberships,
  loadWorkspace,
  normalizeVisibility,
  personFromRow,
  replaceActivityLinks,
  requireHouseholdForShare,
  resolveRemoteId,
  reviewFromRow,
} from './records.js';
import { isUuid } from './ids.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = Number(process.env.PORT) || 4173;
const HOST = process.env.HOST || '0.0.0.0';

const STATIC_FILES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/app.js': 'app.js',
  '/styles.css': 'styles.css',
  '/cloud-store.js': 'cloud-store.js',
};

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

export function createPool(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) throw new Error('DATABASE_URL is required');
  const needsSsl =
    /neon\.tech/i.test(connectionString) ||
    /sslmode=require/i.test(connectionString) ||
    process.env.PGSSLMODE === 'require';
  return new pg.Pool({
    connectionString,
    max: 5,
    ssl: needsSsl ? { rejectUnauthorized: true } : undefined,
  });
}

export async function applySchema(pool) {
  const sql = await readFile(resolve(ROOT, 'db/neon/0001_init_schema.sql'), 'utf8');
  await pool.query(sql);
}

function publicUser(row) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    timezone: row.timezone,
    locale: row.locale,
  };
}

async function getUserById(db, id) {
  const { rows } = await db.query(
    `select id, email, display_name, timezone, locale from users where id = $1`,
    [id]
  );
  return rows[0] || null;
}

async function requireUser(req, db, secret) {
  const cookies = parseCookies(req.headers.cookie);
  const bearer = String(req.headers.authorization || '');
  const token =
    cookies[SESSION_COOKIE] ||
    (bearer.toLowerCase().startsWith('bearer ') ? bearer.slice(7).trim() : '');
  const session = readSession(token, secret);
  if (!session) {
    const err = new Error('Sign in required');
    err.status = 401;
    throw err;
  }
  const user = await getUserById(db, session.sub);
  if (!user) {
    const err = new Error('Sign in required');
    err.status = 401;
    throw err;
  }
  return user;
}

function setSessionCookie(req, res, user, secret) {
  const token = signSession({ sub: user.id, email: user.email }, secret);
  return cookieHeader(SESSION_COOKIE, token, {
    maxAge: SESSION_MAX_AGE,
    secure: wantsSecureCookie(req),
  });
}

function normalizeEmail(email) {
  return String(email || '')
    .trim()
    .toLowerCase();
}

function assertPassword(password) {
  if (String(password || '').length < 8) {
    const err = new Error('Password must be at least 8 characters.');
    err.status = 400;
    throw err;
  }
}

async function householdIdsFor(db, userId) {
  const memberships = await loadMemberships(db, userId);
  return memberships.map((m) => m.householdId);
}

async function requireMembership(db, userId, householdId, roles) {
  const { rows } = await db.query(
    `select role from household_members where household_id = $1 and user_id = $2`,
    [householdId, userId]
  );
  if (!rows[0] || (roles && !roles.includes(rows[0].role))) {
    const err = new Error('Household not found');
    err.status = 404;
    throw err;
  }
  return rows[0].role;
}

async function serveStatic(req, res, urlPath) {
  const fileName = STATIC_FILES[urlPath];
  if (!fileName) {
    sendText(res, 404, 'Not found');
    return;
  }
  try {
    const body = await readFile(resolve(ROOT, fileName));
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[extname(fileName)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch {
    sendText(res, 404, 'Not found');
  }
}

async function upsertOwnedWorkspace(db, user, payload, { replaceOwned = true } = {}) {
  const householdIds = await householdIdsFor(db, user.id);
  const activeHouseholdId =
    payload.householdId && householdIds.includes(payload.householdId)
      ? payload.householdId
      : householdIds[0] || null;

  const people = Array.isArray(payload.people) ? payload.people : [];
  const goals = Array.isArray(payload.goals) ? payload.goals : [];
  const events = Array.isArray(payload.events) ? payload.events : [];
  const followUps = Array.isArray(payload.followUps) ? payload.followUps : [];
  const reviews = Array.isArray(payload.reviews) ? payload.reviews : [];

  const personMap = new Map();
  const goalMap = new Map();
  const eventMap = new Map();

  for (const person of people) {
    if (person.ownerId && person.ownerId !== user.id && isUuid(person.ownerId)) continue;
    const id = await resolveRemoteId(db, user.id, 'people', person.id);
    personMap.set(String(person.id), id);
    const visibility = normalizeVisibility(person.visibility);
    const householdId = requireHouseholdForShare(
      visibility,
      person.householdId && isUuid(person.householdId)
        ? person.householdId
        : activeHouseholdId,
      householdIds
    );
    await db.query(
      `insert into people (
         id, owner_id, household_id, visibility, name, type, detail, phone, email, note
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (id) do update set
         household_id = excluded.household_id,
         visibility = excluded.visibility,
         name = excluded.name,
         type = excluded.type,
         detail = excluded.detail,
         phone = excluded.phone,
         email = excluded.email,
         note = excluded.note
       where people.owner_id = $2`,
      [
        id,
        user.id,
        householdId,
        visibility,
        person.name || 'Unnamed',
        person.type || 'Friend',
        person.detail || '',
        person.phone || '',
        person.email || '',
        person.note || '',
      ]
    );
  }

  for (const goal of goals) {
    if (goal.ownerId && goal.ownerId !== user.id && isUuid(goal.ownerId)) continue;
    const id = await resolveRemoteId(db, user.id, 'goals', goal.id);
    goalMap.set(String(goal.id), id);
    const visibility = normalizeVisibility(goal.visibility);
    const householdId = requireHouseholdForShare(
      visibility,
      goal.householdId && isUuid(goal.householdId) ? goal.householdId : activeHouseholdId,
      householdIds
    );
    await db.query(
      `insert into goals (
         id, owner_id, household_id, visibility, title, reason, progress, target, period, color, status
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (id) do update set
         household_id = excluded.household_id,
         visibility = excluded.visibility,
         title = excluded.title,
         reason = excluded.reason,
         progress = excluded.progress,
         target = excluded.target,
         period = excluded.period,
         color = excluded.color,
         status = excluded.status
       where goals.owner_id = $2`,
      [
        id,
        user.id,
        householdId,
        visibility,
        goal.title || 'Untitled goal',
        goal.reason || '',
        Number(goal.progress) || 0,
        Math.max(1, Number(goal.target) || 1),
        goal.period || 'This week',
        goal.color || 'blue',
        goal.status || 'active',
      ]
    );
  }

  for (const event of events) {
    if (event.ownerId && event.ownerId !== user.id && isUuid(event.ownerId)) continue;
    const id = await resolveRemoteId(db, user.id, 'events', event.id);
    eventMap.set(String(event.id), id);
    const visibility = normalizeVisibility(event.visibility);
    const householdId = requireHouseholdForShare(
      visibility,
      event.householdId && isUuid(event.householdId)
        ? event.householdId
        : activeHouseholdId,
      householdIds
    );
    await db.query(
      `insert into activities (
         id, owner_id, household_id, visibility, title, description, location,
         activity_date, start_time, end_time, all_day, category, color, status,
         recurrence, follow_up
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       on conflict (id) do update set
         household_id = excluded.household_id,
         visibility = excluded.visibility,
         title = excluded.title,
         description = excluded.description,
         location = excluded.location,
         activity_date = excluded.activity_date,
         start_time = excluded.start_time,
         end_time = excluded.end_time,
         all_day = excluded.all_day,
         category = excluded.category,
         color = excluded.color,
         status = excluded.status,
         recurrence = excluded.recurrence,
         follow_up = excluded.follow_up
       where activities.owner_id = $2`,
      [
        id,
        user.id,
        householdId,
        visibility,
        event.title || 'Untitled',
        event.description || '',
        event.location || '',
        event.date,
        event.allDay ? null : event.startTime || null,
        event.allDay ? null : event.endTime || null,
        !!event.allDay,
        event.category || 'Personal',
        event.color || 'blue',
        event.status || 'planned',
        event.recurrence || 'none',
        event.followUp || '',
      ]
    );
    const personIds = (event.personIds || [])
      .map((pid) => personMap.get(String(pid)) || (isUuid(pid) ? pid : null))
      .filter(Boolean);
    const goalIds = (event.goalIds || [])
      .map((gid) => goalMap.get(String(gid)) || (isUuid(gid) ? gid : null))
      .filter(Boolean);
    await replaceActivityLinks(db, id, personIds, goalIds);
  }

  for (const followUp of followUps) {
    if (followUp.ownerId && followUp.ownerId !== user.id && isUuid(followUp.ownerId)) {
      continue;
    }
    const id = await resolveRemoteId(db, user.id, 'follow_ups', followUp.id);
    const visibility = normalizeVisibility(followUp.visibility);
    const householdId = requireHouseholdForShare(
      visibility,
      followUp.householdId && isUuid(followUp.householdId)
        ? followUp.householdId
        : activeHouseholdId,
      householdIds
    );
    const personId =
      personMap.get(String(followUp.personId || '')) ||
      (isUuid(followUp.personId) ? followUp.personId : null);
    const activityId =
      eventMap.get(String(followUp.eventId || '')) ||
      (isUuid(followUp.eventId) ? followUp.eventId : null);
    const goalId =
      goalMap.get(String(followUp.goalId || '')) ||
      (isUuid(followUp.goalId) ? followUp.goalId : null);
    await db.query(
      `insert into follow_ups (
         id, owner_id, household_id, visibility, description, due_date, priority, status,
         person_id, activity_id, goal_id
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (id) do update set
         household_id = excluded.household_id,
         visibility = excluded.visibility,
         description = excluded.description,
         due_date = excluded.due_date,
         priority = excluded.priority,
         status = excluded.status,
         person_id = excluded.person_id,
         activity_id = excluded.activity_id,
         goal_id = excluded.goal_id
       where follow_ups.owner_id = $2`,
      [
        id,
        user.id,
        householdId,
        visibility,
        followUp.description || '',
        followUp.dueDate,
        followUp.priority || 'normal',
        followUp.status || 'open',
        personId,
        activityId,
        goalId,
      ]
    );
  }

  for (const review of reviews) {
    if (review.ownerId && review.ownerId !== user.id && isUuid(review.ownerId)) continue;
    const id = await resolveRemoteId(db, user.id, 'reviews', review.id);
    await db.query(
      `insert into reviews (
         id, owner_id, household_id, visibility, week_start, carry, saved_at
       ) values ($1,$2,$3,'private',$4,$5, coalesce($6::timestamptz, now()))
       on conflict (owner_id, week_start) do update set
         carry = excluded.carry,
         saved_at = excluded.saved_at
       where reviews.owner_id = $2`,
      [
        id,
        user.id,
        activeHouseholdId,
        review.weekStart,
        review.carry || '',
        review.savedAt || null,
      ]
    );
  }

  if (!replaceOwned) return;

  const ownedPeople = [...personMap.values()];
  const ownedGoals = [...goalMap.values()];
  const ownedEvents = [...eventMap.values()];
  await db.query(
    `delete from people where owner_id = $1 and not (id = any($2::uuid[]))`,
    [user.id, ownedPeople]
  );
  await db.query(
    `delete from goals where owner_id = $1 and not (id = any($2::uuid[]))`,
    [user.id, ownedGoals]
  );
  await db.query(
    `delete from activities where owner_id = $1 and not (id = any($2::uuid[]))`,
    [user.id, ownedEvents]
  );
  const ownedFollowUps = [];
  for (const followUp of followUps) {
    if (followUp.ownerId && followUp.ownerId !== user.id && isUuid(followUp.ownerId)) {
      continue;
    }
    ownedFollowUps.push(await resolveRemoteId(db, user.id, 'follow_ups', followUp.id));
  }
  await db.query(
    `delete from follow_ups where owner_id = $1 and not (id = any($2::uuid[]))`,
    [user.id, ownedFollowUps]
  );
}

async function importLocalWorkspace(db, user, payload) {
  await upsertOwnedWorkspace(db, user, {
    ...payload,
    people: (payload.people || []).map((p) => ({ ...p, visibility: 'private' })),
    goals: (payload.goals || []).map((g) => ({ ...g, visibility: 'private' })),
    events: (payload.events || []).map((e) => ({ ...e, visibility: 'private' })),
    followUps: (payload.followUps || []).map((f) => ({ ...f, visibility: 'private' })),
    reviews: (payload.reviews || []).map((r) => ({ ...r, visibility: 'private' })),
  }, { replaceOwned: false });
}

async function handleApi(req, res, db, secret, url) {
  const method = req.method || 'GET';
  const path = url.pathname;

  if (method === 'GET' && (path === '/api/health' || path === '/health')) {
    await db.query('select 1');
    sendJson(res, 200, { ok: true, service: 'steadfast-api' });
    return;
  }

  if (method === 'POST' && path === '/api/auth/signup') {
    const body = await readJson(req);
    const email = normalizeEmail(body.email);
    const displayName = String(body.displayName || body.display_name || '').trim() || 'Steadfast user';
    if (!email || !email.includes('@')) {
      sendJson(res, 400, { error: 'A valid email is required.' });
      return;
    }
    assertPassword(body.password);
    const passwordHash = await hashPassword(body.password);
    try {
      const { rows } = await db.query(
        `insert into users (email, password_hash, display_name)
         values ($1, $2, $3)
         returning id, email, display_name, timezone, locale`,
        [email, passwordHash, displayName]
      );
      const user = rows[0];
      sendJson(
        res,
        201,
        { user: publicUser(user), memberships: [] },
        { 'Set-Cookie': setSessionCookie(req, res, user, secret) }
      );
    } catch (err) {
      if (err && err.code === '23505') {
        sendJson(res, 409, { error: 'An account with that email already exists.' });
        return;
      }
      throw err;
    }
    return;
  }

  if (method === 'POST' && path === '/api/auth/signin') {
    const body = await readJson(req);
    const email = normalizeEmail(body.email);
    const { rows } = await db.query(`select * from users where email = $1`, [email]);
    const user = rows[0];
    const ok = user && (await verifyPassword(body.password || '', user.password_hash));
    if (!ok) {
      sendJson(res, 401, { error: 'Email or password is incorrect.' });
      return;
    }
    const memberships = await loadMemberships(db, user.id);
    sendJson(
      res,
      200,
      { user: publicUser(user), memberships },
      { 'Set-Cookie': setSessionCookie(req, res, user, secret) }
    );
    return;
  }

  if (method === 'POST' && path === '/api/auth/signout') {
    sendJson(
      res,
      200,
      { ok: true },
      {
        'Set-Cookie': clearCookieHeader(SESSION_COOKIE, {
          secure: wantsSecureCookie(req),
        }),
      }
    );
    return;
  }

  const user = await requireUser(req, db, secret);

  if (method === 'GET' && path === '/api/me') {
    const memberships = await loadMemberships(db, user.id);
    sendJson(res, 200, { user: publicUser(user), memberships });
    return;
  }

  if (method === 'GET' && path === '/api/workspace') {
    sendJson(res, 200, await loadWorkspace(db, user.id));
    return;
  }

  if (method === 'PUT' && path === '/api/workspace') {
    const body = await readJson(req);
    const client = await db.connect();
    try {
      await client.query('begin');
      await upsertOwnedWorkspace(client, user, body.data || body);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    sendJson(res, 200, await loadWorkspace(db, user.id));
    return;
  }

  if (method === 'POST' && path === '/api/import/local') {
    const body = await readJson(req);
    const client = await db.connect();
    try {
      await client.query('begin');
      await importLocalWorkspace(client, user, body.data || body);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    sendJson(res, 200, await loadWorkspace(db, user.id));
    return;
  }

  if (method === 'POST' && path === '/api/households') {
    const body = await readJson(req);
    const name = String(body.name || '').trim() || 'My household';
    const client = await db.connect();
    try {
      await client.query('begin');
      const created = await client.query(
        `insert into households (name, created_by) values ($1, $2) returning *`,
        [name, user.id]
      );
      await client.query(
        `insert into household_members (household_id, user_id, role)
         values ($1, $2, 'owner')`,
        [created.rows[0].id, user.id]
      );
      await client.query('commit');
      sendJson(res, 201, {
        household: {
          id: created.rows[0].id,
          name: created.rows[0].name,
          role: 'owner',
        },
      });
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    return;
  }

  const inviteCreate = path.match(/^\/api\/households\/([^/]+)\/invites$/);
  if (method === 'POST' && inviteCreate) {
    const householdId = inviteCreate[1];
    await requireMembership(db, user.id, householdId, ['owner', 'admin']);
    const code = randomInviteCode();
    const { rows } = await db.query(
      `insert into household_invites (code, household_id, created_by, expires_at)
       values ($1, $2, $3, now() + interval '7 days')
       returning code, household_id, expires_at`,
      [code, householdId, user.id]
    );
    sendJson(res, 201, {
      invite: {
        code: rows[0].code,
        householdId: rows[0].household_id,
        expiresAt: rows[0].expires_at,
      },
    });
    return;
  }

  if (method === 'POST' && path === '/api/invites/accept') {
    const body = await readJson(req);
    const code = String(body.code || '')
      .trim()
      .toUpperCase();
    if (!code) {
      sendJson(res, 400, { error: 'Invite code is required.' });
      return;
    }
    const client = await db.connect();
    try {
      await client.query('begin');
      const found = await client.query(
        `select * from household_invites where code = $1 for update`,
        [code]
      );
      const invite = found.rows[0];
      if (!invite) {
        await client.query('rollback');
        sendJson(res, 404, { error: 'Invite code was not found.' });
        return;
      }
      if (invite.used_at) {
        await client.query('rollback');
        sendJson(res, 409, { error: 'Invite code has already been used.' });
        return;
      }
      if (new Date(invite.expires_at).getTime() <= Date.now()) {
        await client.query('rollback');
        sendJson(res, 410, { error: 'Invite code has expired.' });
        return;
      }
      await client.query(
        `insert into household_members (household_id, user_id, role)
         values ($1, $2, $3)
         on conflict (household_id, user_id) do nothing`,
        [invite.household_id, user.id, invite.role]
      );
      await client.query(
        `update household_invites
            set used_at = now(), used_by = $2
          where id = $1`,
        [invite.id, user.id]
      );
      await client.query('commit');
      sendJson(res, 200, {
        householdId: invite.household_id,
        memberships: await loadMemberships(db, user.id),
      });
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    return;
  }

  const collection = path.match(
    /^\/api\/(people|goals|activities|follow-ups|reviews)(?:\/([^/]+))?$/
  );
  if (collection) {
    await handleCollection(req, res, db, user, collection[1], collection[2] || null);
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}

async function handleCollection(req, res, db, user, name, id) {
  const method = req.method || 'GET';
  const householdIds = await householdIdsFor(db, user.id);
  const table = {
    people: 'people',
    goals: 'goals',
    activities: 'activities',
    'follow-ups': 'follow_ups',
    reviews: 'reviews',
  }[name];

  if (method === 'GET' && !id) {
    const workspace = await loadWorkspace(db, user.id);
    const key = name === 'activities' ? 'events' : name === 'follow-ups' ? 'followUps' : name;
    sendJson(res, 200, { items: workspace.data[key] });
    return;
  }

  if (method === 'GET' && id) {
    if (!isUuid(id)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const { rows } = await db.query(`select * from ${table} where id = $1`, [id]);
    const row = rows[0];
    if (!row || (row.owner_id !== user.id && !(row.visibility === 'household' && householdIds.includes(row.household_id)))) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    sendJson(res, 200, { item: serializeRow(name, row) });
    return;
  }

  if (method === 'POST' && !id) {
    const body = await readJson(req);
    const item = await writeCollectionItem(db, user, name, body, householdIds, null);
    sendJson(res, 201, { item });
    return;
  }

  if ((method === 'PATCH' || method === 'PUT') && id) {
    if (!isUuid(id)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const existing = await db.query(`select * from ${table} where id = $1`, [id]);
    if (!existing.rows[0] || existing.rows[0].owner_id !== user.id) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const body = await readJson(req);
    const item = await writeCollectionItem(db, user, name, { ...body, id }, householdIds, id);
    sendJson(res, 200, { item });
    return;
  }

  if (method === 'DELETE' && id) {
    if (!isUuid(id)) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const result = await db.query(
      `delete from ${table} where id = $1 and owner_id = $2 returning id`,
      [id, user.id]
    );
    if (!result.rows[0]) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 405, { error: 'Method not allowed' });
}

function serializeRow(name, row) {
  if (name === 'people') return personFromRow(row);
  if (name === 'goals') return goalFromRow(row);
  if (name === 'activities') return eventFromRow(row);
  if (name === 'follow-ups') return followUpFromRow(row);
  return reviewFromRow(row);
}

async function writeCollectionItem(db, user, name, body, householdIds, existingId) {
  const visibility = normalizeVisibility(body.visibility);
  const householdId = requireHouseholdForShare(
    visibility,
    body.householdId && isUuid(body.householdId) ? body.householdId : householdIds[0] || null,
    householdIds
  );

  if (name === 'people') {
    const id = existingId || (await resolveRemoteId(db, user.id, 'people', body.id));
    const { rows } = await db.query(
      `insert into people (id, owner_id, household_id, visibility, name, type, detail, phone, email, note)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (id) do update set
         household_id = excluded.household_id, visibility = excluded.visibility,
         name = excluded.name, type = excluded.type, detail = excluded.detail,
         phone = excluded.phone, email = excluded.email, note = excluded.note
       where people.owner_id = $2
       returning *`,
      [
        id,
        user.id,
        householdId,
        visibility,
        body.name || 'Unnamed',
        body.type || 'Friend',
        body.detail || '',
        body.phone || '',
        body.email || '',
        body.note || '',
      ]
    );
    return personFromRow(rows[0]);
  }

  if (name === 'goals') {
    const id = existingId || (await resolveRemoteId(db, user.id, 'goals', body.id));
    const { rows } = await db.query(
      `insert into goals (id, owner_id, household_id, visibility, title, reason, progress, target, period, color, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (id) do update set
         household_id = excluded.household_id, visibility = excluded.visibility,
         title = excluded.title, reason = excluded.reason, progress = excluded.progress,
         target = excluded.target, period = excluded.period, color = excluded.color, status = excluded.status
       where goals.owner_id = $2
       returning *`,
      [
        id,
        user.id,
        householdId,
        visibility,
        body.title || 'Untitled goal',
        body.reason || '',
        Number(body.progress) || 0,
        Math.max(1, Number(body.target) || 1),
        body.period || 'This week',
        body.color || 'blue',
        body.status || 'active',
      ]
    );
    return goalFromRow(rows[0]);
  }

  if (name === 'activities') {
    const id = existingId || (await resolveRemoteId(db, user.id, 'events', body.id));
    const { rows } = await db.query(
      `insert into activities (
         id, owner_id, household_id, visibility, title, description, location,
         activity_date, start_time, end_time, all_day, category, color, status, recurrence, follow_up
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       on conflict (id) do update set
         household_id = excluded.household_id, visibility = excluded.visibility,
         title = excluded.title, description = excluded.description, location = excluded.location,
         activity_date = excluded.activity_date, start_time = excluded.start_time, end_time = excluded.end_time,
         all_day = excluded.all_day, category = excluded.category, color = excluded.color,
         status = excluded.status, recurrence = excluded.recurrence, follow_up = excluded.follow_up
       where activities.owner_id = $2
       returning *`,
      [
        id,
        user.id,
        householdId,
        visibility,
        body.title || 'Untitled',
        body.description || '',
        body.location || '',
        body.date,
        body.allDay ? null : body.startTime || null,
        body.allDay ? null : body.endTime || null,
        !!body.allDay,
        body.category || 'Personal',
        body.color || 'blue',
        body.status || 'planned',
        body.recurrence || 'none',
        body.followUp || '',
      ]
    );
    const personIds = [];
    for (const pid of body.personIds || []) {
      personIds.push(await resolveRemoteId(db, user.id, 'people', pid));
    }
    const goalIds = [];
    for (const gid of body.goalIds || []) {
      goalIds.push(await resolveRemoteId(db, user.id, 'goals', gid));
    }
    await replaceActivityLinks(db, id, personIds, goalIds);
    return eventFromRow(rows[0], personIds, goalIds);
  }

  if (name === 'follow-ups') {
    const id = existingId || (await resolveRemoteId(db, user.id, 'follow_ups', body.id));
    const personId = body.personId
      ? await resolveRemoteId(db, user.id, 'people', body.personId)
      : null;
    const activityId = body.eventId
      ? await resolveRemoteId(db, user.id, 'events', body.eventId)
      : null;
    const goalId = body.goalId
      ? await resolveRemoteId(db, user.id, 'goals', body.goalId)
      : null;
    const { rows } = await db.query(
      `insert into follow_ups (
         id, owner_id, household_id, visibility, description, due_date, priority, status,
         person_id, activity_id, goal_id
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (id) do update set
         household_id = excluded.household_id, visibility = excluded.visibility,
         description = excluded.description, due_date = excluded.due_date,
         priority = excluded.priority, status = excluded.status,
         person_id = excluded.person_id, activity_id = excluded.activity_id, goal_id = excluded.goal_id
       where follow_ups.owner_id = $2
       returning *`,
      [
        id,
        user.id,
        householdId,
        visibility,
        body.description || '',
        body.dueDate,
        body.priority || 'normal',
        body.status || 'open',
        personId,
        activityId,
        goalId,
      ]
    );
    return followUpFromRow(rows[0]);
  }

  const id = existingId || (await resolveRemoteId(db, user.id, 'reviews', body.id));
  const { rows } = await db.query(
    `insert into reviews (id, owner_id, household_id, visibility, week_start, carry, saved_at)
     values ($1,$2,$3,'private',$4,$5, coalesce($6::timestamptz, now()))
     on conflict (owner_id, week_start) do update set
       carry = excluded.carry, saved_at = excluded.saved_at
     where reviews.owner_id = $2
     returning *`,
    [id, user.id, householdId, body.weekStart, body.carry || '', body.savedAt || null]
  );
  return reviewFromRow(rows[0]);
}

export function createServer({ pool, sessionSecret }) {
  if (!sessionSecret) throw new Error('SESSION_SECRET is required');
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, pool, sessionSecret, url);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method not allowed');
        return;
      }
      await serveStatic(req, res, url.pathname);
    } catch (err) {
      const status = err && err.status ? err.status : 500;
      if (status >= 500) console.error(err);
      sendJson(res, status, { error: err.message || 'Server error' });
    }
  });
}

export async function startServer() {
  const pool = createPool(requireEnv('DATABASE_URL'));
  const sessionSecret = requireEnv('SESSION_SECRET');
  if (process.env.STEADFAST_SKIP_MIGRATE !== '1') {
    await applySchema(pool);
  }
  const server = createServer({ pool, sessionSecret });
  await new Promise((resolveListen) => {
    server.listen(PORT, HOST, resolveListen);
  });
  console.log(`Steadfast API listening on http://${HOST}:${PORT}/`);
  return { server, pool };
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isDirectRun) {
  startServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
