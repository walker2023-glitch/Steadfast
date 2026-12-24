# Steadfast — Neon migration plan

_Planning and schema foundation. The running app still uses browser
`localStorage`. The existing Supabase copy under `supabase/` and
`src/lib/supabaseClient.js` stays untouched as a fallback._

**Related:** [`db/neon/README.md`](../db/neon/README.md) ·
[`db/neon/0001_init_schema.sql`](../db/neon/0001_init_schema.sql) ·
[`docs/SHARED_APP_ARCHITECTURE.md`](./SHARED_APP_ARCHITECTURE.md) ·
[`supabase/README.md`](../supabase/README.md)

---

## 0. Goal and constraints

Move Steadfast from single-browser `localStorage` to **Neon Postgres** so
roommates can share a household, while keeping:

1. The current local prototype working until a later wiring milestone.
2. The Supabase schema, RLS, and client scaffolding as an unused fallback copy.
3. A static frontend. The browser never receives `DATABASE_URL`.

This document is the engineering plan. Applying the SQL file does **not**
switch the app over.

Current source of truth in the client (`app.js`):

| `localStorage` key | In-memory collection |
| --- | --- |
| `steadfast-events-v3` | `events` |
| `steadfast-people-v3` | `people` |
| `steadfast-goals-v3` | `goals` |
| `steadfast-followups-v3` | `followUps` |
| `steadfast-reviews-v3` | `reviews` |
| `steadfast-prefs-v3` | `prefs` |

Legacy `-v2` / unversioned keys are still read on load and left in place.
Workspace export uses type `steadfast-workspace` and `Store.workspaceVersion = 3`.

Local identity defaults today:

```
ownerId: 'local-user'
householdId: 'local-household'
visibility: 'private'
```

New record IDs are `${prefix}-${uuid}` from `uid()`, for example
`evt-<uuid>`, `per-<uuid>`, `goal-<uuid>`, `fu-<uuid>`, `rev-<uuid>`. Seed rows
use stable non-UUID ids such as `evt-seed-1`.

---

## 1. Two clean Neon backend paths

Neon is the database in both paths. The browser talks to an authenticated API.
It does not open Postgres, and it does not use Neon Data API / PostgREST for
this new backend.

### Path A — small API + JWT/session + `DATABASE_URL`

```
Browser (static Steadfast)
    │  HTTPS + session cookie or Bearer JWT
    ▼
Node/Express or FastAPI
    │  pooled DATABASE_URL
    ▼
Neon Postgres (public.users holds email + password_hash)
```

- Host the API on Render, Vercel, or a Neon Function.
- Sign-up / sign-in live in the API. Passwords are hashed with Argon2id or
  bcrypt. The API issues an httpOnly session cookie (preferred for a same-site
  roommate beta) or a short-lived JWT.
- Every query binds `owner_id` / membership from the session, never from the
  client body.
- Schema: [`db/neon/0001_init_schema.sql`](../db/neon/0001_init_schema.sql).

### Path B — Neon Auth (Managed Better Auth) + thin API routes

```
Browser
    │  @neon/auth sign-in / session
    ▼
Neon Auth  ── users & sessions in neon_auth schema
    │
    ▼
Thin API routes (same household / activity CRUD)
    │  pooled DATABASE_URL
    ▼
Neon Postgres (app tables still in public.*)
```

- Neon Auth stores credentials and sessions in `neon_auth`. Password hashes
  cannot be copied from a custom `users.password_hash` later without a reset.
- App tables still need a `public.users` (or equivalent) row keyed by the Neon
  Auth user id so `owner_id` foreign keys stay ordinary Postgres.
- Thin routes are still required: household invites, visibility, import, and
  join-table writes should not run as unconstrained browser SQL.
- `@neon/auth` is documented for React / Next.js. Steadfast is currently a
  no-build vanilla JS page, so Path B also needs either a bundler or a carefully
  pinned ESM/CDN client.

