import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcileOnStartup } from './reconcile.js';
import { StateStore } from './state.js';
import {
  makeAnyListItem,
  makeSkylightItem,
  makeSkylightList,
  MockAnyListClient,
  MockSkylightClient,
} from './test-mocks.js';

const PAIRS = [{ anylistName: 'Grocery List', skylightName: 'Grocery List' }];

describe('reconcileOnStartup', () => {
  let dbDir: string;
  let state: StateStore;

  function openState(): StateStore {
    dbDir = mkdtempSync(join(tmpdir(), 'anylight-reconcile-'));
    state = new StateStore(join(dbDir, 'test.db'));
    return state;
  }

  afterEach(() => {
    state?.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  it('refreshes AnyList and returns Skylight list id map', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      { identifier: 'alist', name: 'Grocery List', items: [] },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), []);

    const ids = await reconcileOnStartup(
      anylist.asClient(),
      skylight.asClient(),
      s,
      PAIRS
    );

    assert.equal(anylist.refreshCalls, 1);
    assert.equal(ids.get('Grocery List'), 'slist');
  });

  it('matches existing items by label without duplicating them', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [
          makeAnyListItem({ identifier: 'al-1', name: 'Milk' }),
          makeAnyListItem({
            identifier: 'al-2',
            name: 'Ground Beef',
            quantity: '2 lbs',
            checked: true,
          }),
        ],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-1', 'Milk'),
      makeSkylightItem('si-2', '2 lbs Ground Beef'),
    ]);

    await reconcileOnStartup(anylist.asClient(), skylight.asClient(), s, PAIRS);

    assert.equal(skylight.addedItems.length, 0);
    assert.equal(skylight.deletedItems.length, 0);

    const milk = s.getListItemByAnylistId('al-1');
    assert.ok(milk);
    assert.equal(milk.skylightItemId, 'si-1');
    assert.equal(milk.lastWriteSource, 'anylist');

    const beef = s.getListItemByAnylistId('al-2');
    assert.ok(beef);
    assert.equal(beef.skylightItemId, 'si-2');
    assert.equal(beef.label, '2 lbs Ground Beef');
    assert.equal(beef.status, 'completed');
  });

  it('creates Skylight items for AnyList-only items (AnyList wins)', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [makeAnyListItem({ identifier: 'al-1', name: 'Bananas' })],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), []);

    await reconcileOnStartup(anylist.asClient(), skylight.asClient(), s, PAIRS);

    assert.equal(skylight.addedItems.length, 1);
    assert.equal(skylight.addedItems[0]!.label, 'Bananas');
    const record = s.getListItemByAnylistId('al-1');
    assert.ok(record);
    assert.equal(record.label, 'Bananas');
    assert.equal(record.lastWriteSource, 'anylist');
  });

  it('copies Skylight-only items onto AnyList instead of deleting them', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [makeAnyListItem({ identifier: 'al-1', name: 'Milk' })],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-1', 'Milk'),
      makeSkylightItem('si-orphan', 'Orphan Snack', 'completed'),
    ]);

    await reconcileOnStartup(anylist.asClient(), skylight.asClient(), s, PAIRS);

    assert.equal(skylight.deletedItems.length, 0);
    assert.equal(anylist.added.length, 1);
    assert.equal(anylist.added[0]!.name, 'Orphan Snack');
    assert.equal(anylist.updatedChecked.length, 1);
    assert.equal(anylist.updatedChecked[0]!.checked, true);
    const imported = s.getListItemBySkylightId('si-orphan');
    assert.ok(imported);
    assert.equal(imported.lastWriteSource, 'skylight');
    assert.equal(imported.status, 'completed');
    assert.ok(s.getListItemByAnylistId('al-1'));
    assert.equal(anylist.getListByName('Grocery List')!.items.length, 2);
  });

  it('removes a Skylight item whose AnyList counterpart was deleted while down', async () => {
    const s = openState();
    s.upsertListItem({
      anylistItemId: 'al-gone',
      skylightItemId: 'si-gone',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Cookies',
      status: 'pending',
      syncedAt: 1_000,
      lastWriteSource: 'anylist',
    });

    const anylist = new MockAnyListClient([
      { identifier: 'alist', name: 'Grocery List', items: [] },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-gone', 'Cookies'),
    ]);

    await reconcileOnStartup(anylist.asClient(), skylight.asClient(), s, PAIRS);

    assert.deepEqual(skylight.deletedItems, [{ listId: 'slist', itemId: 'si-gone' }]);
    assert.equal(anylist.added.length, 0);
    assert.equal(s.getAllListItems().length, 0);
  });

  it('skips already-tracked pairs without recreating them', async () => {
    const s = openState();
    s.upsertListItem({
      anylistItemId: 'al-1',
      skylightItemId: 'si-1',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Milk',
      status: 'pending',
      syncedAt: 1_000,
      lastWriteSource: 'anylist',
    });

    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [makeAnyListItem({ identifier: 'al-1', name: 'Milk' })],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-1', 'Milk'),
    ]);

    await reconcileOnStartup(anylist.asClient(), skylight.asClient(), s, PAIRS);

    assert.equal(skylight.addedItems.length, 0);
    assert.equal(skylight.deletedItems.length, 0);
    assert.equal(s.getAllListItems().length, 1);
  });

  it('recreates a paired Skylight item that disappeared while the service was down', async () => {
    const s = openState();
    s.upsertListItem({
      anylistItemId: 'al-1',
      skylightItemId: 'si-gone',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Milk',
      status: 'pending',
      syncedAt: 1_000,
      lastWriteSource: 'anylist',
    });

    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [makeAnyListItem({ identifier: 'al-1', name: 'Milk' })],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), []);

    await reconcileOnStartup(anylist.asClient(), skylight.asClient(), s, PAIRS);

    assert.equal(skylight.addedItems.length, 1);
    assert.equal(skylight.addedItems[0]!.label, 'Milk');
    const record = s.getListItemByAnylistId('al-1');
    assert.ok(record);
    assert.notEqual(record.skylightItemId, 'si-gone');
    assert.equal(record.label, 'Milk');
    assert.equal(record.lastWriteSource, 'anylist');
    assert.equal((skylight.itemsByListId.get('slist') ?? []).length, 1);
  });

  it('deletes extra Skylight items that share a label with an AnyList item', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [makeAnyListItem({ identifier: 'al-1', name: 'Milk' })],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-1', 'Milk'),
      makeSkylightItem('si-2', 'Milk'),
    ]);

    await reconcileOnStartup(anylist.asClient(), skylight.asClient(), s, PAIRS);

    assert.equal(skylight.addedItems.length, 0);
    assert.equal(skylight.deletedItems.length, 1);
    assert.equal(anylist.added.length, 0);
    const remaining = skylight.itemsByListId.get('slist') ?? [];
    assert.equal(remaining.length, 1);
    const record = s.getListItemByAnylistId('al-1');
    assert.ok(record);
    assert.equal(record.skylightItemId, remaining[0]!.id);
    assert.equal(s.getAllListItems().length, 1);
  });

  it('deletes a leftover Skylight copy when the AnyList name already includes quantity', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [
          makeAnyListItem({
            identifier: 'al-1',
            name: '2 lbs Extra Lean Ground Beef',
            quantity: '2 lbs',
          }),
        ],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-1', '2 lbs Extra Lean Ground Beef'),
      makeSkylightItem('si-2', '2 lbs Extra Lean Ground Beef'),
    ]);

    await reconcileOnStartup(anylist.asClient(), skylight.asClient(), s, PAIRS);

    assert.equal(skylight.addedItems.length, 0);
    assert.equal(skylight.deletedItems.length, 1);
    assert.equal(anylist.added.length, 0);
    assert.equal(anylist.getListByName('Grocery List')!.items.length, 1);
    const remaining = skylight.itemsByListId.get('slist') ?? [];
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.attributes.label, '2 lbs Extra Lean Ground Beef');
    const record = s.getListItemByAnylistId('al-1');
    assert.ok(record);
    assert.equal(record.skylightItemId, remaining[0]!.id);
    assert.equal(s.getAllListItems().length, 1);
  });

  it('pairs two AnyList items that share a label with two Skylight items', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [
          makeAnyListItem({ identifier: 'al-1', name: 'Milk' }),
          makeAnyListItem({ identifier: 'al-2', name: 'Milk' }),
        ],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-1', 'Milk'),
      makeSkylightItem('si-2', 'Milk'),
    ]);

    await reconcileOnStartup(anylist.asClient(), skylight.asClient(), s, PAIRS);

    assert.equal(skylight.addedItems.length, 0);
    assert.equal(skylight.deletedItems.length, 0);
    assert.equal(s.getAllListItems().length, 2);
    const pairedIds = new Set(s.getAllListItems().map((record) => record.skylightItemId));
    assert.deepEqual([...pairedIds].sort(), ['si-1', 'si-2']);
  });

  it('creates the Skylight list when missing', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      { identifier: 'alist', name: 'Grocery List', items: [] },
    ]);
    const skylight = new MockSkylightClient();

    const ids = await reconcileOnStartup(
      anylist.asClient(),
      skylight.asClient(),
      s,
      PAIRS
    );

    assert.deepEqual(skylight.createdLists, ['Grocery List']);
    assert.match(ids.get('Grocery List') ?? '', /^sl-new-/);
  });
});
