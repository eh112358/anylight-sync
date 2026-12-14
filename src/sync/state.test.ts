import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from './state.js';

describe('StateStore list_item_map', () => {
  let dbDir: string;
  let store: StateStore;

  function openStore(): StateStore {
    dbDir = mkdtempSync(join(tmpdir(), 'anylight-state-'));
    store = new StateStore(join(dbDir, 'test.db'));
    return store;
  }

  afterEach(() => {
    store?.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  it('upserts and retrieves list items by AnyList and Skylight ids', () => {
    const s = openStore();
    s.upsertListItem({
      anylistItemId: 'al-1',
      skylightItemId: 'sl-1',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Milk',
      status: 'pending',
      syncedAt: 1_000,
      lastWriteSource: 'anylist',
    });

    const byAnylist = s.getListItemByAnylistId('al-1');
    assert.ok(byAnylist);
    assert.equal(byAnylist.skylightItemId, 'sl-1');
    assert.equal(byAnylist.label, 'Milk');
    assert.equal(byAnylist.status, 'pending');

    const bySkylight = s.getListItemBySkylightId('sl-1');
    assert.ok(bySkylight);
    assert.equal(bySkylight.anylistItemId, 'al-1');

    assert.equal(s.getAllListItems().length, 1);
  });

  it('updates an existing row on conflict of anylist_item_id', () => {
    const s = openStore();
    s.upsertListItem({
      anylistItemId: 'al-1',
      skylightItemId: 'sl-1',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Milk',
      status: 'pending',
      syncedAt: 1_000,
      lastWriteSource: 'anylist',
    });
    s.upsertListItem({
      anylistItemId: 'al-1',
      skylightItemId: 'sl-1',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: '2 gallons Milk',
      status: 'completed',
      syncedAt: 2_000,
      lastWriteSource: 'skylight',
    });

    const rows = s.getAllListItems();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.label, '2 gallons Milk');
    assert.equal(rows[0]!.status, 'completed');
    assert.equal(rows[0]!.lastWriteSource, 'skylight');
    assert.equal(rows[0]!.syncedAt, 2_000);
  });

  it('deletes by AnyList id and by Skylight id', () => {
    const s = openStore();
    s.upsertListItem({
      anylistItemId: 'al-1',
      skylightItemId: 'sl-1',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Eggs',
      status: 'pending',
      syncedAt: 1_000,
      lastWriteSource: 'anylist',
    });
    s.upsertListItem({
      anylistItemId: 'al-2',
      skylightItemId: 'sl-2',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Bread',
      status: 'pending',
      syncedAt: 1_000,
      lastWriteSource: 'anylist',
    });

    s.deleteListItemByAnylistId('al-1');
    assert.equal(s.getListItemByAnylistId('al-1') ?? null, null);
    assert.ok(s.getListItemBySkylightId('sl-2'));

    s.deleteListItemBySkylightId('sl-2');
    assert.equal(s.getAllListItems().length, 0);
  });

  it('detects echoes only for recent anylist-sourced writes', () => {
    const s = openStore();
    const now = Date.now();

    s.upsertListItem({
      anylistItemId: 'al-recent',
      skylightItemId: 'sl-recent',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Butter',
      status: 'pending',
      syncedAt: now,
      lastWriteSource: 'anylist',
    });
    assert.equal(s.isEchoFromRecentWrite('sl-recent'), true);

    s.upsertListItem({
      anylistItemId: 'al-old',
      skylightItemId: 'sl-old',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Cheese',
      status: 'pending',
      syncedAt: now - 15_000,
      lastWriteSource: 'anylist',
    });
    assert.equal(s.isEchoFromRecentWrite('sl-old'), false);

    s.upsertListItem({
      anylistItemId: 'al-sky',
      skylightItemId: 'sl-sky',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Yogurt',
      status: 'pending',
      syncedAt: now,
      lastWriteSource: 'skylight',
    });
    assert.equal(s.isEchoFromRecentWrite('sl-sky'), false);

    assert.equal(s.isEchoFromRecentWrite('does-not-exist'), false);
  });
});
