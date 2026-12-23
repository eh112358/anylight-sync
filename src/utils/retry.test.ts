import assert from 'node:assert/strict';
import test from 'node:test';
import { withRetry } from './retry.js';

test('withRetry does not retry when shouldRetry returns false', async () => {
  let attempts = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          attempts += 1;
          throw new Error('nope');
        },
        { maxAttempts: 3, initialDelayMs: 1, shouldRetry: () => false }
      ),
    /nope/
  );
  assert.equal(attempts, 1);
});

test('withRetry uses retryDelayMs when provided', async () => {
  let attempts = 0;
  const started = Date.now();
  const value = await withRetry(
    async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('later');
      return 'ok';
    },
    {
      maxAttempts: 2,
      initialDelayMs: 5_000,
      retryDelayMs: () => 20,
    }
  );
  assert.equal(value, 'ok');
  assert.equal(attempts, 2);
  assert.ok(Date.now() - started < 1_000);
});
