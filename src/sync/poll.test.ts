import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PollLoop, pollCycleSucceeded, syncConfiguredPairs } from './poll.js';
import { StateStore } from './state.js';
import {
  makeAnyListItem,
  makeSkylightList,
  MockAnyListClient,
  MockSkylightClient,
} from './test-mocks.js';

describe('syncConfiguredPairs', () => {
  let dbDir: string;
  let state: StateStore;

  afterEach(() => {
    state?.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  it('reports failure when every pair throws or is missing a Skylight list id', async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'anylight-poll-'));
    state = new StateStore(join(dbDir, 'test.db'));

    const anylist = new MockAnyListClient([
      {
        identifier: 'alist',
        name: 'Grocery List',
        items: [makeAnyListItem({ identifier: 'al-1', name: 'Milk' })],
      },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), []);
    skylight.get = async () => {
      throw new Error('Skylight unavailable');
    };

    const failedSync = await syncConfiguredPairs(
      [{ anylistName: 'Grocery List', skylightName: 'Grocery List' }],
      new Map([['Grocery List', 'slist']]),
      anylist.asClient(),
      skylight.asClient(),
      state
    );
    assert.deepEqual(failedSync, { attempted: 1, failed: 1 });
    assert.equal(pollCycleSucceeded(failedSync), false);

    const missingId = await syncConfiguredPairs(
      [{ anylistName: 'Grocery List', skylightName: 'Grocery List' }],
      new Map(),
      anylist.asClient(),
      skylight.asClient(),
      state
    );
    assert.deepEqual(missingId, { attempted: 0, failed: 1 });
    assert.equal(pollCycleSucceeded(missingId), false);
  });

  it('reports success when every pair syncs', async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'anylight-poll-'));
    state = new StateStore(join(dbDir, 'test.db'));

    const anylist = new MockAnyListClient([
      { identifier: 'alist', name: 'Grocery List', items: [] },
    ]);
    const skylight = new MockSkylightClient();
    skylight.seedList(makeSkylightList('slist', 'Grocery List'), []);

    const result = await syncConfiguredPairs(
      [{ anylistName: 'Grocery List', skylightName: 'Grocery List' }],
      new Map([['Grocery List', 'slist']]),
      anylist.asClient(),
      skylight.asClient(),
      state
    );
    assert.deepEqual(result, { attempted: 1, failed: 0 });
    assert.equal(pollCycleSucceeded(result), true);
  });
});

describe('PollLoop', () => {
  it('runs one trailing cycle when a trigger arrives during a poll', async () => {
    let runs = 0;
    let releaseFirst: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const loop = new PollLoop(async () => {
      runs += 1;
      if (runs === 1) {
        releaseFirst?.();
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    });

    const first = loop.trigger();
    await firstStarted;
    await loop.trigger();
    await first;

    assert.equal(runs, 2);
  });
});