### Comparison for roommate testing

| | Path A: small API + session | Path B: Neon Auth + thin API |
| --- | --- | --- |
| Fit with current vanilla `app.js` | High — `fetch` + cookie/JWT | Medium — auth SDK wants a modern JS setup |
| Who hashes passwords | Us (must use Argon2id/bcrypt) | Neon Auth |
| Extra Neon product | Postgres only | Postgres + Managed Better Auth |
| Household invites / visibility | Custom API either way | Custom API either way |
| Schema in this repo | Matches `users.password_hash` | `password_hash` stays null; map `neon_auth` ids |
| Moving parts for 2–4 roommates | One API + one database | Auth service + API + database + trusted domains |
| Later upgrade | Can migrate login to Neon Auth | Already on Neon Auth |

### Recommendation

**Use Path A for roommate testing.** It is the simpler path for this codebase:
static files, no bundler, a `Store` seam already in `app.js`, and a schema that
already includes `users`. One Node API with session auth and a pooled
`DATABASE_URL` is enough to create a household, share a calendar item, and
prove private rows stay private.

Path B is the better long-term identity once Steadfast has a bundler or moves
toward React/Next.js. Do not run both auth systems at once. Keep Path A
sessions until a deliberate Neon Auth cutover.

Render is a natural host for Path A (web service for the API, static site or
the same service for the frontend). Vercel works too if the API is a Node
server or serverless functions. In all cases bind to `0.0.0.0:$PORT`, keep
`DATABASE_URL` server-side, and use Neon’s **pooled** URL for request traffic.

---

## 2. Field mappings: `app.js` → Neon tables

Postgres columns are `snake_case`. The client keeps camelCase and maps at the
`CloudStore` boundary.

Identity placeholders `local-user` / `local-household` are **not** UUIDs. On
import they are replaced with the signed-in `users.id` and the chosen
`households.id`.

### 2.1 Events → `activities` + join tables

The UI still calls these events. The table name matches the Supabase copy:
`activities`.

| `app.js` event field | Neon column / table | Notes |
| --- | --- | --- |
| `id` (`evt-<uuid>`, `evt-seed-1`, …) | `activities.id` uuid | See §6 for the `evt-<uuid>` → UUID rule |
| `title` | `activities.title` | |
| `date` (`YYYY-MM-DD`) | `activities.activity_date` | Rename only; keep a date, not a timestamp |
| `startTime` (`HH:MM` or null) | `activities.start_time` | `time`; null when `allDay` |
| `endTime` | `activities.end_time` | Must be after `start_time` when both set |
| `allDay` | `activities.all_day` | |
| `category` | `activities.category` | |
| `color` | `activities.color` | |
| `description` | `activities.description` | |
| `location` | `activities.location` | |
| `personIds[]` | `activity_people (activity_id, person_id)` | Array becomes a join table |
| `goalIds[]` | `activity_goals (activity_id, goal_id)` | Array becomes a join table |
| `followUp` (string on the event) | `activities.follow_up` | Separate `follow_ups` rows still exist |
| `status` | `activities.status` | `planned` / `completed` / `skipped` |
| `recurrence` | `activities.recurrence` | `none` / `daily` / `weekly` / `monthly` |
| `createdAt` / `updatedAt` | `created_at` / `updated_at` | timestamptz |
| `ownerId` | `owner_id` | Session user UUID |
| `householdId` | `household_id` | Null allowed for purely personal rows |
| `visibility` | `visibility` | `private` / `household` |
| `isSeed` | _(not stored)_ | Seed rows import as ordinary private rows, or are skipped if the user never edited them |
| _(none)_ | `activities.timezone` | Default from `users.timezone`; local model has no timezone today |

### 2.2 People → `people`

| `app.js` | Neon |
| --- | --- |
| `id` (`per-…`) | `people.id` uuid |
| `name`, `type`, `detail`, `phone`, `email`, `note` | same names |
| `ownerId`, `householdId`, `visibility` | `owner_id`, `household_id`, `visibility` |
| `isSeed` | not stored |
| _(none)_ | `archived_at`, `created_at`, `updated_at` |

