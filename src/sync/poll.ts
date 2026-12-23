// Poll-cycle helpers used by the process entry point.
//
// syncConfiguredPairs() runs one bidirectional pass over every list pair.
// PollLoop serializes overlapping triggers and runs one trailing cycle.

import type { AnyListClient } from '../anylist/client.js';
import type { ListSyncPair } from '../config.js';
import type { SkylightClient } from '../skylight/client.js';
import { logger } from '../utils/logger.js';
import { syncListPair } from './lists.js';
import type { StateStore } from './state.js';

export interface PairSyncResult {
  attempted: number;
  failed: number;
}

export function pollCycleSucceeded(result: PairSyncResult): boolean {
  return result.attempted > 0 && result.failed === 0;
}

export async function syncConfiguredPairs(
  pairs: ListSyncPair[],
  skylightListIds: Map<string, string>,
  anylistClient: AnyListClient,
  skylightClient: SkylightClient,
  state: StateStore
): Promise<PairSyncResult> {
  let attempted = 0;
  let failed = 0;

  for (const pair of pairs) {
    const skylightListId = skylightListIds.get(pair.anylistName);
    if (!skylightListId) {
      failed += 1;
      logger.warn('No Skylight list ID for pair — skipping', {
        anylistList: pair.anylistName,
      });
      continue;
    }

    attempted += 1;
    try {
      await syncListPair(pair, skylightListId, anylistClient, skylightClient, state);
    } catch (error) {
      failed += 1;
      logger.error('Error syncing list pair', {
        anylistList: pair.anylistName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { attempted, failed };
}

export class PollLoop {
  private running = false;
  private pending = false;

  constructor(private readonly runOnce: () => Promise<void>) {}

  async trigger(): Promise<void> {
    if (this.running) {
      this.pending = true;
      logger.debug('Poll cycle already running — scheduling trailing poll');
      return;
    }
    this.running = true;

    try {
      do {
        this.pending = false;
        await this.runOnce();
      } while (this.pending);
    } finally {
      this.running = false;
    }

    // Cover the race where a trigger arrived after the last while-check but
    // before running was cleared.
    if (this.pending) {
      await this.trigger();
    }
  }
}
