# Steadfast — Neon Postgres schema

This folder is the **Neon / standard Postgres** copy of the roommate-beta
schema. The Path A API in `api/server.js` applies this file on startup and
uses it as the cloud source of truth. With no API configured, Steadfast still
persists to `localStorage` via the `Store` layer in `app.js`.
Signed-in users can save private rows with a null `household_id`; a household
is only required when `visibility = 'household'`.

The existing Supabase foundation under [`supabase/`](../../supabase/) and
`src/lib/supabaseClient.js` is kept intact as a fallback copy. Do not delete or
rewrite those files as part of the Neon path.

See [`docs/NEON_MIGRATION_PLAN.md`](../../docs/NEON_MIGRATION_PLAN.md) for the
phased engineering plan (auth path, field mappings, `CloudStore`, household
invites, visibility, local import, and hosting).

## Contents

- `0001_init_schema.sql` — tables, keys, indexes, constraints, and
  `updated_at` triggers. Standard Postgres only: no `auth.users`, no
  `auth.uid()`.

Tables: `users`, `households`, `household_members`, `household_invites`,
`people`, `goals`, `activities`, `follow_ups`, `reviews`, `activity_people`,
`activity_goals`, `local_id_map`.

The app's calendar "event" is stored as an `activities` row. Browser IDs such
as `evt-<uuid>` are mapped to UUIDs through `local_id_map` during first-sign-in
import.

## Apply the migration to Neon

Use a **direct** (non-pooled) connection string. Neon pooled hosts include
`-pooler` and are the wrong target for schema changes.

1. Create a Neon project (or a dedicated branch of an existing project).
2. Copy the direct connection string into `DATABASE_URL`. Do not commit it.
3. Apply:

```bash
psql "$DATABASE_URL" -f db/neon/0001_init_schema.sql
```

The script is written to be re-runnable (`create table if not exists`,
`create index if not exists`, triggers dropped and recreated).

For application traffic after the schema exists, point the API at the
**pooled** Neon URL (`DATABASE_URL` with the `-pooler` hostname). Keep the
direct URL for migrations, `pg_dump`, and any session-level `SET`.

## Local check (optional)

If you have a local Postgres:

```bash
createdb steadfast_neon_check
psql -d steadfast_neon_check -v ON_ERROR_STOP=1 -f db/neon/0001_init_schema.sql
```

## What this schema does not do

- It does not enable Row Level Security. The roommate beta enforces
  `owner_id` / household membership in the API. RLS can be added later
  with a transaction-local `app.user_id` setting.
- First-sign-in `localStorage` import is handled by `POST /api/import/local`.
