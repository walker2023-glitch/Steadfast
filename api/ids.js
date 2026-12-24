// Steadfast — localStorage id → UUID mapping for Neon import/writes.
//
// Current app.js ids look like "evt-<uuid>" when crypto.randomUUID() exists.
// Seed rows use stable non-UUID ids such as "evt-seed-1".

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PREFIXED_RE = /^(evt|per|goal|fu|rev)-(.+)$/i;

export function isUuid(value) {
  return UUID_RE.test(String(value || ''));
}

export function extractUuid(localId) {
  const raw = String(localId || '').trim();
  if (!raw) return null;
  if (isUuid(raw)) return raw.toLowerCase();
  const match = raw.match(PREFIXED_RE);
  if (match && isUuid(match[2])) return match[2].toLowerCase();
  return null;
}

// Resolve a local id to a UUID. `existingRemoteId` comes from local_id_map
// so retries stay stable for seed / legacy ids that are not UUID-shaped.
export function mapLocalId(localId, existingRemoteId) {
  if (existingRemoteId && isUuid(existingRemoteId)) {
    return String(existingRemoteId).toLowerCase();
  }
  return extractUuid(localId) || null;
}

export function collectionForPrefix(localId) {
  const raw = String(localId || '');
  if (raw.startsWith('evt-')) return 'events';
  if (raw.startsWith('per-')) return 'people';
  if (raw.startsWith('goal-')) return 'goals';
  if (raw.startsWith('fu-')) return 'follow_ups';
  if (raw.startsWith('rev-')) return 'reviews';
  return null;
}
