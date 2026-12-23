// Shared in-memory mocks for shopping-list sync unit tests.
// No live credentials — Skylight HTTP and AnyList package are stubbed.

import type { AnyListClient } from '../anylist/client.js';
import type { AnyListItem, AnyListList } from '../anylist/types.js';
import type { SkylightClient } from '../skylight/client.js';
import type {
  SkylightList,
  SkylightListItem,
  SkylightListItemAttributes,
} from '../skylight/types.js';

export function makeAnyListItem(
  partial: Partial<AnyListItem> & Pick<AnyListItem, 'identifier' | 'name'>
): AnyListItem {
  return {
    quantity: '',
    checked: false,
    ...partial,
  };
}

export function makeSkylightItem(
  id: string,
  label: string,
  status: 'pending' | 'completed' = 'pending',
  section: string | null = null
): SkylightListItem {
  return {
    id,
    type: 'list_item',
    attributes: { label, status, section },
  };
}

export function makeSkylightList(id: string, label: string): SkylightList {
  return {
    id,
    type: 'list',
    attributes: {
      label,
      kind: 'shopping',
      color: null,
      default_grocery_list: false,
    },
  };
}

/** Mutable in-memory AnyList client stub. */
export class MockAnyListClient {
  lists: AnyListList[] = [];
  refreshCalls = 0;
  added: Array<{ listName: string; name: string; quantity: string }> = [];
  updatedChecked: Array<{ listName: string; itemId: string; checked: boolean }> = [];
  updatedNames: Array<{ listName: string; itemId: string; name: string }> = [];
  updatedQuantities: Array<{ listName: string; itemId: string; quantity: string }> = [];
  removed: Array<{ listName: string; itemId: string }> = [];
  private nextId = 1;

  constructor(lists: AnyListList[] = []) {
    this.lists = lists.map((list) => ({
      ...list,
      items: list.items.map((item) => ({ ...item })),
    }));
  }

  async refreshLists(): Promise<void> {
    this.refreshCalls += 1;
  }

  getListByName(name: string): AnyListList | null {
    return this.lists.find((list) => list.name === name) ?? null;
  }

  async addItem(listName: string, name: string, quantity: string = ''): Promise<AnyListItem> {
    const list = this.getListByName(listName);
    if (!list) throw new Error(`AnyList list not found: "${listName}"`);
    const item = makeAnyListItem({
      identifier: `al-new-${this.nextId++}`,
      name: quantity ? `${quantity} ${name}` : name,
      quantity: '',
      checked: false,
    });
    list.items.push(item);
    this.added.push({ listName, name, quantity });
    return { ...item };
  }

  async updateItemChecked(listName: string, itemId: string, checked: boolean): Promise<void> {
    const list = this.getListByName(listName);
    const item = list?.items.find((i) => i.identifier === itemId);
    if (!item) throw new Error(`AnyList item not found: "${itemId}"`);
    item.checked = checked;
    this.updatedChecked.push({ listName, itemId, checked });
  }

  async updateItemName(listName: string, itemId: string, name: string): Promise<void> {
    const list = this.getListByName(listName);
    const item = list?.items.find((i) => i.identifier === itemId);
    if (!item) throw new Error(`AnyList item not found: "${itemId}"`);
    item.name = name;
    this.updatedNames.push({ listName, itemId, name });
  }

  async updateItemQuantity(listName: string, itemId: string, quantity: string): Promise<void> {
    const list = this.getListByName(listName);
    const item = list?.items.find((i) => i.identifier === itemId);
    if (!item) throw new Error(`AnyList item not found: "${itemId}"`);
    item.quantity = quantity;
    this.updatedQuantities.push({ listName, itemId, quantity });
  }

  async removeItem(listName: string, itemId: string): Promise<void> {
    const list = this.getListByName(listName);
    if (!list) throw new Error(`AnyList list not found: "${listName}"`);
    const index = list.items.findIndex((i) => i.identifier === itemId);
    if (index === -1) throw new Error(`AnyList item not found: "${itemId}"`);
    list.items.splice(index, 1);
    this.removed.push({ listName, itemId });
  }

  asClient(): AnyListClient {
    return this as unknown as AnyListClient;
  }
}

/**
 * In-memory Skylight HTTP stub. Implements the subset of SkylightClient methods
 * that current list endpoint helpers call (get / post / patch / delete).
 *
 * Matches the post-#4 routes:
 * - GET  /lists
 * - GET  /lists/{id}/list_items
 * - POST /lists                  (flat { label, kind, color })
 * - POST /lists/{id}/list_items  (flat { label })
 * - PATCH /lists/{id}/list_items/{itemId}
 * - DELETE /lists/{id}/list_items/{itemId}
 * - DELETE /lists/{id}/list_items/bulk_destroy  ({ ids })
 */
