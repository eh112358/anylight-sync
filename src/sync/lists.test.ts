import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSkylightLabel, findOrCreateSkylightList, syncListPair } from './lists.js';
import { StateStore } from './state.js';
import {
  makeAnyListItem,
  makeSkylightItem,
  makeSkylightList,
  MockAnyListClient,
  MockSkylightClient,
} from './test-mocks.js';

const PAIR = { anylistName: 'Grocery List', skylightName: 'Grocery List' };

describe('syncListPair', () => {
  let dbDir: string;
  let state: StateStore;

  function openState(): StateStore {
    dbDir = mkdtempSync(join(tmpdir(), 'anylight-lists-'));
    state = new StateStore(join(dbDir, 'test.db'));
    return state;
  }

  afterEach(() => {
    state?.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  it('refreshes AnyList before syncing', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      { identifier: 'alist', name: 'Grocery List', items: [] },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), []);

    await syncListPair(PAIR, 'slist', anylist.asClient(), skylight.asClient(), s);
    assert.equal(anylist.refreshCalls, 1);
  });

  it('creates Skylight items for new AnyList items and encodes quantity in the label', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [
          makeAnyListItem({ identifier: 'al-1', name: 'Ground Beef', quantity: '2 lbs' }),
          makeAnyListItem({ identifier: 'al-2', name: 'Milk', checked: true }),
        ],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), []);

    await syncListPair(PAIR, 'slist', anylist.asClient(), skylight.asClient(), s);

    // AnyList → Skylight side effects (quantity encoded in label; checked → completed)
    assert.deepEqual(
      skylight.addedItems.map((a) => a.label).sort(),
      ['2 lbs Ground Beef', 'Milk']
    );
    assert.equal(skylight.updatedItems.length, 1);
    assert.equal(skylight.updatedItems[0]!.changes.status, 'completed');

    const beef = s.getListItemByAnylistId('al-1');
    assert.ok(beef);
    assert.equal(beef.label, '2 lbs Ground Beef');
    const milk = s.getListItemByAnylistId('al-2');
    assert.ok(milk);
    assert.equal(milk.status, 'completed');
    assert.equal(s.getAllListItems().length, 2);
  });

  it('keeps a new AnyList item paired and does not duplicate it on later polls', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [makeAnyListItem({ identifier: 'al-1', name: 'Milk' })],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), []);

    for (let cycle = 0; cycle < 3; cycle++) {
      await syncListPair(PAIR, 'slist', anylist.asClient(), skylight.asClient(), s);
    }

    const anylistItems = anylist.getListByName('Grocery List')!.items;
    const skylightItems = skylight.itemsByListId.get('slist') ?? [];
    assert.equal(anylistItems.length, 1);
    assert.equal(anylistItems[0]!.name, 'Milk');
    assert.equal(skylightItems.length, 1);
    assert.equal(skylightItems[0]!.attributes.label, 'Milk');
    assert.equal(skylight.addedItems.length, 1);
    assert.equal(anylist.added.length, 0);
    const record = s.getListItemByAnylistId('al-1');
    assert.ok(record);
    assert.equal(record.skylightItemId, skylightItems[0]!.id);
  });

  it('updates Skylight when AnyList label or status changes', async () => {
    const s = openState();
    s.upsertListItem({
      anylistItemId: 'al-1',
      skylightItemId: 'si-1',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Milk',
      status: 'pending',
      syncedAt: Date.now() - 60_000,
      lastWriteSource: 'anylist',
    });

    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [makeAnyListItem({ identifier: 'al-1', name: 'Oat Milk', checked: true })],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-1', 'Milk', 'pending'),
    ]);

    await syncListPair(PAIR, 'slist', anylist.asClient(), skylight.asClient(), s);

    assert.equal(skylight.updatedItems.length, 1);
    assert.deepEqual(skylight.updatedItems[0]!.changes, {
      label: 'Oat Milk',
      status: 'completed',
    });
    const record = s.getListItemByAnylistId('al-1');
    assert.equal(record?.label, 'Oat Milk');
    assert.equal(record?.status, 'completed');
    assert.equal(record?.lastWriteSource, 'anylist');
  });

  it('deletes Skylight items removed from AnyList', async () => {
    const s = openState();
    s.upsertListItem({
      anylistItemId: 'al-gone',
      skylightItemId: 'si-gone',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Cookies',
      status: 'pending',
      syncedAt: Date.now() - 60_000,
      lastWriteSource: 'anylist',
    });

    const anylist = new MockAnyListClient([
      { identifier: 'alist', name: 'Grocery List', items: [] },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-gone', 'Cookies'),
    ]);

    await syncListPair(PAIR, 'slist', anylist.asClient(), skylight.asClient(), s);

    assert.deepEqual(skylight.deletedItems, [{ listId: 'slist', itemId: 'si-gone' }]);
    assert.equal(anylist.added.length, 0);
    assert.equal(anylist.getListByName('Grocery List')!.items.length, 0);
    assert.equal((skylight.itemsByListId.get('slist') ?? []).length, 0);
    assert.equal(s.getAllListItems().length, 0);
  });

  it('pushes Skylight-only items to AnyList when not an echo', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([
      { identifier: 'alist', name: 'Grocery List', items: [] },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-new', 'Apples', 'completed'),
    ]);

    await syncListPair(PAIR, 'slist', anylist.asClient(), skylight.asClient(), s);

    assert.equal(anylist.added.length, 1);
    assert.equal(anylist.added[0]!.name, 'Apples');
    assert.equal(anylist.updatedChecked.length, 1);
    assert.equal(anylist.updatedChecked[0]!.checked, true);

    const record = s.getListItemBySkylightId('si-new');
    assert.ok(record);
    assert.equal(record.lastWriteSource, 'skylight');
    assert.equal(record.status, 'completed');
  });

  it('skips Skylight→AnyList updates that are echoes of recent AnyList writes', async () => {
    const s = openState();
    s.upsertListItem({
      anylistItemId: 'al-1',
      skylightItemId: 'si-1',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: 'Milk',
      status: 'completed',
      syncedAt: Date.now(),
      lastWriteSource: 'anylist',
    });

    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [makeAnyListItem({ identifier: 'al-1', name: 'Milk', checked: true })],
      },
    ]);
    // Skylight still shows the pre-update label — would look like a Skylight change
    // if echo detection failed.
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-1', 'Milk', 'pending'),
    ]);

    await syncListPair(PAIR, 'slist', anylist.asClient(), skylight.asClient(), s);

    assert.equal(anylist.updatedChecked.length, 0);
    assert.equal(anylist.updatedNames.length, 0);
    // Status in state stays as last AnyList write (echo skipped, no Skylight→AnyList write)
    assert.equal(s.getListItemByAnylistId('al-1')?.status, 'completed');
  });

  it('keeps state stable when both sides already match', async () => {
    const s = openState();
    s.upsertListItem({
      anylistItemId: 'al-1',
      skylightItemId: 'si-1',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: '2 lbs Ground Beef',
      status: 'pending',
      syncedAt: Date.now() - 60_000,
      lastWriteSource: 'anylist',
    });

    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [
          makeAnyListItem({
            identifier: 'al-1',
            name: 'Ground Beef',
            quantity: '2 lbs',
          }),
        ],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-1', '2 lbs Ground Beef'),
    ]);

    await syncListPair(PAIR, 'slist', anylist.asClient(), skylight.asClient(), s);

    assert.equal(skylight.addedItems.length, 0);
    assert.equal(skylight.updatedItems.length, 0);
    assert.equal(skylight.deletedItems.length, 0);
    assert.equal(anylist.added.length, 0);
    assert.equal(anylist.updatedChecked.length, 0);
    assert.equal(anylist.removed.length, 0);
    assert.equal(s.getAllListItems().length, 1);
    assert.equal(s.getListItemByAnylistId('al-1')?.label, '2 lbs Ground Beef');
  });

  it('does not double-prefix quantity after a Skylight label edit', async () => {
    const s = openState();
    s.upsertListItem({
      anylistItemId: 'al-1',
      skylightItemId: 'si-1',
      anylistListId: 'alist',
      skylightListId: 'slist',
      label: '2 lbs Ground Beef',
      status: 'pending',
      syncedAt: Date.now() - 60_000,
      lastWriteSource: 'anylist',
    });

    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [
          makeAnyListItem({
            identifier: 'al-1',
            name: 'Ground Beef',
            quantity: '2 lbs',
          }),
        ],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-1', '2 lbs Extra Lean Ground Beef'),
    ]);

    await syncListPair(PAIR, 'slist', anylist.asClient(), skylight.asClient(), s);

    const afterEdit = anylist.getListByName('Grocery List')!.items[0]!;
    assert.equal(afterEdit.name, '2 lbs Extra Lean Ground Beef');
    assert.equal(afterEdit.quantity, '');
    assert.equal(anylist.updatedNames.length, 1);
    assert.equal(anylist.updatedQuantities.length, 1);
    assert.equal(anylist.updatedQuantities[0]!.quantity, '');

    const record = s.getListItemByAnylistId('al-1');
    assert.ok(record);
    s.upsertListItem({ ...record, syncedAt: Date.now() - 60_000 });

    await syncListPair(PAIR, 'slist', anylist.asClient(), skylight.asClient(), s);

    assert.equal(skylight.updatedItems.length, 0);
    assert.equal(
      (skylight.itemsByListId.get('slist') ?? [])[0]!.attributes.label,
      '2 lbs Extra Lean Ground Beef'
    );
  });

  it('skips sync when AnyList list is missing', async () => {
    const s = openState();
    const anylist = new MockAnyListClient([]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), [
      makeSkylightItem('si-1', 'Milk'),
    ]);

    await syncListPair(PAIR, 'slist', anylist.asClient(), skylight.asClient(), s);

    assert.equal(anylist.refreshCalls, 1);
    assert.equal(skylight.addedItems.length, 0);
    assert.equal(anylist.added.length, 0);
  });
});

