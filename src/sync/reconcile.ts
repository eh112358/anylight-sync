// Startup reconciliation.
//
// Runs once when the service starts. It compares the live state from both
// platforms against our SQLite state and resolves any drift — AnyList wins all conflicts.
//
// The key challenge on a fresh start (empty state DB): both platforms may already
// have the same items. We must NOT duplicate them. So we:
//   Pass 1 — Match existing items by label and record pairings in state
//   Pass 2 — Copy unmatched Skylight items onto AnyList (same as a live poll).
//            If AnyList deleted a previously paired item while we were down,
//            AnyList wins and the leftover Skylight item is removed.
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

    // AnyList deletes that happened while the service was down: the pairing
    // is still in SQLite, so the Skylight item was excluded from the unmatched
    // map. AnyList wins — remove the leftover Skylight item.
    const liveAnylistIds = new Set(anylistList.items.map((item) => item.identifier));
    for (const record of knownByAnylistId.values()) {
      if (liveAnylistIds.has(record.anylistItemId)) continue;
      logger.info('Item deleted from AnyList while down — removing from Skylight', {
        label: record.label,
      });
      try {
        await deleteItem(skylightClient, skylightListId, record.skylightItemId);
      } catch (error) {
        logger.warn('Could not delete Skylight item for an AnyList delete (may already be gone)', {
          skylightItemId: record.skylightItemId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      state.deleteListItemByAnylistId(record.anylistItemId);
    }

    // --- Pass 2: Copy unmatched Skylight items onto AnyList ---
    // Live polls already import Skylight-only adds. Deleting them on startup
    // dropped groceries added on Skylight during downtime. Duplicate leftovers
    // from pass 1 stay unmatched here and are imported too only when they have
    // no AnyList counterpart — extras that shared a label were already paired
    // or, if AnyList had fewer copies, remain unmatched.
    //
    // Extra Skylight copies of a label that AnyList already has are still
    // unmatched after pairing. Importing those would duplicate AnyList.
    // Delete leftover extras; import only labels AnyList does not already have.
    const anylistLabels = new Set(
      anylistList.items.map((item) => {
        const itemLabel = item.quantity ? `${item.quantity} ${item.name}` : item.name;
        return itemLabel.toLowerCase().trim();
      })
    );

    for (const unmatchedItems of unknownSkylightByLabel.values()) {
      for (const skylightItem of unmatchedItems) {
        const label = skylightItem.attributes.label;
        const labelKey = label.toLowerCase().trim();
        if (anylistLabels.has(labelKey)) {
          logger.info('Extra Skylight item shares an AnyList label — removing from Skylight', {
            label,
          });
          try {
            await deleteItem(skylightClient, skylightListId, skylightItem.id);
          } catch (error) {
            logger.warn('Could not delete unmatched Skylight item (may already be gone)', {
              skylightItemId: skylightItem.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          continue;
        }

        logger.info('Item in Skylight but not AnyList — adding to AnyList', { label });
        const newAnylistItem = await anylistClient.addItem(pair.anylistName, label);
        if (skylightItem.attributes.status === 'completed') {
          await anylistClient.updateItemChecked(pair.anylistName, newAnylistItem.identifier, true);
        }
        state.upsertListItem({
          anylistItemId: newAnylistItem.identifier,
          skylightItemId: skylightItem.id,
          anylistListId: anylistList.identifier,
          skylightListId,
          label,
          status: skylightItem.attributes.status,
          syncedAt: Date.now(),
          lastWriteSource: 'skylight',
        });
        anylistLabels.add(labelKey);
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