People default to `visibility = 'private'`. Contact notes stay private unless
the owner explicitly shares that person.

### 2.3 Goals → `goals`

| `app.js` | Neon |
| --- | --- |
| `id` (`goal-…`) | `goals.id` uuid |
| `title`, `reason`, `progress`, `target`, `period`, `color`, `status` | same names |
| `ownerId`, `householdId`, `visibility` | `owner_id`, `household_id`, `visibility` |
| `isSeed` | not stored |

Local goals currently use `status: 'active'`. The table also allows `paused`,
`completed`, and `archived` for later UI.

### 2.4 Follow-ups → `follow_ups`

| `app.js` | Neon |
| --- | --- |
| `id` (`fu-…`) | `follow_ups.id` uuid |
| `description`, `dueDate`, `priority`, `status` | `description`, `due_date`, `priority`, `status` |
| `personId` | `person_id` |
| `eventId` | `activity_id` | Rename: local `eventId` points at an event/`activities` row |
| `goalId` | `goal_id` |
| `ownerId`, `householdId`, `visibility` | `owner_id`, `household_id`, `visibility` |

### 2.5 Reviews → `reviews`

| `app.js` | Neon |
| --- | --- |
| `id` (`rev-…`) | `reviews.id` uuid |
| `weekStart` | `week_start` |
| `carry` | `carry` |
| `savedAt` | `saved_at` |
| `ownerId`, `householdId`, `visibility` | `owner_id`, `household_id`, `visibility` |

Unique `(owner_id, week_start)` matches the local “one review per week” replace
behavior.

### 2.6 Prefs → client / `users`

| `app.js` | Neon |
| --- | --- |
| `prefs.view` (`month` / `week` / `day`) | Stay in `localStorage` for the roommate beta |
| _(browser)_ | `users.timezone`, `users.locale`, `users.display_name` |

### 2.7 New tables with no localStorage equivalent

| Table | Purpose |
| --- | --- |
| `users` | Account: `id`, `email`, `password_hash`, `display_name`, timestamps |
| `households` | Roommate group |
| `household_members` | Membership + role |
| `household_invites` | `code`, `household_id`, `created_by`, `expires_at`, `used_at` |
| `local_id_map` | Idempotent import of `evt-<uuid>` and other local ids |

---

## 3. `Store` → async `CloudStore` refactor

`app.js` already routes persistence through `Store.read` / `Store.write` /
`loadCollection`. The UI still assumes **synchronous** in-memory arrays
(`events`, `people`, `goals`, `followUps`, `reviews`) and calls `persistAll()`
after mutations.

Do this in two steps so the calendar does not have to become async on day one.

### Step 1 — keep the in-memory cache, make persistence async

Introduce a provider interface:

```
loadWorkspace() -> Promise<Workspace>
saveWorkspace(workspace) -> Promise<void>
```

- `LocalStore` implements it with the current `localStorage` keys (wrap the
  existing sync calls in `Promise.resolve`).
- `CloudStore` implements it with `fetch('/api/...')` and credentials.
- Boot becomes `await store.loadWorkspace()` before the first `render()`.
- `persistAll()` becomes `queueSave()` that writes the local cache immediately
  (so reload still works offline) and flushes to the API.

The render path can keep reading the in-memory arrays. That is the smallest
change that lets roommate testing start.

### Step 2 — collection methods (after the beta works)

Move mutations to `store.events.create/update/remove` (and the same for people,
goals, follow-ups, reviews). The API then owns ID assignment for new rows.
Until then, the client may keep generating `evt-<uuid>` locally and the API
maps those ids on write.

