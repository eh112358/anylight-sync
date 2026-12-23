// Wrapper around the 'anylist' npm package.
// Provides a clean, typed interface for everything we need from AnyList.
// Hides the quirks of the underlying package (dynamic imports, untyped objects, etc.)

// The anylist package uses CommonJS with no TypeScript types, so we import it
// with require and tell TypeScript to treat it as 'any'.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AnyList = require('anylist');

import { logger } from '../utils/logger.js';
import { userIdFromAccessToken } from './token.js';
import type { AnyListItem, AnyListList } from './types.js';

export class AnyListClient {
  // The underlying anylist package instance — untyped because the package
  // doesn't ship TypeScript definitions
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private client: any;
  private connected = false;

  constructor(
    private readonly email: string,
    private readonly password: string,
    // Persist the library's encrypted token next to the SQLite file. The
    // default path is the process home directory, which the container user
    // may not be able to write.
    private readonly credentialsFile?: string
  ) {}

  // --- Connection lifecycle ---

  async connect(): Promise<void> {
    logger.info('Connecting to AnyList');
    this.client = new AnyList({
      email: this.email,
      password: this.password,
      ...(this.credentialsFile !== undefined ? { credentialsFile: this.credentialsFile } : {}),
    });
    await this.client.login();
    // anylist 0.8.6 leaves uid unset, so writes omit userId and do not persist.
    // The access token's sub claim is that id. List loads copy uid onto each
    // item, so this has to happen before getLists().
    const userId = userIdFromAccessToken(this.client.accessToken);
    if (userId) {
      this.client.uid = userId;
    } else {
      logger.warn('AnyList access token had no subject claim. List writes may not persist.');
    }
    await this.client.getLists();
    this.connected = true;
    logger.info('AnyList connection established');
  }

  // Registers a callback that fires whenever any list changes on AnyList.
  // The callback receives the full updated array of lists.
  onListsUpdate(callback: (lists: AnyListList[]) => void): void {
    this.assertConnected();
    this.client.on('lists-update', (rawLists: unknown[]) => {
      const normalized = rawLists.map(normalizeList);
      callback(normalized);
    });
  }

  // Forces a fresh fetch of all list data from the AnyList API, bypassing the
  // in-memory cache. Must be called at the start of every poll cycle — without
  // this, getListByName() returns stale data from when the service started.
  async refreshLists(): Promise<void> {
    this.assertConnected();
    await this.client.getLists(true);
    logger.debug('AnyList lists refreshed from API');
  }

  // Must be called before the process exits to cleanly close the WebSocket.
  disconnect(): void {
    if (this.client && this.connected) {
      this.client.teardown();
      this.connected = false;
      logger.info('AnyList disconnected');
    }
  }

  // --- Reading data ---

  getLists(): AnyListList[] {
    this.assertConnected();
    const raw: unknown[] = this.client.lists ?? [];
    return raw.map(normalizeList);
  }

  getListByName(name: string): AnyListList | null {
    this.assertConnected();
    const raw = this.client.getListByName(name);
    if (!raw) return null;
    return normalizeList(raw);
  }

  // --- Writing data ---

  async addItem(
    listName: string,
    name: string,
    quantity: string = ''
  ): Promise<AnyListItem> {
    this.assertConnected();

    const list = this.client.getListByName(listName);
    if (!list) {
      throw new Error(`AnyList list not found: "${listName}"`);
    }

    const label = quantity ? `${quantity} ${name}` : name;
    const newItem = this.client.createItem({ name: label });
    await list.addItem(newItem);

    logger.debug('Added item to AnyList', { list: listName, label });
    return normalizeItem(newItem);
  }

  async updateItemChecked(
    listName: string,
    itemId: string,
    checked: boolean
  ): Promise<void> {
    this.assertConnected();

    const rawItem = this.findRawItem(listName, itemId);
    rawItem.checked = checked;
    await rawItem.save();

    logger.debug('Updated item checked state in AnyList', { itemId, checked });
  }

  async updateItemName(
    listName: string,
    itemId: string,
    name: string
  ): Promise<void> {
    this.assertConnected();

    const rawItem = this.findRawItem(listName, itemId);
    rawItem.name = name;
    await rawItem.save();

    logger.debug('Updated item name in AnyList', { itemId, name });
  }

  async updateItemQuantity(
    listName: string,
    itemId: string,
    quantity: string
  ): Promise<void> {
    this.assertConnected();

    const rawItem = this.findRawItem(listName, itemId);
    rawItem.quantity = quantity;
    await rawItem.save();

    logger.debug('Updated item quantity in AnyList', { itemId, quantity });
  }

  async removeItem(listName: string, itemId: string): Promise<void> {
    this.assertConnected();

    const list = this.client.getListByName(listName);
    if (!list) {
      throw new Error(`AnyList list not found: "${listName}"`);
    }

    const rawItem = this.findRawItem(listName, itemId);
    await list.removeItem(rawItem);

    logger.debug('Removed item from AnyList', { itemId });
  }

  // --- Internals ---

  private assertConnected(): void {
    if (!this.connected) {
      throw new Error('AnyListClient is not connected. Call connect() first.');
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private findRawItem(listName: string, itemId: string): any {
    const list = this.client.getListByName(listName);
    if (!list) {
      throw new Error(`AnyList list not found: "${listName}"`);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const item = list.items?.find((i: any) => i.identifier === itemId);
    if (!item) {
      throw new Error(`AnyList item not found: "${itemId}" in list "${listName}"`);
    }
    return item;
  }
}

// --- Normalization helpers ---
// Convert the raw untyped objects from the anylist package into our clean types.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeItem(raw: any): AnyListItem {
  return {
    identifier: raw.identifier ?? '',
    name: raw.name ?? '',
    quantity: raw.quantity ?? '',
    checked: raw.checked === true,
    note: raw.note ?? undefined,
    categoryMatchId: raw.categoryMatchId ?? undefined,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeList(raw: any): AnyListList {
  const items: unknown[] = raw.items ?? [];
  return {
    identifier: raw.identifier ?? '',
    name: raw.name ?? '',
    items: items.map(normalizeItem),
  };
}
