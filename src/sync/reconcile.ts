// Startup reconciliation.
//
// Runs once when the service starts. It compares the live state from both
// platforms against our SQLite state and resolves any drift — AnyList wins all conflicts.
//
// The key challenge on a fresh start (empty state DB): both platforms may already
// have the same items. We must NOT duplicate them. So we:
//   Pass 1 — Match existing items by label and record pairings in state
//   Pass 2 — Delete Skylight items with no AnyList counterpart
//
// This must call refreshLists() to get current AnyList data, since connect()
// only does an initial load.

import type { AnyListClient } from '../anylist/client.js';
import type { ListSyncPair } from '../config.js';
import type { SkylightClient } from '../skylight/client.js';
import { addItem, deleteItem, getListWithItems, updateItem } from '../skylight/endpoints/lists.js';
import { buildSkylightLabel, findOrCreateSkylightList } from './lists.js';
import { logger } from '../utils/logger.js';
import type { StateStore } from './state.js';

export async function reconcileOnStartup(
  anylistClient: AnyListClient,
  skylightClient: SkylightClient,
  state: StateStore,
  listSyncPairs: ListSyncPair[]
): Promise<Map<string, string>> {
  logger.info('Starting reconciliation — aligning both platforms against current AnyList state');

  // Get fresh AnyList data before we start comparing anything
  await anylistClient.refreshLists();

  // Maps anylist list name → skylight list ID (returned for use in the main sync loop)
  const skylightListIds = new Map<string, string>();

  for (const pair of listSyncPairs) {
    logger.info('Reconciling list pair', {
      anylistList: pair.anylistName,
      skylightList: pair.skylightName,
    });

    // Ensure the Skylight list exists (creates it if missing)
    const skylightListId = await findOrCreateSkylightList(skylightClient, pair.skylightName);
    skylightListIds.set(pair.anylistName, skylightListId);

    const anylistList = anylistClient.getListByName(pair.anylistName);
    if (!anylistList) {
      logger.warn('AnyList list not found during reconciliation — skipping', {
        listName: pair.anylistName,
      });
      continue;
    }

    const { items: skylightItems } = await getListWithItems(skylightClient, skylightListId);
    const skylightById = new Map(skylightItems.map((i) => [i.id, i]));

    // Find which items are already tracked in state for this list
    const allStateItems = state.getAllListItems();
    const knownByAnylistId = new Map(
      allStateItems
        .filter((r) => r.anylistListId === anylistList.identifier)
        .map((r) => [r.anylistItemId, r])
    );
    const knownSkylightIds = new Set(
      allStateItems
        .filter((r) => r.skylightListId === skylightListId)
        .map((r) => r.skylightItemId)
    );

    // Build a label → Skylight items map for items not yet tracked in state.
    // Duplicate labels must stay as a list: a Map keyed only by label dropped
    // the extra id, so it was neither paired nor deleted.
    const unknownSkylightByLabel = new Map<string, typeof skylightItems>();
    for (const item of skylightItems) {
      if (knownSkylightIds.has(item.id)) continue;
      const key = item.attributes.label.toLowerCase().trim();
      const bucket = unknownSkylightByLabel.get(key);
      if (bucket) bucket.push(item);
      else unknownSkylightByLabel.set(key, [item]);
    }

    // --- Pass 1: For each AnyList item, align paired items or match/create ---
    for (const anylistItem of anylistList.items) {
      const label = buildSkylightLabel(anylistItem);
      const status = anylistItem.checked ? 'completed' : 'pending';

      const known = knownByAnylistId.get(anylistItem.identifier);
      if (known) {
        // Already paired — force label/status alignment (AnyList wins).
        // Previously we skipped these and left status drift until a later poll.
        const skylightItem = skylightById.get(known.skylightItemId);
        if (!skylightItem) {
          // Startup is AnyList-wins: a paired item that disappeared from
          // Skylight while we were down is restored, not treated as a live
          // Skylight delete. Leaving the dead pairing caused the first poll
          // to drop it as an echo, then recreate and duplicate.
          logger.info('Paired Skylight item is missing — recreating from AnyList', { label });
          const created = await addItem(skylightClient, skylightListId, label);
          if (status === 'completed') {
            await updateItem(skylightClient, skylightListId, created.id, {
              status: 'completed',
            });
          }
          state.upsertListItem({
            anylistItemId: anylistItem.identifier,
            skylightItemId: created.id,
            anylistListId: anylistList.identifier,
            skylightListId,
            label,
            status,
            syncedAt: Date.now(),
            lastWriteSource: 'anylist',
          });
          continue;
        }

        const liveLabel = skylightItem.attributes.label;
        const liveStatus = skylightItem.attributes.status;
        const labelChanged = liveLabel !== label || known.label !== label;
        const statusChanged = liveStatus !== status || known.status !== status;

        if (labelChanged || statusChanged) {
          logger.info('Aligning paired item to AnyList during reconcile', {
            label,
            labelChanged,
            statusChanged,
          });
          await updateItem(skylightClient, skylightListId, known.skylightItemId, {
            ...(labelChanged ? { label } : {}),
            ...(statusChanged ? { status } : {}),
          });
        }

        state.upsertListItem({
          anylistItemId: anylistItem.identifier,
          skylightItemId: known.skylightItemId,
          anylistListId: anylistList.identifier,
          skylightListId,
          label,
          status,
          syncedAt: Date.now(),
          lastWriteSource: 'anylist',
        });
        continue;
      }

      const labelKey = label.toLowerCase().trim();
      const unmatchedWithLabel = unknownSkylightByLabel.get(labelKey);
      const matchedSkylightItem = unmatchedWithLabel?.shift();
      if (unmatchedWithLabel && unmatchedWithLabel.length === 0) {
        unknownSkylightByLabel.delete(labelKey);
      }

      if (matchedSkylightItem) {
        // Same item already exists on both sides — record the pairing, don't duplicate it.
        // Also align status/label so a fresh pairing is not left drifted.
        const matchedStatus = matchedSkylightItem.attributes.status;
        const matchedLabel = matchedSkylightItem.attributes.label;
        if (matchedStatus !== status || matchedLabel !== label) {
          logger.info('Matched existing item — aligning to AnyList', {
            label,
            statusChanged: matchedStatus !== status,
            labelChanged: matchedLabel !== label,
          });
          await updateItem(skylightClient, skylightListId, matchedSkylightItem.id, {
            ...(matchedLabel !== label ? { label } : {}),
            ...(matchedStatus !== status ? { status } : {}),
          });
        } else {
          logger.info('Matched existing item between AnyList and Skylight', { label });
        }

        state.upsertListItem({
          anylistItemId: anylistItem.identifier,
          skylightItemId: matchedSkylightItem.id,
          anylistListId: anylistList.identifier,
          skylightListId,
          label,
          status,
          syncedAt: Date.now(),
          lastWriteSource: 'anylist',
        });
      } else {
        // Item only exists in AnyList — create it in Skylight
        logger.info('Item in AnyList but not Skylight — creating in Skylight', { label });
        const skylightItem = await addItem(skylightClient, skylightListId, label);
        if (status === 'completed') {
          await updateItem(skylightClient, skylightListId, skylightItem.id, {
            status: 'completed',
          });
        }
        state.upsertListItem({
          anylistItemId: anylistItem.identifier,
          skylightItemId: skylightItem.id,
          anylistListId: anylistList.identifier,
          skylightListId,
          label,
          status,
          syncedAt: Date.now(),
          lastWriteSource: 'anylist',
        });
      }
    }

    // --- Pass 2: Remove Skylight items with no AnyList counterpart ---
    // Anything still in unknownSkylightByLabel was not matched to an AnyList item.
    // Since AnyList is the source of truth, remove them from Skylight.
    for (const unmatchedItems of unknownSkylightByLabel.values()) {
      for (const skylightItem of unmatchedItems) {
        logger.info('Item in Skylight but not AnyList — removing from Skylight', {
          label: skylightItem.attributes.label,
        });
        try {
          await deleteItem(skylightClient, skylightListId, skylightItem.id);
        } catch (error) {
          logger.warn('Could not delete unmatched Skylight item (may already be gone)', {
            skylightItemId: skylightItem.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    logger.info('List pair reconciliation complete', {
      anylistList: pair.anylistName,
      skylightList: pair.skylightName,
    });
  }

  logger.info('Startup reconciliation complete');
  return skylightListIds;
}
