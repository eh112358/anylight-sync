import assert from 'node:assert/strict';
import test from 'node:test';
import { parseListSyncPairs } from './config.js';

test('parseListSyncPairs splits name pairs and trims whitespace', () => {
  assert.deepEqual(parseListSyncPairs('Grocery List=Grocery List, Hardware=Hardware List'), [
    { anylistName: 'Grocery List', skylightName: 'Grocery List' },
    { anylistName: 'Hardware', skylightName: 'Hardware List' },
  ]);
});

test('parseListSyncPairs rejects an entry that is not a pair', () => {
  assert.throws(() => parseListSyncPairs('Grocery List'), /AnyList Name=Skylight Name/);
  assert.throws(() => parseListSyncPairs('=Grocery List'), /non-empty/);
  assert.throws(() => parseListSyncPairs(''), /empty/);
});
