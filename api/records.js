// Row <-> Steadfast client record mapping, plus visibility-aware queries.

import { randomUUID } from 'node:crypto';
import { isUuid, mapLocalId } from './ids.js';

export function canSee(row, userId, householdIds) {
  if (!row) return false;
  if (row.owner_id === userId) return true;
  return (
    row.visibility === 'household' &&
    row.household_id &&
    householdIds.includes(row.household_id)
  );
}

export function normalizeVisibility(value) {
  return value === 'household' ? 'household' : 'private';
}

export function toIsoDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

export function toTime(value) {
  if (!value) return null;
  return String(value).slice(0, 5);
}

export function personFromRow(row) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    detail: row.detail,
    phone: row.phone,
    email: row.email,
    note: row.note,
    ownerId: row.owner_id,
    householdId: row.household_id,
    visibility: row.visibility,
    isSeed: false,
  };
}

export function goalFromRow(row) {
  return {
    id: row.id,
    title: row.title,
    reason: row.reason,
    progress: row.progress,
    target: row.target,
    period: row.period,
    color: row.color,
    status: row.status,
    ownerId: row.owner_id,
    householdId: row.household_id,
    visibility: row.visibility,
    isSeed: false,
  };
}

export function eventFromRow(row, personIds = [], goalIds = []) {
  return {
    id: row.id,
    title: row.title,
    date: toIsoDate(row.activity_date),
    startTime: row.all_day ? null : toTime(row.start_time),
    endTime: row.all_day ? null : toTime(row.end_time),
    allDay: !!row.all_day,
    category: row.category,
    color: row.color,
    description: row.description,
    location: row.location,
    personIds,
    goalIds,
    followUp: row.follow_up,
    status: row.status,
    recurrence: row.recurrence,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ownerId: row.owner_id,
    householdId: row.household_id,
    visibility: row.visibility,
    isSeed: false,
  };
}

export function followUpFromRow(row) {
  return {
    id: row.id,
    description: row.description,
    dueDate: toIsoDate(row.due_date),
    personId: row.person_id,
    eventId: row.activity_id,
    goalId: row.goal_id,
    priority: row.priority,
    status: row.status,
    ownerId: row.owner_id,
    householdId: row.household_id,
    visibility: row.visibility,
    isSeed: false,
  };
}

export function reviewFromRow(row) {
  return {
    id: row.id,
    weekStart: toIsoDate(row.week_start),
    carry: row.carry,
    savedAt: row.saved_at,
    ownerId: row.owner_id,
    householdId: row.household_id,
    visibility: row.visibility,
  };
}

const VISIBLE_SQL = `
  owner_id = $1
  OR (
    visibility = 'household'
    AND household_id IS NOT NULL
    AND household_id = ANY($2::uuid[])
  )
`;

export async function loadMemberships(db, userId) {
  const { rows } = await db.query(
    `select m.household_id, m.role, h.name
       from household_members m
       join households h on h.id = m.household_id
      where m.user_id = $1
      order by m.joined_at`,
    [userId]
  );
  return rows.map((r) => ({
    householdId: r.household_id,
    role: r.role,
    name: r.name,
  }));
}

export async function loadWorkspace(db, userId) {
  const memberships = await loadMemberships(db, userId);
  const householdIds = memberships.map((m) => m.householdId);
  const params = [userId, householdIds];

  const [people, goals, activities, followUps, reviews] = await Promise.all([
    db.query(`select * from people where ${VISIBLE_SQL} order by name`, params),
    db.query(`select * from goals where ${VISIBLE_SQL} order by title`, params),
    db.query(
      `select * from activities where ${VISIBLE_SQL} order by activity_date, start_time`,
      params
    ),
    db.query(`select * from follow_ups where ${VISIBLE_SQL} order by due_date`, params),
    db.query(`select * from reviews where ${VISIBLE_SQL} order by week_start`, params),
  ]);

  const activityIds = activities.rows.map((r) => r.id);
  let peopleLinks = [];
  let goalLinks = [];
  if (activityIds.length) {
    const linked = await Promise.all([
      db.query(
        `select activity_id, person_id from activity_people where activity_id = any($1::uuid[])`,
        [activityIds]
      ),
      db.query(
        `select activity_id, goal_id from activity_goals where activity_id = any($1::uuid[])`,
        [activityIds]
      ),
    ]);
    peopleLinks = linked[0].rows;
    goalLinks = linked[1].rows;
  }

  const personIdsByActivity = new Map();
  const goalIdsByActivity = new Map();
  for (const row of peopleLinks) {
    const list = personIdsByActivity.get(row.activity_id) || [];
    list.push(row.person_id);
    personIdsByActivity.set(row.activity_id, list);
  }
  for (const row of goalLinks) {
    const list = goalIdsByActivity.get(row.activity_id) || [];
    list.push(row.goal_id);
    goalIdsByActivity.set(row.activity_id, list);
  }

  return {
    memberships,
    data: {
      people: people.rows.map(personFromRow),
      goals: goals.rows.map(goalFromRow),
      events: activities.rows.map((row) =>
        eventFromRow(
          row,
          personIdsByActivity.get(row.id) || [],
          goalIdsByActivity.get(row.id) || []
        )
      ),
      followUps: followUps.rows.map(followUpFromRow),
      reviews: reviews.rows.map(reviewFromRow),
    },
  };
}

async function lookupMappedId(db, userId, collection, localId) {
  const { rows } = await db.query(
    `select remote_id from local_id_map
      where user_id = $1 and collection = $2 and local_id = $3`,
    [userId, collection, String(localId)]
  );
  return rows[0]?.remote_id || null;
}

export async function resolveRemoteId(db, userId, collection, localId) {
  const existing = localId ? await lookupMappedId(db, userId, collection, localId) : null;
  const mapped = mapLocalId(localId, existing);
  const remoteId = mapped || randomUUID();
  if (localId) {
    await db.query(
      `insert into local_id_map (user_id, collection, local_id, remote_id)
       values ($1, $2, $3, $4)
       on conflict (user_id, collection, local_id) do update
         set remote_id = excluded.remote_id`,
      [userId, collection, String(localId), remoteId]
    );
  }
  return remoteId;
}

export function requireHouseholdForShare(visibility, householdId, householdIds) {
  if (visibility !== 'household') {
    // Solo signed-in users keep private rows with a null household.
    // If a household id is present, it must be one the caller belongs to.
    if (!householdId) return null;
    return householdIds.includes(householdId) ? householdId : null;
  }
  if (!householdId || !householdIds.includes(householdId)) {
    const err = new Error('Shared items must belong to a household you are in.');
    err.status = 400;
    throw err;
  }
  return householdId;
}

export async function replaceActivityLinks(db, activityId, personIds, goalIds) {
  await db.query('delete from activity_people where activity_id = $1', [activityId]);
  await db.query('delete from activity_goals where activity_id = $1', [activityId]);
  for (const personId of personIds || []) {
    if (!isUuid(personId)) continue;
    await db.query(
      `insert into activity_people (activity_id, person_id)
       values ($1, $2) on conflict do nothing`,
      [activityId, personId]
    );
  }
  for (const goalId of goalIds || []) {
    if (!isUuid(goalId)) continue;
    await db.query(
      `insert into activity_goals (activity_id, goal_id)
       values ($1, $2) on conflict do nothing`,
      [activityId, goalId]
    );
  }
}
