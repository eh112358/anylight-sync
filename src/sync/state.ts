// SQLite state store — the source of truth for what we last synced.
//
// Why this exists:
//   Neither AnyList nor Skylight can tell us "what changed since last time."
//   So we keep our own snapshot of the last synced state. On each sync cycle,
//   we compare the live state from each platform against this snapshot to figure
//   out what's new, changed, or deleted.
//
// On crash recovery:
//   We load the last known state from this database and use it as the baseline
//   for reconciliation on startup.
//
// Conflict resolution:
//   AnyList is the source of truth. If both sides changed the same item, the
//   AnyList version wins.

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { logger } from '../utils/logger.js';

// How long after we write a change to Skylight before we stop treating
// Skylight's "new" state as an echo of what we just wrote.
// This prevents the sync loop from bouncing a change back and forth.
const ECHO_WINDOW_MS = 10_000;

export interface ListItemRecord {
  id: number;
  anylistItemId: string;
  skylightItemId: string;
  anylistListId: string;
  skylightListId: string;
  label: string;           // the item label as last synced
  status: 'pending' | 'completed';
  syncedAt: number;        // Unix timestamp in ms
  lastWriteSource: 'anylist' | 'skylight';
}

export class StateStore {
  private db: Database.Database;

  constructor(dbPath: string) {
    logger.info('Opening state database', { dbPath });
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    // WAL mode gives better performance and allows reads while a write is happening
    this.db.pragma('journal_mode = WAL');
    this.initSchema();
  }

  // Creates the tables if they don't exist yet.
  // Safe to call on every startup — it won't destroy existing data.
  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS list_item_map (
        id                 INTEGER PRIMARY KEY,
        anylist_item_id    TEXT NOT NULL,
        skylight_item_id   TEXT NOT NULL,
        anylist_list_id    TEXT NOT NULL,
        skylight_list_id   TEXT NOT NULL,
        label              TEXT NOT NULL,
        status             TEXT NOT NULL CHECK(status IN ('pending', 'completed')),
        synced_at          INTEGER NOT NULL,
        last_write_source  TEXT NOT NULL CHECK(last_write_source IN ('anylist', 'skylight'))
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_list_item_anylist
        ON list_item_map (anylist_item_id);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_list_item_skylight
        ON list_item_map (skylight_item_id);
    `);

    logger.debug('State database schema initialized');
  }

  // --- List item map ---

  getAllListItems(): ListItemRecord[] {
    return this.db.prepare(`
      SELECT
        id,
        anylist_item_id    AS anylistItemId,
        skylight_item_id   AS skylightItemId,
        anylist_list_id    AS anylistListId,
        skylight_list_id   AS skylightListId,
        label,
        status,
        synced_at          AS syncedAt,
        last_write_source  AS lastWriteSource
      FROM list_item_map
    `).all() as ListItemRecord[];
  }

  getListItemByAnylistId(anylistItemId: string): ListItemRecord | null {
    return this.db.prepare(`
      SELECT
        id,
        anylist_item_id    AS anylistItemId,
        skylight_item_id   AS skylightItemId,
        anylist_list_id    AS anylistListId,
        skylight_list_id   AS skylightListId,
        label,
        status,
        synced_at          AS syncedAt,
        last_write_source  AS lastWriteSource
      FROM list_item_map
      WHERE anylist_item_id = ?
    `).get(anylistItemId) as ListItemRecord | null;
  }

  getListItemBySkylightId(skylightItemId: string): ListItemRecord | null {
    return this.db.prepare(`
      SELECT
        id,
        anylist_item_id    AS anylistItemId,
        skylight_item_id   AS skylightItemId,
        anylist_list_id    AS anylistListId,
        skylight_list_id   AS skylightListId,
        label,
        status,
        synced_at          AS syncedAt,
        last_write_source  AS lastWriteSource
      FROM list_item_map
      WHERE skylight_item_id = ?
    `).get(skylightItemId) as ListItemRecord | null;
  }

  upsertListItem(record: Omit<ListItemRecord, 'id'>): void {
    this.db.prepare(`
      INSERT INTO list_item_map
        (anylist_item_id, skylight_item_id, anylist_list_id, skylight_list_id,
         label, status, synced_at, last_write_source)
      VALUES
        (@anylistItemId, @skylightItemId, @anylistListId, @skylightListId,
         @label, @status, @syncedAt, @lastWriteSource)
      ON CONFLICT(anylist_item_id) DO UPDATE SET
        skylight_item_id  = excluded.skylight_item_id,
        label             = excluded.label,
        status            = excluded.status,
        synced_at         = excluded.synced_at,
        last_write_source = excluded.last_write_source
    `).run(record);
  }

  deleteListItemByAnylistId(anylistItemId: string): void {
    this.db.prepare('DELETE FROM list_item_map WHERE anylist_item_id = ?').run(anylistItemId);
  }

  deleteListItemBySkylightId(skylightItemId: string): void {
    this.db.prepare('DELETE FROM list_item_map WHERE skylight_item_id = ?').run(skylightItemId);
  }

  // Returns true if a change we wrote to Skylight was recent enough to be
  // considered an echo (i.e., Skylight is just reflecting what we just sent).
  isEchoFromRecentWrite(skylightItemId: string): boolean {
    const record = this.getListItemBySkylightId(skylightItemId);
    if (!record) return false;
    if (record.lastWriteSource !== 'anylist') return false;
    const ageMs = Date.now() - record.syncedAt;
    return ageMs < ECHO_WINDOW_MS;
  }

  close(): void {
    this.db.close();
    logger.info('State database closed');
  }
}