### API surface for Path A (roommate beta)

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/auth/signup` | Create `users` row |
| `POST` | `/api/auth/signin` | Set session |
| `POST` | `/api/auth/signout` | Clear session |
| `GET` | `/api/me` | Current user + memberships |
| `GET` | `/api/workspace` | Visible activities, people, goals, follow-ups, reviews |
| `PUT` | `/api/workspace` | Upsert the caller’s owned rows (beta shortcut) |
| `POST` | `/api/households` | Create household + owner membership |
| `POST` | `/api/households/:id/invites` | Mint invite code |
| `POST` | `/api/invites/accept` | Join by code |
| `POST` | `/api/import/local` | First-sign-in import |

`GET /api/workspace` returns:

- every row the caller owns, plus
- household-visible rows for households the caller belongs to.

It never returns another member’s `visibility = 'private'` rows.

Authorization rule on every write: ignore client-supplied `ownerId`. Set
`owner_id` from the session. Reject `visibility = 'household'` unless
`household_id` is a household the caller belongs to.

---

## 4. Household create / join and invite codes

1. After first sign-in, if the user has no membership, show **Create household**
   or **Join with code**.
2. Create:
   - Insert `households (name, created_by = session user)`.
   - Insert `household_members (household_id, user_id, role = 'owner')`.
3. Invite (owner or admin only):
   - Generate a high-entropy `code` (for example 10–12 Crockford base32 chars).
   - Insert `household_invites` with `expires_at` (recommend 7 days) and
     `used_at = null`.
   - Show the code for out-of-band sharing (text / in person). No email
     delivery is required for the roommate beta.
4. Join:
   - Signed-in user submits the code.
   - API loads the invite `FOR UPDATE`, rejects missing / expired / already
     used codes.
   - Insert `household_members` with the invite’s `role` (default `member`).
   - Set `used_at = now()` and `used_by = session user`.
5. Accepting an invite grants **household-visible** rows only. It never grants
   another member’s private people, notes, or reviews.

A user may belong to more than one household later. For roommate testing, pick
one **active household** in the client and send that id on writes.

---

## 5. Private vs shared visibility

Local records already carry `visibility`, defaulting to `'private'`. The UI
does not yet expose a toggle. Add a per-item control on activities first
(shared rent, chores, roommate dinner), then goals and follow-ups.

| Data | Default | Roommate beta rule |
| --- | --- | --- |
| People / contact notes | Private | Share only with an explicit toggle |
| Activities | Private | Easy “Share with household” toggle |
| Goals | Private | Optional share |
| Follow-ups | Private | Optional share |
| Weekly reviews | Private | Keep private for the beta |

Database backstop (already in the schema):
`visibility = 'private' OR household_id IS NOT NULL`.

API read rule:

```
owner_id = session_user
OR (visibility = 'household' AND household_id IN caller_households)
```

Show a visible badge on shared items. Never auto-share imported local data.

---

## 6. First-sign-in local data import

Prompt; never import silently.

1. After sign-in, if any `steadfast-*-v3` (or legacy) key has user data, ask:
   “Import this browser’s Steadfast data into your account?”
2. Offer **Export JSON** first (already implemented as `exportWorkspace()`).
3. Normalize through the existing `normalizeEvent` / `normalizePerson` / …
   helpers.
4. Build an id map per collection:
   - If `id` is already a UUID, keep it.
   - If `id` matches `evt-<uuid>` / `per-<uuid>` / `goal-<uuid>` / `fu-<uuid>` /
     `rev-<uuid>` **and** the suffix is a valid UUID, use that UUID. Current
     `uid()` produces this shape whenever `crypto.randomUUID()` exists.
   - Otherwise (`evt-seed-1`, old random strings) mint a new UUID.
   - Write `(user_id, collection, local_id, remote_id)` into `local_id_map`.
     A retry looks up this table and skips inserts that already landed.
5. Rewrite relationships with the map:
   - `event.personIds[]` → `activity_people`
   - `event.goalIds[]` → `activity_goals`
   - `followUp.personId` / `eventId` / `goalId` → `person_id` / `activity_id` /
     `goal_id`
6. Force `owner_id = session user`. Set `household_id` to the active household
   when the user has one. Keep `visibility = 'private'` for every imported row.
7. Insert in one transaction, people and goals before activities and
   follow-ups, then join rows.
8. On success, set a local flag `steadfast-imported-v1` but **leave**
   `localStorage` data in place as a backup until the user deletes it.
9. Skip untouched seed-only workspaces, or import them as private starter data
   if the user wants the sample week in the cloud.

`local-user` and `local-household` are discarded during this mapping.

---

## 7. Safe static hosting (`server.js` is not production)

`server.js` is a dependency-free **dev** static server:

- `Cache-Control: no-store` on every response.
- `readFile` of any path under the repo root that exists.
- Listens on `PORT` (default 4173) with no TLS and no auth.
- `package.json` `"start": "node server.js"` would publish that same process.

Do **not** expose `server.js` as-is in production:

1. **It serves the whole workspace.** A request for `/db/neon/0001_init_schema.sql`,
   `/docs/…`, `/supabase/…`, or a mistakenly deployed `.env` / `config.local.js`
   returns the file. Production hosting must publish an allowlist (`index.html`,
   `app.js`, `styles.css`, and later a public config with **no** secrets).
2. **No HTTPS termination, auth, or security headers.** Roommate data and
   session cookies need TLS and `HttpOnly` / `Secure` / `SameSite` cookies.
3. **`DATABASE_URL` must never be readable as a static file.** Connection
   strings belong in the API host environment only.
4. **Dev caching headers are the wrong production default.** Fingerprint or
   version static assets (`?v=` already exists) and let the host cache them.
5. **The API is a different process.** Static hosting (Render Static Site,
   Vercel, Cloudflare Pages, nginx) serves the UI. The Path A API is a separate
   web service that binds `0.0.0.0:$PORT` and talks to Neon.

Local development can keep `npm run dev` → `server.js`. Roommate testing should
use a real static host plus the API, not a public `node server.js`.

---

## 8. Phased rollout

| Phase | Work | App behavior |
| --- | --- | --- |
| **0 — now** | This plan + `db/neon/0001_init_schema.sql`. Supabase copy preserved. | Still 100% `localStorage` |
| **1** | Create a Neon project/branch. Apply the SQL with a **direct** URL. | Unchanged |
| **2** | Path A API: signup/signin, session, `GET /api/me`. Hash passwords. | Local data still local |
| **3** | Async boot + `CloudStore` read of `/api/workspace`, still rendering from memory. Feature-flag cloud vs local. | Signed-in users can load cloud rows |
| **4** | Writes, household create/join, invite codes. | Two browsers can share a household |
| **5** | Visibility toggle, default private, import prompt + `evt-<uuid>` mapping. | First-sign-in import |
| **6** | Roommate smoke test: shared activity visible, private contact hidden, used invite rejected. | Beta |
| **Later** | Per-collection API, optional RLS with `set_config('app.user_id')`, Neon Auth (Path B), realtime. | Hardening |

Neon connection rules for every later phase:

- Migrations / `psql -f`: **direct** host (no `-pooler`).
- API request traffic: **pooled** host (`-pooler`).
- If RLS is added later, set `app.user_id` with `set_config(..., true)` inside
  a transaction so pooled connections cannot leak identity.

---

## 9. Roommate smoke test (when wiring exists)

1. User A signs up, creates household “Apartment”, copies invite code.
2. User B signs up, joins with the code.
3. User A creates a private contact and a household-visible activity.
4. User B sees the activity and does **not** see the private contact.
5. Reusing the invite code fails.
6. User A imports local `evt-<uuid>` data; counts match; a second import does
   not duplicate rows.
7. Signing out returns the static app to local-only mode without deleting the
   browser backup.

Until those steps are implemented, success for **this** milestone is: schema
applies on Postgres, docs match `app.js` v3 records, and `supabase/` is
unchanged.
