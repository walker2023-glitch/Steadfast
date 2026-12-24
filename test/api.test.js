import test from 'node:test';
import assert from 'node:assert/strict';
import { signup, withServer } from './helpers.js';

test('auth: signup hashes the password, sign-in works, sign-out clears the session', async () => {
  await withServer(async (api) => {
    const created = await signup(api, 'alex@example.com', 'password123', 'Alex');
    assert.equal(created.status, 201);
    assert.equal(created.json.user.email, 'alex@example.com');

    const stored = await api.pool.query(
      `select password_hash from users where email = 'alex@example.com'`
    );
    assert.equal(stored.rows[0].password_hash.startsWith('scrypt$'), true);
    assert.equal(stored.rows[0].password_hash.includes('password123'), false);

    const me = await api.request('/api/me');
    assert.equal(me.status, 200);
    assert.equal(me.json.user.displayName, 'Alex');

    const signedOut = await api.request('/api/auth/signout', {
      method: 'POST',
      body: {},
    });
    assert.equal(signedOut.status, 200);
    api.cookie = '';
    const after = await api.request('/api/me');
    assert.equal(after.status, 401);

    const bad = await api.request('/api/auth/signin', {
      method: 'POST',
      body: { email: 'alex@example.com', password: 'wrong-password' },
    });
    assert.equal(bad.status, 401);

    const good = await api.request('/api/auth/signin', {
      method: 'POST',
      body: { email: 'alex@example.com', password: 'password123' },
    });
    assert.equal(good.status, 200);
    const meAgain = await api.request('/api/me');
    assert.equal(meAgain.status, 200);
  });
});

test('household isolation: private rows stay inside one household', async () => {
  await withServer(async (api) => {
    const alex = await signup(api, 'alex@example.com');
    const alexCookie = alex.cookie;
    const householdA = await api.request('/api/households', {
      method: 'POST',
      body: { name: 'House A' },
      cookie: alexCookie,
    });
    assert.equal(householdA.status, 201);

    const privatePerson = await api.request('/api/people', {
      method: 'POST',
      cookie: alexCookie,
      body: {
        name: 'Private contact',
        visibility: 'private',
        householdId: householdA.json.household.id,
      },
    });
    assert.equal(privatePerson.status, 201);

    const shared = await api.request('/api/activities', {
      method: 'POST',
      cookie: alexCookie,
      body: {
        title: 'Rent due',
        date: '2026-12-23',
        allDay: true,
        visibility: 'household',
        householdId: householdA.json.household.id,
      },
    });
    assert.equal(shared.status, 201);

    const blair = await signup(api, 'blair@example.com');
    const blairCookie = blair.cookie;
    await api.request('/api/households', {
      method: 'POST',
      body: { name: 'House B' },
      cookie: blairCookie,
    });

    const blairPeople = await api.request('/api/people', { cookie: blairCookie });
    assert.equal(blairPeople.status, 200);
    assert.equal(
      blairPeople.json.items.some((p) => p.id === privatePerson.json.item.id),
      false
    );

    const stolen = await api.request(`/api/people/${privatePerson.json.item.id}`, {
      cookie: blairCookie,
    });
    assert.equal(stolen.status, 404);

    const blairEvents = await api.request('/api/activities', { cookie: blairCookie });
    assert.equal(
      blairEvents.json.items.some((e) => e.id === shared.json.item.id),
      false
    );
  });
});

test('invite codes: join shares household-visible rows and rejects reuse', async () => {
  await withServer(async (api) => {
    const alex = await signup(api, 'alex@example.com');
    const alexCookie = alex.cookie;
    const household = await api.request('/api/households', {
      method: 'POST',
      body: { name: 'Apartment' },
      cookie: alexCookie,
    });
    const householdId = household.json.household.id;

    await api.request('/api/people', {
      method: 'POST',
      cookie: alexCookie,
      body: { name: 'Secret', visibility: 'private', householdId },
    });
    const shared = await api.request('/api/activities', {
      method: 'POST',
      cookie: alexCookie,
      body: {
        title: 'Shared dinner',
        date: '2026-12-24',
        allDay: true,
        visibility: 'household',
        householdId,
      },
    });

    const invite = await api.request(`/api/households/${householdId}/invites`, {
      method: 'POST',
      body: {},
      cookie: alexCookie,
    });
    assert.equal(invite.status, 201);
    const code = invite.json.invite.code;

    const blair = await signup(api, 'blair@example.com');
    const blairCookie = blair.cookie;
    const joined = await api.request('/api/invites/accept', {
      method: 'POST',
      cookie: blairCookie,
      body: { code },
    });
    assert.equal(joined.status, 200);

    const blairWorkspace = await api.request('/api/workspace', { cookie: blairCookie });
    assert.equal(
      blairWorkspace.json.data.events.some((e) => e.id === shared.json.item.id),
      true
    );
    assert.equal(
      blairWorkspace.json.data.people.some((p) => p.name === 'Secret'),
      false
    );

    const reuse = await api.request('/api/invites/accept', {
      method: 'POST',
      cookie: blairCookie,
      body: { code },
    });
    assert.equal(reuse.status, 409);
  });
});

