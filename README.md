# Steadfast

Steadfast is a private, relationship-centered planner for living with purpose. It is inspired by useful planning habits of missionary service, but uses original branding and an adaptable life-planning model.

## Current prototype

- Responsive Steadfast app shell (navy / teal design system)
- Month, week, and day calendar views with navigation and Today
- Missionary-inspired planning workflow: what, who, why, goals, outcome, next
- Event create/edit/delete with people, goals, recurrence, and follow-ups
- Activity statuses: planned, completed, skipped (with form validation)
- Day panel companion: plans, people, goals, follow-ups, weekly review
- Weekly review for completed/missed plans and next-week carryover
- People and goals views with local persistence (localStorage)

This is intentionally a local-first UI prototype. Authentication, database persistence, synchronization, calendar integrations, and native packaging are planned but not yet implemented.

## Cloud foundation (not yet active)

The database schema, Row Level Security, and Supabase client scaffolding for the
private roommate beta live under [`supabase/`](./supabase/) and
`src/lib/supabaseClient.js`. They are **not** wired into the running app yet —
Steadfast still persists to `localStorage` via the `Store` layer. See
[`supabase/README.md`](./supabase/README.md) and
[`docs/SHARED_APP_ARCHITECTURE.md`](./docs/SHARED_APP_ARCHITECTURE.md).

A Neon / standard Postgres copy of the schema lives under [`db/neon/`](./db/neon/).
The phased plan for moving roommate testing onto Neon, while keeping the
Supabase files as a fallback, is in
[`docs/NEON_MIGRATION_PLAN.md`](./docs/NEON_MIGRATION_PLAN.md).
The Path A API lives in [`api/`](./api/) and is optional: with no API, Steadfast
keeps working from `localStorage`.

## Run locally

```bash
npm run dev
```

Then open `http://localhost:4173`. The dev server (`server.js`) is a tiny, dependency-free Node static server that sends `Cache-Control: no-store`, so JavaScript and CSS edits are never served stale during development. Only Node is required. That process serves the whole repo folder and must not be used as a public production host.

For the Neon roommate API (sign-in, households, shared records):

```bash
export DATABASE_URL='postgresql://…'
export SESSION_SECRET='replace-with-a-long-random-secret'
npm start
```

`npm start` runs `api/server.js`, which serves only the frontend allowlist (`index.html`, `app.js`, `styles.css`, `cloud-store.js`) plus `/api/*`. On boot it applies `db/neon/0001_init_schema.sql` (safe to re-run). If `/api/health` is missing, the UI stays on localStorage.

## Render (free web service)

Use one free Render **web service** that builds this repo and runs the API + frontend together. Do **not** create a Render Postgres database; point `DATABASE_URL` at Neon.

- Branch: `cursor/neon-api-auth-174d`
- Build command: `npm ci`
- Start command: `npm start`
- Health check path: `/api/health`
- Required env vars: `DATABASE_URL` (Neon pooled URL), `SESSION_SECRET`

[`render.yaml`](./render.yaml) describes the same free web service. After the service is live, a signed-in user can plan solo. Creating or joining a household is optional and lives in Settings; household-visible activities then sync across members.

`index.html` also loads `app.js`/`styles.css` with a fixed `?v=` version string; bump it when shipping changes so production caches update without disabling caching entirely.

See [`STEADFAST_IMPLEMENTATION_PLAN.md`](./STEADFAST_IMPLEMENTATION_PLAN.md) for the full roadmap.
