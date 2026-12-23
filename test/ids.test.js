import test from 'node:test';
import assert from 'node:assert/strict';
import { extractUuid, isUuid, mapLocalId } from '../api/ids.js';

const SAMPLE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

test('raw UUIDs stay UUIDs', () => {
  assert.equal(isUuid(SAMPLE), true);
  assert.equal(extractUuid(SAMPLE), SAMPLE);
  assert.equal(mapLocalId(SAMPLE), SAMPLE);
});

test('evt-<uuid> maps to the UUID suffix', () => {
  assert.equal(extractUuid(`evt-${SAMPLE}`), SAMPLE);
  assert.equal(mapLocalId(`evt-${SAMPLE}`), SAMPLE);
  assert.equal(mapLocalId(`per-${SAMPLE}`), SAMPLE);
  assert.equal(mapLocalId(`goal-${SAMPLE}`), SAMPLE);
  assert.equal(mapLocalId(`fu-${SAMPLE}`), SAMPLE);
  assert.equal(mapLocalId(`rev-${SAMPLE}`), SAMPLE);
});

test('seed and legacy ids are not treated as UUIDs', () => {
  assert.equal(extractUuid('evt-seed-1'), null);
  assert.equal(mapLocalId('evt-seed-1'), null);
  assert.equal(mapLocalId('per-seed-1'), null);
});

test('existing local_id_map values win for retries', () => {
  assert.equal(mapLocalId('evt-seed-1', SAMPLE), SAMPLE);
});