test('import maps evt-<uuid> ids and is idempotent', async () => {
  await withServer(async (api) => {
    await signup(api, 'alex@example.com');
    await api.request('/api/households', {
      method: 'POST',
      body: { name: 'Apartment' },
    });

    const eventUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const personUuid = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const payload = {
      people: [
        {
          id: `per-${personUuid}`,
          name: 'Imported person',
          ownerId: 'local-user',
          householdId: 'local-household',
          visibility: 'private',
        },
      ],
      goals: [],
      events: [
        {
          id: `evt-${eventUuid}`,
          title: 'Imported plan',
          date: '2026-12-23',
          allDay: true,
          personIds: [`per-${personUuid}`],
          goalIds: [],
          ownerId: 'local-user',
          householdId: 'local-household',
          visibility: 'household',
        },
      ],
      followUps: [
        {
          id: 'fu-seed-1',
          description: 'Imported follow-up',
          dueDate: '2026-12-24',
          personId: `per-${personUuid}`,
          eventId: `evt-${eventUuid}`,
          ownerId: 'local-user',
        },
      ],
      reviews: [],
    };

    const first = await api.request('/api/import/local', {
      method: 'POST',
      body: payload,
    });
    assert.equal(first.status, 200);
    assert.equal(first.json.data.events.length, 1);
    assert.equal(first.json.data.events[0].id, eventUuid);
    assert.equal(first.json.data.people[0].id, personUuid);
    assert.equal(first.json.data.events[0].visibility, 'private');
    assert.deepEqual(first.json.data.events[0].personIds, [personUuid]);
    assert.equal(first.json.data.followUps[0].eventId, eventUuid);

    const second = await api.request('/api/import/local', {
      method: 'POST',
      body: payload,
    });
    assert.equal(second.status, 200);
    assert.equal(second.json.data.events.length, 1);
    assert.equal(second.json.data.people.length, 1);
    assert.equal(second.json.data.followUps.length, 1);

    const mapped = await api.pool.query(
      `select local_id, remote_id from local_id_map where collection = 'events'`
    );
    assert.equal(mapped.rows[0].local_id, `evt-${eventUuid}`);
    assert.equal(mapped.rows[0].remote_id, eventUuid);
  });
});