export class MockSkylightClient {
  lists: SkylightList[] = [];
  /** listId → items */
  itemsByListId = new Map<string, SkylightListItem[]>();
  createdLists: string[] = [];
  addedItems: Array<{ listId: string; label: string }> = [];
  updatedItems: Array<{ listId: string; itemId: string; changes: Partial<SkylightListItemAttributes> }> = [];
  deletedItems: Array<{ listId: string; itemId: string }> = [];
  private nextListId = 1;
  private nextItemId = 1;

  constructor(lists: SkylightList[] = [], itemsByListId: Map<string, SkylightListItem[]> = new Map()) {
    this.lists = lists.map((list) => ({ ...list, attributes: { ...list.attributes } }));
    for (const [listId, items] of itemsByListId) {
      this.itemsByListId.set(
        listId,
        items.map((item) => ({
          ...item,
          attributes: { ...item.attributes },
        }))
      );
    }
  }

  seedList(list: SkylightList, items: SkylightListItem[] = []): void {
    this.lists.push({ ...list, attributes: { ...list.attributes } });
    this.itemsByListId.set(
      list.id,
      items.map((item) => ({ ...item, attributes: { ...item.attributes } }))
    );
  }

  async get<T>(path: string, _params?: Record<string, string>): Promise<T> {
    if (/\/lists$/.test(path)) {
      return { data: this.lists.map((list) => copySkylightList(list)) } as T;
    }

    const itemsMatch = path.match(/\/lists\/([^/?]+)\/list_items$/);
    if (itemsMatch) {
      const listId = itemsMatch[1]!;
      const items = this.itemsByListId.get(listId) ?? [];
      // Real HTTP GETs return parsed copies. Returning the live array hid the
      // create-side pairing drop, because addItem mutated that same snapshot.
      return { data: items.map((item) => copySkylightItem(item)) } as T;
    }

    throw new Error(`Unexpected Skylight GET path: ${path}`);
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    if (/\/lists$/.test(path)) {
      const label = readCreateListLabel(body);
      const list = makeSkylightList(`sl-new-${this.nextListId++}`, label);
      this.lists.push(list);
      this.itemsByListId.set(list.id, []);
      this.createdLists.push(label);
      return { data: copySkylightList(list) } as T;
    }

    const addItemMatch = path.match(/\/lists\/([^/]+)\/list_items$/);
    if (addItemMatch) {
      const listId = addItemMatch[1]!;
      const label = (body as { label: string }).label;
      const item = makeSkylightItem(`si-new-${this.nextItemId++}`, label, 'pending');
      const items = this.itemsByListId.get(listId) ?? [];
      items.push(item);
      this.itemsByListId.set(listId, items);
      this.addedItems.push({ listId, label });
      return { data: copySkylightItem(item) } as T;
    }

    throw new Error(`Unexpected Skylight POST path: ${path}`);
  }

  async patch<T>(path: string, body: unknown): Promise<T> {
    const match = path.match(/\/lists\/([^/]+)\/list_items\/([^/]+)$/);
    if (!match) throw new Error(`Unexpected Skylight PATCH path: ${path}`);
    const listId = match[1]!;
    const itemId = match[2]!;
    const changes = body as Partial<SkylightListItemAttributes>;
    const items = this.itemsByListId.get(listId) ?? [];
    const item = items.find((i) => i.id === itemId);
    if (!item) throw new Error(`Skylight item not found: ${itemId}`);
    Object.assign(item.attributes, changes);
    this.updatedItems.push({ listId, itemId, changes });
    return { data: copySkylightItem(item) } as T;
  }

  async delete(path: string, body?: unknown): Promise<void> {
    const bulkMatch = path.match(/\/lists\/([^/]+)\/list_items\/bulk_destroy$/);
    if (bulkMatch) {
      const listId = bulkMatch[1]!;
      const ids = (body as { ids?: string[] } | undefined)?.ids ?? [];
      for (const itemId of ids) {
        this.removeItem(listId, itemId);
      }
      return;
    }

    const match = path.match(/\/lists\/([^/]+)\/list_items\/([^/]+)$/);
    if (!match) throw new Error(`Unexpected Skylight DELETE path: ${path}`);
    this.removeItem(match[1]!, match[2]!);
  }

  private removeItem(listId: string, itemId: string): void {
    const items = this.itemsByListId.get(listId) ?? [];
    this.itemsByListId.set(
      listId,
      items.filter((i) => i.id !== itemId)
    );
    this.deletedItems.push({ listId, itemId });
  }

  asClient(): SkylightClient {
    return this as unknown as SkylightClient;
  }
}

function copySkylightItem(item: SkylightListItem): SkylightListItem {
  return { ...item, attributes: { ...item.attributes } };
}

function copySkylightList(list: SkylightList): SkylightList {
  return { ...list, attributes: { ...list.attributes } };
}

function readCreateListLabel(body: unknown): string {
  if (body && typeof body === 'object') {
    const record = body as {
      label?: unknown;
      data?: { attributes?: { label?: unknown } };
    };
    if (typeof record.label === 'string') return record.label;
    if (typeof record.data?.attributes?.label === 'string') return record.data.attributes.label;
  }
  throw new Error(`Create list body missing label: ${JSON.stringify(body)}`);
}