describe('buildSkylightLabel', () => {
  it('prepends quantity unless the name already includes it', () => {
    assert.equal(
      buildSkylightLabel(makeAnyListItem({ identifier: 'a', name: 'Ground Beef', quantity: '2 lbs' })),
      '2 lbs Ground Beef'
    );
    assert.equal(
      buildSkylightLabel(
        makeAnyListItem({
          identifier: 'b',
          name: '2 lbs Extra Lean Ground Beef',
          quantity: '2 lbs',
        })
      ),
      '2 lbs Extra Lean Ground Beef'
    );
    assert.equal(
      buildSkylightLabel(makeAnyListItem({ identifier: 'c', name: 'Milk' })),
      'Milk'
    );
  });
});

describe('findOrCreateSkylightList', () => {
  it('returns the existing list id when the name matches (case-insensitive)', async () => {
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist-1', 'Grocery List'));

    const id = await findOrCreateSkylightList(skylight.asClient(), 'grocery list');
    assert.equal(id, 'slist-1');
    assert.equal(skylight.createdLists.length, 0);
  });

  it('creates a Skylight list when none exists', async () => {
    const skylight = new MockSkylightClient();
    const id = await findOrCreateSkylightList(skylight.asClient(), 'Grocery List');
    assert.match(id, /^sl-new-/);
    assert.deepEqual(skylight.createdLists, ['Grocery List']);
  });
});