test('two roommates can share a household-visible activity through workspace sync', async () => {
  await withServer(async (api) => {
    const alex = await signup(api, 'alex@example.com');
    const alexCookie = alex.cookie;
    const household = await api.request('/api/households', {
      method: 'POST',
      body: { name: 'Apartment' },
      cookie: alexCookie,
    });
    const householdId = household.json.household.id;
    const invite = await api.request(`/api/households/${householdId}/invites`, {
      method: 'POST',
      body: {},
      cookie: alexCookie,
    });

    const saved = await api.request('/api/workspace', {
      method: 'PUT',
      cookie: alexCookie,
      body: {
        householdId,
        data: {
          people: [
            {
              id: 'per-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
              name: 'Private contact',
              visibility: 'private',
              householdId,
            },
          ],
          goals: [],
          events: [
            {
              id: 'evt-bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
              title: 'Shared dinner',
              date: '2026-12-24',
              allDay: true,
              visibility: 'household',
              householdId,
              personIds: [],
              goalIds: [],
            },
          ],
          followUps: [],
          reviews: [],
        },
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.data.events[0].title, 'Shared dinner');

    const blair = await signup(api, 'blair@example.com');
    const blairCookie = blair.cookie;
    const joined = await api.request('/api/invites/accept', {
      method: 'POST',
      cookie: blairCookie,
      body: { code: invite.json.invite.code },
    });
    assert.equal(joined.status, 200);

    const blairWorkspace = await api.request('/api/workspace', { cookie: blairCookie });
    assert.equal(
      blairWorkspace.json.data.events.some((e) => e.title === 'Shared dinner'),
      true
    );
    assert.equal(
      blairWorkspace.json.data.people.some((p) => p.name === 'Private contact'),
      false
    );
  });
});

test('solo signed-in users can save private data without joining a household', async () => {
  await withServer(async (api) => {
    const created = await signup(api, 'solo@example.com', 'password123', 'Solo');
    assert.equal(created.status, 201);
    assert.deepEqual(created.json.memberships, []);

    const me = await api.request('/api/me');
    assert.equal(me.status, 200);
    assert.deepEqual(me.json.memberships, []);

    const saved = await api.request('/api/workspace', {
      method: 'PUT',
      body: {
        householdId: null,
        data: {
          people: [
            {
              id: 'per-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
              name: 'Solo contact',
              visibility: 'private',
            },
          ],
          goals: [],
          events: [
            {
              id: 'evt-bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
              title: 'Solo study block',
              date: '2026-12-24',
              allDay: true,
              visibility: 'private',
              personIds: [],
              goalIds: [],
            },
          ],
          followUps: [],
          reviews: [],
        },
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.memberships.length, 0);
    assert.equal(saved.json.data.events[0].title, 'Solo study block');
    assert.equal(saved.json.data.events[0].visibility, 'private');
    assert.equal(saved.json.data.events[0].householdId, null);
    assert.equal(saved.json.data.people[0].name, 'Solo contact');

    const shared = await api.request('/api/activities', {
      method: 'POST',
      body: {
        title: 'Should fail',
        date: '2026-12-24',
        allDay: true,
        visibility: 'household',
      },
    });
    assert.equal(shared.status, 400);

    const reloaded = await api.request('/api/workspace');
    assert.equal(reloaded.json.data.events.length, 1);
    assert.equal(reloaded.json.data.people.length, 1);
  });
});

test('optional household create and join still share household-visible items', async () => {
  await withServer(async (api) => {
    const alex = await signup(api, 'alex.settings@example.com');
    const alexCookie = alex.cookie;
    await api.request('/api/workspace', {
      method: 'PUT',
      cookie: alexCookie,
      body: {
        data: {
          people: [],
          goals: [],
          events: [
            {
              id: 'evt-cccccccc-dddd-4eee-8fff-000000000000',
              title: 'Private before household',
              date: '2026-12-24',
              allDay: true,
              visibility: 'private',
              personIds: [],
              goalIds: [],
            },
          ],
          followUps: [],
          reviews: [],
        },
      },
    });

    const household = await api.request('/api/households', {
      method: 'POST',
      body: { name: 'Settings Apt' },
      cookie: alexCookie,
    });
    assert.equal(household.status, 201);
    const householdId = household.json.household.id;

    const shared = await api.request('/api/activities', {
      method: 'POST',
      cookie: alexCookie,
      body: {
        title: 'Shared after settings',
        date: '2026-12-25',
        allDay: true,
        visibility: 'household',
        householdId,
      },
    });
    assert.equal(shared.status, 201);

    const invite = await api.request(`/api/households/${householdId}/invites`, {
      method: 'POST',
      body: {},
      cookie: alexCookie,
    });
    assert.equal(invite.status, 201);

    const blair = await signup(api, 'blair.settings@example.com');
    const blairCookie = blair.cookie;
    const beforeJoin = await api.request('/api/workspace', { cookie: blairCookie });
    assert.equal(beforeJoin.json.memberships.length, 0);
    assert.equal(beforeJoin.json.data.events.length, 0);

    const joined = await api.request('/api/invites/accept', {
      method: 'POST',
      cookie: blairCookie,
      body: { code: invite.json.invite.code },
    });
    assert.equal(joined.status, 200);
    assert.equal(joined.json.memberships[0].householdId, householdId);

    const blairWorkspace = await api.request('/api/workspace', { cookie: blairCookie });
    assert.equal(
      blairWorkspace.json.data.events.some((e) => e.title === 'Shared after settings'),
      true
    );
    assert.equal(
      blairWorkspace.json.data.events.some((e) => e.title === 'Private before household'),
      false
    );
  });
});

test('production static host does not serve repo files', async () => {
  await withServer(async (api) => {
    const schema = await fetch(`${api.base}/db/neon/0001_init_schema.sql`);
    assert.equal(schema.status, 404);
    const env = await fetch(`${api.base}/.env`);
    assert.equal(env.status, 404);
    const app = await fetch(`${api.base}/app.js`);
    assert.equal(app.status, 200);
    const index = await fetch(`${api.base}/`);
    assert.equal(index.status, 200);
  });
});
